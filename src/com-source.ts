import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from "undici"
import type { BrowserFallback } from "./browser-fallback.js"
import { SOURCE_HOST, SOURCE_ORIGIN, USER_AGENT } from "./config.js"
import { publicFetch, publicLookup, type Fetch } from "./public-fetch.js"
import { MAX_ITEMS, MAX_TEXT_LENGTH, SourceError, fail } from "./schema.js"

export type CategorySummary = {
  slug: string
  title: string
}

export type TemplateSummary = {
  slug: string
  title: string
  itemCount?: number
  thumbUrl?: string
  sourceUrl: string
}

export type TemplateItem = {
  name: string
  imageUrl: string
}

export type FullTemplate = {
  slug: string
  title: string
  description?: string
  category?: string
  categorySlug?: string
  itemCount: number
  coverUrl?: string
  source: "tiermaker.com"
  sourceUrl: string
  items: TemplateItem[]
}

export type PagedTemplate = Omit<FullTemplate, "items"> & {
  returnedCount: number
  offset: number
  limit: number
  hasMore: boolean
  exceedsBoardLimit: boolean
  items: TemplateItem[]
}

export type CreatePageMeta = {
  slug: string
  title: string
  description?: string
  category?: string
  categorySlug?: string
  coverUrl?: string
  lastEdited?: string
  baseImagePath?: string
  itemCountHint?: number
}

export type CachedImage = {
  body: Buffer
  contentType: string
}

export type ComSourceOptions = {
  /** Custom fetch for tiermaker.com requests (unit tests inject a mock here). */
  fetch?: Fetch
  /** Custom fetch for user-supplied non-tiermaker.com image URLs (defaults to SSRF-guarded publicFetch). */
  externalImageFetch?: Fetch
  /** Optional visible-browser human-in-the-loop fallback used only when plain HTTP receives source_blocked. */
  browserFallback?: BrowserFallback
  /** Optional outbound proxy URL (e.g. from HTTPS_PROXY) for tiermaker.com HTTP requests. */
  proxyUrl?: string
  /** Delay helper (tests pass a no-op). */
  wait?: (ms: number) => Promise<void>
  /** Clock helper (tests can control time). */
  now?: () => number
  /** Minimum gap between requests to tiermaker.com (default 1000 ms). */
  gapMs?: number
  /** Maximum retries on 429 / 5xx / transient network error (default 2). */
  maxRetries?: number
  /** Per-request timeout in ms (default 10000 ms). */
  timeoutMs?: number
  /** Maximum total image cache bytes in process memory (default 128 MiB). */
  maxImageCacheBytes?: number
  /** Maximum image cache entries (default 600). */
  maxImageCacheEntries?: number
}

const DEFAULT_GAP_MS = 1_000
const DEFAULT_MAX_RETRIES = 2
const DEFAULT_TIMEOUT_MS = 10_000
const MAX_RETRY_WAIT_MS = 30_000
const MAX_REDIRECTS = 5
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const DEFAULT_IMAGE_CACHE_BYTES = 128 * 1024 * 1024
const DEFAULT_IMAGE_CACHE_ENTRIES = 600
const MAX_TEMPLATE_CACHE_ENTRIES = 64

const SAFE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX32_RE = /^[0-9a-f]{32}$/i
const TIMESTAMP_PREFIX_RE = /^zzzzz-\d+/i
const EXTENSION_RE = /\.(?:png|jpe?g|jfif|webp|gif|bmp|avif|svg)$/i
const TRAILING_IMAGE_MARKERS_RE = /(?:png|jpe?g|jfif|webp|gif|bmp|avif|svg)+$/i

const CHALLENGE_MARKERS = [
  "<title>just a moment...</title>",
  "challenges.cloudflare.com",
  "attention required! | cloudflare",
  "cf-browser-verification",
  "/cdn-cgi/challenge-platform",
]

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const directDispatcher = new Agent({ connections: 4, pipelining: 1, connect: { lookup: publicLookup } })

/** Ensure a URL strictly points to `https://tiermaker.com` (allowlisted host + scheme, no credentials/ports). */
export function assertAllowlistedSourceUrl(input: string | URL): URL {
  let url: URL
  try {
    url = input instanceof URL ? new URL(input.href) : new URL(input, SOURCE_ORIGIN)
  } catch {
    fail(`Invalid source URL "${String(input)}".`)
  }
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== SOURCE_HOST) {
    throw new Error(`Blocked request to non-allowlisted source URL: ${url.origin}`)
  }
  if (url.username || url.password || (url.port && url.port !== "443")) {
    throw new Error(`Blocked source URL with unsupported credentials or port: ${url.href}`)
  }
  return url
}

export function assertValidSlug(value: string, label = "slug"): string {
  const trimmed = value.trim().replace(/^\/+|\/+$/g, "")
  if (!trimmed || !SAFE_SLUG_RE.test(trimmed) || trimmed.includes("..")) {
    fail(`Invalid ${label} "${value}".`)
  }
  return trimmed
}

/**
 * Accept either a raw template slug (`pokemon-starters-99`) or a full tiermaker.com template URL
 * (`https://tiermaker.com/create/pokemon-starters-99`, `/create/pokemon-starters-99`).
 */
export function normalizeTemplateSlug(input: string): string {
  const raw = input.trim()
  if (!raw) fail('Invalid template slug "".')

  if (/^https?:\/\//i.test(raw)) {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      fail(`Invalid template URL "${input}".`)
    }
    const host = url.hostname.toLowerCase()
    if (host !== SOURCE_HOST && host !== `www.${SOURCE_HOST}`) {
      fail(`Template URL must belong to ${SOURCE_HOST} (got "${host}").`)
    }
    const match = url.pathname.match(/^\/create\/([^/]+)\/?$/i)
    if (!match) fail(`Expected a ${SOURCE_HOST}/create/<slug> URL (got "${input}").`)
    return assertValidSlug(decodeURIComponent(match[1]!), "template slug")
  }

  if (raw.startsWith("/")) {
    const cleanPath = raw.split(/[?#]/)[0] ?? ""
    const match = cleanPath.match(/^\/create\/([^/]+)\/?$/i)
    if (!match) fail(`Expected a /create/<slug> path or template slug (got "${input}").`)
    return assertValidSlug(decodeURIComponent(match[1]!), "template slug")
  }

  return assertValidSlug(raw, "template slug")
}

/**
 * Accept either a raw category slug (`video-games`) or a full tiermaker.com category URL
 * (`https://tiermaker.com/categories/video-games`).
 */
export function normalizeCategorySlug(input: string): string {
  const raw = input.trim()
  if (!raw) fail('Invalid category "".')

  if (/^https?:\/\//i.test(raw)) {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      fail(`Invalid category URL "${input}".`)
    }
    const host = url.hostname.toLowerCase()
    if (host !== SOURCE_HOST && host !== `www.${SOURCE_HOST}`) {
      fail(`Category URL must belong to ${SOURCE_HOST} (got "${host}").`)
    }
    const match = url.pathname.match(/^\/categories\/([^/]+)\/?$/i)
    if (!match) fail(`Expected a ${SOURCE_HOST}/categories/<slug> URL (got "${input}").`)
    return assertValidSlug(decodeURIComponent(match[1]!), "category")
  }

  if (raw.startsWith("/")) {
    const cleanPath = raw.split(/[?#]/)[0] ?? ""
    const match = cleanPath.match(/^\/categories\/([^/]+)\/?$/i)
    if (!match) fail(`Expected a /categories/<slug> path or category slug (got "${input}").`)
    return assertValidSlug(decodeURIComponent(match[1]!), "category")
  }

  return assertValidSlug(raw, "category")
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : _
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : _
    })
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#0?39;/gi, "'")
    .replace(/&nbsp;/gi, " ")
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim()
}

export function isChallengeHtml(html: string): boolean {
  const lower = html.slice(0, 8_192).toLowerCase()
  return CHALLENGE_MARKERS.some((marker) => lower.includes(marker))
}

export function isBlockedResponse(status: number, headers: Headers, body?: string): boolean {
  if (status === 403) return true
  if ((headers.get("cf-mitigated") ?? "").toLowerCase() === "challenge") return true
  if (body && isChallengeHtml(body)) return true
  return false
}

/** Humanize an image filename into a readable card label (matches tiermaker.ru `_humanize_asset_label`). */
export function humanizeFilename(rawFilename: string, index: number): string {
  const cleanPath = rawFilename.split(/[?#]/)[0] ?? ""
  const base = cleanPath.split("/").filter(Boolean).pop() ?? ""
  let stem = base
  try {
    stem = decodeURIComponent(stem)
  } catch {
    // keep raw basename if percent-encoding is malformed
  }
  const withoutExt = stem.replace(EXTENSION_RE, "")
  stem = withoutExt.replace(TIMESTAMP_PREFIX_RE, "")
  if (stem === withoutExt) {
    // Some legacy tiermaker.com files omit the dot before the extension (e.g. "<uuid>jpeg").
    const strippedGlued = stem.replace(TRAILING_IMAGE_MARKERS_RE, "")
    if (strippedGlued.length >= 2) stem = strippedGlued
  }
  const compact = stem.trim()
  if (!compact || UUID_RE.test(compact) || HEX32_RE.test(compact)) {
    return `Item ${index + 1}`
  }
  const spaced = compact.replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim()
  if (!spaced || /^\d+$/.test(spaced)) {
    return `Item ${index + 1}`
  }
  const words = spaced.split(" ").map((token) => {
    if (/\d/.test(token) && token.length <= 4) return token.toUpperCase()
    return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase()
  })
  return words.join(" ").slice(0, MAX_TEXT_LENGTH)
}

function resolveTiermakerAssetUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const cleaned = decodeHtmlEntities(raw.trim().replace(/^['"]|['"]$/g, ""))
  if (!cleaned) return undefined
  try {
    const resolved = new URL(cleaned, SOURCE_ORIGIN)
    if (resolved.protocol === "http:" && resolved.hostname.toLowerCase() === SOURCE_HOST) {
      resolved.protocol = "https:"
    }
    if (resolved.protocol !== "https:" || resolved.hostname.toLowerCase() !== SOURCE_HOST) {
      return undefined
    }
    return resolved.href
  } catch {
    return undefined
  }
}

/** Parse category links from `/categories/` or the public homepage `/`. */
export function parseCategories(html: string): CategorySummary[] {
  const seen = new Set<string>()
  const categories: CategorySummary[] = []
  const anchorRe = /<a\b[^>]*href=['"](?:https?:\/\/tiermaker\.com)?\/categories\/([a-z0-9-]+)\/?['"][^>]*>([\s\S]*?)<\/a>/gi
  let match: RegExpExecArray | null
  while ((match = anchorRe.exec(html)) !== null) {
    const slug = match[1]!.toLowerCase()
    if (!slug || seen.has(slug)) continue
    const inner = match[2]!
    const headerMatch = inner.match(/<div\b[^>]*class=['"][^'"]*cat-header[^'"]*['"][^>]*>([\s\S]*?)<\/div>/i)
    const rawTitle = headerMatch ? stripTags(headerMatch[1]!) : stripTags(inner)
    const title = rawTitle.replace(/\s+tier list(?:s| templates)?$/i, "").trim()
    if (!title || /^see all categories$/i.test(title) || /^categories$/i.test(title)) continue
    seen.add(slug)
    categories.push({ slug, title })
  }
  return categories
}

/** Parse server-rendered template cards from `/search/?q=...`, `/categories/<slug>`, or `/`. */
export function parseTemplateList(html: string, currentPage = 1): { templates: TemplateSummary[]; hasNextPage: boolean } {
  const seen = new Set<string>()
  const templates: TemplateSummary[] = []
  const cardRe = /<div\b[^>]*class=['"][^'"]*list-item[^'"]*['"][^>]*>([\s\S]*?)<\/a>\s*<\/div>/gi
  let match: RegExpExecArray | null
  while ((match = cardRe.exec(html)) !== null) {
    const block = match[1]!
    const hrefMatch = block.match(/<a\b[^>]*href=['"](?:https?:\/\/tiermaker\.com)?\/create\/([^'"#?]+)['"][^>]*>/i)
    if (!hrefMatch) continue
    const slug = hrefMatch[1]!.replace(/^\/+|\/+$/g, "")
    if (!slug || !SAFE_SLUG_RE.test(slug) || seen.has(slug)) continue

    const titleMatch = block.match(/<div\b[^>]*class=['"][^'"]*cat-header[^'"]*['"][^>]*>([\s\S]*?)<\/div>/i)
    const title = titleMatch ? stripTags(titleMatch[1]!) : stripTags(block)
    if (!title || /^create new template$/i.test(title)) continue

    const countMatch = block.match(/<div\b[^>]*class=['"][^'"]*image-count-container[^'"]*['"][^>]*>([\d,\s]+)<\/div>/i)
    const parsedCount = countMatch ? Number.parseInt(countMatch[1]!.replace(/[,\s]/g, ""), 10) : undefined
    const itemCount = Number.isFinite(parsedCount) ? parsedCount : undefined

    const bgMatch = block.match(/background-image\s*:\s*url\(([^)]+)\)/i)
    const dataSrcMatch = block.match(/<img\b[^>]*data-src=['"]([^'"]+)['"]/i)
    const imgSrcMatch = block.match(/<img\b[^>]*src=['"]([^'"]+)['"]/i)
    const thumbUrl = resolveTiermakerAssetUrl(bgMatch?.[1] ?? dataSrcMatch?.[1] ?? imgSrcMatch?.[1])

    seen.add(slug)
    templates.push({
      slug,
      title,
      ...(itemCount !== undefined ? { itemCount } : {}),
      ...(thumbUrl ? { thumbUrl } : {}),
      sourceUrl: `${SOURCE_ORIGIN}/create/${slug}`,
    })
  }

  let hasNextPage = false
  const pageRe = /(?:[?&]|&amp;)page=(\d+)/gi
  let pageMatch: RegExpExecArray | null
  while ((pageMatch = pageRe.exec(html)) !== null) {
    const p = Number.parseInt(pageMatch[1]!, 10)
    if (Number.isFinite(p) && p > currentPage) {
      hasNextPage = true
      break
    }
  }
  return { templates, hasNextPage }
}

function extractMetaContent(html: string, attrName: "name" | "property", attrValue: string): string | undefined {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const tagRe = new RegExp(`<meta\\b[^>]*${attrName}=['"]${escaped}['"][^>]*>`, "i")
  const tag = html.match(tagRe)?.[0]
  if (!tag) return undefined
  const contentMatch = tag.match(/\bcontent=(?:"([^"]*)"|'([^']*)')/i)
  const raw = contentMatch?.[1] ?? contentMatch?.[2]
  if (!raw) return undefined
  const cleaned = decodeHtmlEntities(raw).replace(/\s+/g, " ").trim()
  return cleaned || undefined
}

/** Parse metadata and JS roster parameters from `GET /create/<slug>`. */
export function parseCreatePage(html: string, slug: string): CreatePageMeta {
  const h1Match = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)
  const rawH1 = h1Match ? stripTags(h1Match[1]!) : ""
  const ogTitle = extractMetaContent(html, "property", "og:title")
  const titleTagMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)
  const rawTitleTag = titleTagMatch ? stripTags(titleTagMatch[1]!) : ""

  let title = rawH1.replace(/\s+tier list maker$/i, "").trim()
  if (!title && ogTitle) {
    title = ogTitle.replace(/^create a\s+/i, "").replace(/\s+tier list(?:\s*-\s*tiermaker)?$/i, "").trim()
  }
  if (!title && rawTitleTag) {
    title = rawTitleTag.replace(/^create a\s+/i, "").replace(/\s+tier list(?:\s*-\s*tiermaker)?$/i, "").trim()
  }
  if (!title) title = slug

  const description = extractMetaContent(html, "name", "description") ?? extractMetaContent(html, "property", "og:description")
  const coverUrl = resolveTiermakerAssetUrl(extractMetaContent(html, "property", "og:image"))

  const lastEdited =
    html.match(/\bdateLastEdited\s*=\s*["']([^"']+)["']/i)?.[1]?.trim() ??
    html.match(/\bLastEdited\s*=\s*["']([^"']+)["']/i)?.[1]?.trim()

  const baseImagePath = html.match(/\bbaseTierImagePath\s*=\s*["']([^"']+)["']/i)?.[1]?.trim()

  const countMatch = html.match(/This template has ([\d,]+) images/i)
  const parsedCount = countMatch ? Number.parseInt(countMatch[1]!.replace(/,/g, ""), 10) : undefined
  const itemCountHint = Number.isFinite(parsedCount) ? parsedCount : undefined

  const catMatch = html.match(/<a\b[^>]*href=['"]\/categories\/([a-z0-9-]+)\/?['"][^>]*>([\s\S]*?)<\/a>/i)
  const categorySlug = catMatch?.[1]?.toLowerCase()
  const rawCatTitle = catMatch ? stripTags(catMatch[2]!).replace(/\s+tier list(?:s| templates)?$/i, "").trim() : undefined
  const category = rawCatTitle || undefined

  return {
    slug,
    title,
    ...(description ? { description } : {}),
    ...(category ? { category } : {}),
    ...(categorySlug ? { categorySlug } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    ...(lastEdited ? { lastEdited } : {}),
    ...(baseImagePath ? { baseImagePath } : {}),
    ...(itemCountHint !== undefined ? { itemCountHint } : {}),
  }
}

function buildRosterImageUrl(src: string, rosterBase: string, baseImagePath?: string): string | undefined {
  const trimmed = src.trim()
  if (!trimmed) return undefined
  if (/^https?:\/\//i.test(trimmed)) return resolveTiermakerAssetUrl(trimmed)
  if (trimmed.startsWith("/")) return resolveTiermakerAssetUrl(trimmed)

  const cleanFile = trimmed.replace(/^\/+/, "")
  if (baseImagePath) {
    const cleanBase = baseImagePath.startsWith("/") ? baseImagePath.replace(/\/+$/, "") : `/${baseImagePath.replace(/\/+$/, "")}`
    return resolveTiermakerAssetUrl(`${cleanBase}/${cleanFile}`)
  }

  const base = rosterBase.trim().replace(/\/+$/, "")
  if (!base) return undefined
  if (base.startsWith("/images/")) return resolveTiermakerAssetUrl(`${base}/${cleanFile}`)
  if (base.startsWith("/")) return resolveTiermakerAssetUrl(`/images${base}/${cleanFile}`)
  return resolveTiermakerAssetUrl(`/images/chart/chart/${base.replace(/^\/+/, "")}/${cleanFile}`)
}

/** Parse JSON array returned by `/api/?type=templates-v2&id=<slug>&lastEdited=<date>`. */
export function parseRoster(payload: unknown, slug: string, baseImagePath?: string): TemplateItem[] {
  if (!Array.isArray(payload) || payload.length === 0 || typeof payload[0] !== "string") {
    throw new SourceError(
      "source_unavailable",
      `tiermaker.com returned an unexpected roster payload for template "${slug}". The site format may have changed.`,
    )
  }
  const rosterBase = payload[0]
  const items: TemplateItem[] = []
  for (let i = 1; i < payload.length; i++) {
    const entry = payload[i]
    let src: string | undefined
    let explicitName: string | undefined
    if (typeof entry === "string") {
      src = entry
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const record = entry as { src?: unknown; name?: unknown }
      if (typeof record.src === "string") src = record.src
      if (typeof record.name === "string" && record.name.trim()) explicitName = record.name.trim().slice(0, MAX_TEXT_LENGTH)
    }
    if (!src) continue
    const imageUrl = buildRosterImageUrl(src, rosterBase, baseImagePath)
    if (!imageUrl) continue
    const name = explicitName ?? humanizeFilename(src, items.length)
    items.push({ name, imageUrl })
  }
  return items
}

function parseRetryAfterMs(header: string | null, nowMs: number): number | undefined {
  if (!header) return undefined
  const seconds = Number(header.trim())
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1_000, MAX_RETRY_WAIT_MS)
  const dateMs = Date.parse(header)
  if (Number.isFinite(dateMs) && dateMs > nowMs) return Math.min(dateMs - nowMs, MAX_RETRY_WAIT_MS)
  return undefined
}

function readSetCookies(headers: Headers): string[] {
  const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] }
  if (typeof withGetSetCookie.getSetCookie === "function") {
    const list = withGetSetCookie.getSetCookie()
    if (list.length > 0) return list
  }
  const single = headers.get("set-cookie")
  return single ? [single] : []
}

function createDefaultSourceFetch(proxyUrl?: string): (url: URL, init: RequestInit) => Promise<Response> {
  const dispatcher = proxyUrl
    ? new EnvHttpProxyAgent({ httpProxy: proxyUrl, httpsProxy: proxyUrl })
    : directDispatcher
  return async (url: URL, init: RequestInit): Promise<Response> => {
    assertAllowlistedSourceUrl(url)
    const response = await undiciFetch(url, {
      ...init,
      redirect: "manual",
      dispatcher,
    } as Parameters<typeof undiciFetch>[1])
    const headers = new Headers()
    const rawSetCookies = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? []
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() !== "set-cookie") headers.set(key, value)
    })
    for (const cookie of rawSetCookies) headers.append("set-cookie", cookie)
    const body = init.method === "HEAD" || [204, 205, 304].includes(response.status) ? null : Buffer.from(await response.arrayBuffer())
    headers.delete("content-encoding")
    headers.delete("content-length")
    return new Response(body, { status: response.status, headers })
  }
}

export class ComSource {
  private readonly rawFetch: (url: URL, init: RequestInit) => Promise<Response>
  private readonly externalImageFetch: Fetch
  private readonly browserFallback?: BrowserFallback
  private readonly wait: (ms: number) => Promise<void>
  private readonly now: () => number
  private readonly gapMs: number
  private readonly maxRetries: number
  private readonly timeoutMs: number
  private readonly maxImageCacheBytes: number
  private readonly maxImageCacheEntries: number

  private readonly cookies = new Map<string, string>()
  private readonly templateCache = new Map<string, FullTemplate>()
  private readonly imageCache = new Map<string, CachedImage>()
  private imageCacheBytes = 0
  private queue: Promise<unknown> = Promise.resolve()
  private lastRequestAt = -Infinity

  constructor(options: ComSourceOptions = {}) {
    this.rawFetch = options.fetch
      ? (url, init) => {
          assertAllowlistedSourceUrl(url)
          return options.fetch!(url.href, init)
        }
      : createDefaultSourceFetch(options.proxyUrl)
    this.externalImageFetch = options.externalImageFetch ?? publicFetch
    this.browserFallback = options.browserFallback
    this.wait = options.wait ?? sleep
    this.now = options.now ?? Date.now
    this.gapMs = options.gapMs ?? DEFAULT_GAP_MS
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.maxImageCacheBytes = options.maxImageCacheBytes ?? DEFAULT_IMAGE_CACHE_BYTES
    this.maxImageCacheEntries = options.maxImageCacheEntries ?? DEFAULT_IMAGE_CACHE_ENTRIES
  }

  /** Current Cookie header value held in process memory. */
  getCookieHeader(): string {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join("; ")
  }

  /** Number of cached images in process memory. */
  get cachedImageCount(): number {
    return this.imageCache.size
  }

  /** Close any active visible browser fallback session cleanly. */
  async close(): Promise<void> {
    await this.browserFallback?.close()
  }

  private absorbCookies(headers: Headers): void {
    for (const line of readSetCookies(headers)) {
      const pair = line.split(";")[0]?.trim()
      if (!pair) continue
      const eq = pair.indexOf("=")
      if (eq <= 0) continue
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      if (name) this.cookies.set(name, value)
    }
  }

  private serialize<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const pause = this.lastRequestAt + this.gapMs - this.now()
      if (pause > 0) await this.wait(pause)
      this.lastRequestAt = this.now()
      return job()
    })
    this.queue = run.catch(() => undefined)
    return run
  }

  private async requestOnce(
    initialUrl: URL,
    headers: Record<string, string>,
  ): Promise<Response> {
    let url = assertAllowlistedSourceUrl(initialUrl)
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const cookieHeader = this.getCookieHeader()
      const reqHeaders: Record<string, string> = {
        "User-Agent": USER_AGENT,
        ...headers,
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      }
      const response = await this.rawFetch(url, {
        method: "GET",
        headers: reqHeaders,
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      this.absorbCookies(response.headers)
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location")
        void response.body?.cancel()
        if (!location || hop === MAX_REDIRECTS) {
          throw new SourceError("source_unavailable", "tiermaker.com returned an invalid redirect chain.")
        }
        url = assertAllowlistedSourceUrl(new URL(location, url))
        continue
      }
      return response
    }
    throw new SourceError("source_unavailable", "tiermaker.com redirected too many times.")
  }

  private async fetchViaBrowser(
    url: URL,
    accept: string,
    extraHeaders: Record<string, string>,
  ): Promise<{ status: number; headers: Headers; body: Buffer }> {
    const result = await this.serialize(() => this.browserFallback!.fetch(url, accept, extraHeaders))
    const contentType = (result.headers.get("content-type") ?? "").toLowerCase()
    const textPreview = contentType.includes("html") || contentType.includes("text") || result.status >= 400
      ? result.body.subarray(0, 8_192).toString("utf8")
      : undefined
    if (isBlockedResponse(result.status, result.headers, textPreview)) {
      throw new SourceError(
        "source_blocked",
        `tiermaker.com still returned HTTP ${result.status} / Cloudflare challenge in the browser session. Complete verification in the browser window and try again.`,
      )
    }
    return result
  }

  private async fetchSource(
    pathOrUrl: string,
    accept: string,
    extraHeaders: Record<string, string> = {},
    options: { allowBrowserFallback?: boolean } = {},
  ): Promise<{ status: number; headers: Headers; body: Buffer }> {
    const url = assertAllowlistedSourceUrl(pathOrUrl)
    const allowBrowser = options.allowBrowserFallback ?? true

    // If the user already passed Cloudflare in an active visible browser session, stay on that session.
    if (allowBrowser && this.browserFallback?.isActive) {
      return this.fetchViaBrowser(url, accept, extraHeaders)
    }

    for (let attempt = 0; ; attempt++) {
      let response: Response
      try {
        response = await this.serialize(() =>
          this.requestOnce(url, { Accept: accept, ...extraHeaders }),
        )
      } catch (error) {
        if (error instanceof SourceError) throw error
        if (attempt >= this.maxRetries) {
          throw new SourceError(
            "source_unavailable",
            "Could not reach tiermaker.com. The site may be temporarily unreachable.",
          )
        }
        await this.wait(Math.min(1_000 * (attempt + 1), MAX_RETRY_WAIT_MS))
        continue
      }

      const body = Buffer.from(await response.arrayBuffer())
      const contentType = (response.headers.get("content-type") ?? "").toLowerCase()
      const textPreview = contentType.includes("html") || contentType.includes("text") || response.status >= 400
        ? body.subarray(0, 8_192).toString("utf8")
        : undefined

      if (isBlockedResponse(response.status, response.headers, textPreview)) {
        if (allowBrowser && this.browserFallback) {
          return this.fetchViaBrowser(url, accept, extraHeaders)
        }
        throw new SourceError(
          "source_blocked",
          `tiermaker.com blocked the automated request (HTTP ${response.status}). This server uses plain HTTP and does not bypass site protections; try again later or open tiermaker.com in a browser.`,
        )
      }

      if ((response.status === 429 || response.status >= 500) && attempt < this.maxRetries) {
        const retryWait =
          response.status === 429
            ? (parseRetryAfterMs(response.headers.get("retry-after"), this.now()) ?? Math.min(1_000 * (attempt + 1), MAX_RETRY_WAIT_MS))
            : Math.min(1_000 * (attempt + 1), MAX_RETRY_WAIT_MS)
        await this.wait(retryWait)
        continue
      }

      if (response.status === 429 || response.status >= 500) {
        throw new SourceError(
          "source_unavailable",
          `tiermaker.com returned HTTP ${response.status}${response.status === 429 ? " (rate limited)" : ""}. Try again later.`,
        )
      }

      return { status: response.status, headers: response.headers, body }
    }
  }

  /**
   * List categories from `/categories/`.
   * If plain HTTP hits a challenge on `/categories/` (while no browser is open yet), tries public homepage `/`
   * first to avoid popping up a browser window unnecessarily; if `/` is also blocked, hands off to browser fallback.
   */
  async listCategories(): Promise<{ categories: CategorySummary[]; note?: string }> {
    const browserAlreadyOpen = Boolean(this.browserFallback?.isActive)
    try {
      const res = await this.fetchSource("/categories/", "text/html,application/xhtml+xml", {}, {
        allowBrowserFallback: browserAlreadyOpen,
      })
      if (res.status === 200) {
        const categories = parseCategories(res.body.toString("utf8"))
        if (categories.length > 0) return { categories }
      }
    } catch (error) {
      if (!(error instanceof SourceError) || error.code !== "source_blocked") throw error

      // Try homepage over plain HTTP first so we don't open a browser when featured categories are directly accessible.
      try {
        const home = await this.fetchSource("/", "text/html,application/xhtml+xml", {}, { allowBrowserFallback: false })
        if (home.status === 200) {
          const categories = parseCategories(home.body.toString("utf8"))
          if (categories.length > 0) {
            return {
              categories,
              note: "Showing featured categories from the tiermaker.com homepage because /categories/ returned a challenge page.",
            }
          }
        }
      } catch (homeError) {
        if (!(homeError instanceof SourceError) || homeError.code !== "source_blocked") throw homeError
      }

      // Both /categories/ and / were blocked on plain HTTP: use visible browser fallback if configured.
      if (this.browserFallback) {
        const browserRes = await this.fetchSource("/categories/", "text/html,application/xhtml+xml", {}, {
          allowBrowserFallback: true,
        })
        if (browserRes.status === 200) {
          const categories = parseCategories(browserRes.body.toString("utf8"))
          if (categories.length > 0) return { categories }
        }
      }
      throw error
    }

    const home = await this.fetchSource("/", "text/html,application/xhtml+xml")
    if (home.status !== 200) {
      throw new SourceError("source_unavailable", `tiermaker.com returned HTTP ${home.status} while listing categories.`)
    }
    const categories = parseCategories(home.body.toString("utf8"))
    if (categories.length === 0) {
      throw new SourceError("source_unavailable", "Could not parse categories from tiermaker.com; the page markup may have changed.")
    }
    return { categories }
  }

  /** Search templates via `/search/?q=...`, browse a `/categories/<slug>` listing, or list homepage templates. */
  async searchTemplates(params: {
    query?: string
    category?: string
    page?: number
  } = {}): Promise<{ templates: TemplateSummary[]; page: number; hasMore: boolean; source: "tiermaker.com" }> {
    const page = params.page ?? 1
    const query = params.query?.trim()
    const category = params.category ? normalizeCategorySlug(params.category) : undefined

    let path: string
    if (query) {
      const qs = new URLSearchParams({ q: query })
      if (page > 1) qs.set("page", String(page))
      path = `/search/?${qs.toString()}`
    } else if (category) {
      path = page > 1 ? `/categories/${category}?page=${page}` : `/categories/${category}`
    } else {
      path = "/"
    }

    const res = await this.fetchSource(path, "text/html,application/xhtml+xml")
    if (res.status === 404) {
      throw new SourceError(
        "template_not_found",
        category ? `Category "${category}" was not found on tiermaker.com.` : "Requested tiermaker.com catalog page was not found.",
      )
    }
    if (res.status !== 200) {
      throw new SourceError("source_unavailable", `tiermaker.com returned HTTP ${res.status} for catalog search.`)
    }

    const { templates, hasNextPage } = parseTemplateList(res.body.toString("utf8"), page)
    return { templates, page, hasMore: hasNextPage, source: "tiermaker.com" }
  }

  /** Fetch full template metadata and roster (cached in process memory for paging and board creation). */
  async fetchFullTemplate(rawSlugOrUrl: string): Promise<FullTemplate> {
    const slug = normalizeTemplateSlug(rawSlugOrUrl)
    const cached = this.templateCache.get(slug)
    if (cached) return cached

    const createPath = `/create/${slug}`
    const pageRes = await this.fetchSource(createPath, "text/html,application/xhtml+xml")
    if (pageRes.status === 404) {
      throw new SourceError("template_not_found", `Template "${slug}" was not found on tiermaker.com.`)
    }
    if (pageRes.status !== 200) {
      throw new SourceError("source_unavailable", `tiermaker.com returned HTTP ${pageRes.status} for template "${slug}".`)
    }

    const html = pageRes.body.toString("utf8")
    const meta = parseCreatePage(html, slug)

    const qs = new URLSearchParams({ type: "templates-v2", id: slug })
    if (meta.lastEdited) qs.set("lastEdited", meta.lastEdited)
    const apiPath = `/api/?${qs.toString()}`
    const apiRes = await this.fetchSource(apiPath, "application/json", {
      Referer: `${SOURCE_ORIGIN}${createPath}`,
    })
    if (apiRes.status === 404) {
      throw new SourceError("template_not_found", `Template roster for "${slug}" was not found on tiermaker.com.`)
    }
    if (apiRes.status !== 200) {
      throw new SourceError("source_unavailable", `tiermaker.com roster API returned HTTP ${apiRes.status} for "${slug}".`)
    }

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(apiRes.body.toString("utf8"))
    } catch {
      throw new SourceError(
        "source_unavailable",
        `tiermaker.com returned unreadable JSON for template "${slug}". The site may have changed or rejected the session.`,
      )
    }

    const items = parseRoster(parsedJson, slug, meta.baseImagePath)
    if (items.length === 0) {
      throw new SourceError(
        "template_not_found",
        `Template "${slug}" has no public items on tiermaker.com.`,
      )
    }

    const full: FullTemplate = {
      slug,
      title: meta.title,
      ...(meta.description ? { description: meta.description } : {}),
      ...(meta.category ? { category: meta.category } : {}),
      ...(meta.categorySlug ? { categorySlug: meta.categorySlug } : {}),
      itemCount: items.length,
      ...(meta.coverUrl ? { coverUrl: meta.coverUrl } : {}),
      source: "tiermaker.com",
      sourceUrl: `${SOURCE_ORIGIN}${createPath}`,
      items,
    }

    if (this.templateCache.size >= MAX_TEMPLATE_CACHE_ENTRIES) {
      const oldest = this.templateCache.keys().next().value
      if (oldest) this.templateCache.delete(oldest)
    }
    this.templateCache.set(slug, full)
    return full
  }

  /** Fetch a paged slice of a template's roster so large catalogs (>200 items) can be browsed cleanly. */
  async getTemplate(rawSlugOrUrl: string, options: { limit?: number; offset?: number } = {}): Promise<PagedTemplate> {
    const full = await this.fetchFullTemplate(rawSlugOrUrl)
    const offset = Math.max(0, options.offset ?? 0)
    const limit = Math.max(1, options.limit ?? MAX_ITEMS)
    const sliced = full.items.slice(offset, offset + limit)
    return {
      slug: full.slug,
      title: full.title,
      ...(full.description ? { description: full.description } : {}),
      ...(full.category ? { category: full.category } : {}),
      ...(full.categorySlug ? { categorySlug: full.categorySlug } : {}),
      itemCount: full.itemCount,
      returnedCount: sliced.length,
      offset,
      limit,
      hasMore: offset + sliced.length < full.itemCount,
      exceedsBoardLimit: full.itemCount > MAX_ITEMS,
      ...(full.coverUrl ? { coverUrl: full.coverUrl } : {}),
      source: full.source,
      sourceUrl: full.sourceUrl,
      items: sliced,
    }
  }

  private putImageCache(url: string, entry: CachedImage): void {
    if (entry.body.byteLength > MAX_IMAGE_BYTES || entry.body.byteLength > this.maxImageCacheBytes) return
    const existing = this.imageCache.get(url)
    if (existing) {
      this.imageCacheBytes -= existing.body.byteLength
      this.imageCache.delete(url)
    }
    while (
      this.imageCache.size >= this.maxImageCacheEntries ||
      this.imageCacheBytes + entry.body.byteLength > this.maxImageCacheBytes
    ) {
      const oldest = this.imageCache.keys().next().value
      if (!oldest) break
      const removed = this.imageCache.get(oldest)!
      this.imageCacheBytes -= removed.body.byteLength
      this.imageCache.delete(oldest)
    }
    this.imageCache.set(url, entry)
    this.imageCacheBytes += entry.body.byteLength
  }

  /**
   * Fetch image bytes with process-lifetime memory caching.
   * `tiermaker.com` URLs use the allowlisted source client; user-supplied custom URLs use SSRF-guarded `publicFetch`.
   */
  async fetchImageBytes(rawUrl: string): Promise<CachedImage> {
    let url: URL
    try {
      url = new URL(rawUrl)
    } catch {
      fail(`Invalid image URL "${rawUrl}".`)
    }
    if (url.protocol !== "https:") {
      fail(`Only https image URLs are allowed (got "${url.protocol}").`)
    }
    const key = url.href
    const hit = this.imageCache.get(key)
    if (hit) return hit

    if (url.hostname.toLowerCase() === SOURCE_HOST) {
      const res = await this.fetchSource(key, "image/*")
      if (res.status !== 200) {
        throw new SourceError("source_unavailable", `tiermaker.com returned HTTP ${res.status} for image ${key}.`)
      }
      if (res.body.byteLength > MAX_IMAGE_BYTES) {
        throw new SourceError("source_unavailable", "Image exceeds 5 MB limit.")
      }
      const entry: CachedImage = {
        body: res.body,
        contentType: res.headers.get("content-type") ?? "application/octet-stream",
      }
      this.putImageCache(key, entry)
      return entry
    }

    const res = await this.externalImageFetch(key, {
      headers: { "User-Agent": USER_AGENT, Accept: "image/*" },
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    if (!res.ok) {
      throw new Error(`Remote image returned HTTP ${res.status}`)
    }
    const body = Buffer.from(await res.arrayBuffer())
    if (body.byteLength > MAX_IMAGE_BYTES) {
      throw new Error("Remote image exceeds 5 MB limit")
    }
    const entry: CachedImage = {
      body,
      contentType: res.headers.get("content-type") ?? "application/octet-stream",
    }
    this.putImageCache(key, entry)
    return entry
  }

  /** Fetch adapter passed into `renderBoardPng` so renders reuse the memory image cache and SSRF guards. */
  createImageFetcher(): Fetch {
    return (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const cached = await this.fetchImageBytes(url)
      return new Response(new Uint8Array(cached.body), {
        status: 200,
        headers: { "content-type": cached.contentType },
      })
    }) as Fetch
  }
}
