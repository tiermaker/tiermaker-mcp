import { mkdirSync } from "node:fs"
import { chromium, type BrowserContext, type Page } from "playwright-core"
import { DEFAULT_BROWSER_WAIT_MS, SOURCE_HOST, SOURCE_ORIGIN } from "./config.js"
import { SourceError } from "./schema.js"

export type BrowserFetchResult = {
  status: number
  headers: Headers
  body: Buffer
}

export interface BrowserFallback {
  readonly isActive: boolean
  fetch(url: URL, accept: string, extraHeaders?: Record<string, string>): Promise<BrowserFetchResult>
  close(): Promise<void>
}

export type PlaywrightBrowserFallbackOptions = {
  profileDir: string
  executablePath?: string
  waitMs?: number
  pollIntervalMs?: number
}

const CHALLENGE_MARKERS = [
  "<title>just a moment...</title>",
  "challenges.cloudflare.com",
  "attention required! | cloudflare",
  "cf-browser-verification",
  "/cdn-cgi/challenge-platform",
]

const CHANNELS: Array<"chrome" | "msedge" | "chromium"> = ["chrome", "msedge", "chromium"]
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function isChallengeText(html: string): boolean {
  const lower = html.slice(0, 8_192).toLowerCase()
  return CHALLENGE_MARKERS.some((marker) => lower.includes(marker))
}

function assertAllowedUrl(url: URL): void {
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== SOURCE_HOST) {
    throw new Error(`Browser fallback refused non-allowlisted URL: ${url.origin}`)
  }
}

/**
 * Human-in-the-loop visible browser fallback for tiermaker.com.
 *
 * When plain HTTP receives a Cloudflare challenge (HTTP 403 / cf-mitigated), this opens
 * a visible window of the user's locally installed Chrome/Edge/Chromium so the human user
 * can complete the check directly. Subsequent requests to tiermaker.com run inside the same
 * browser session where TLS, User-Agent, and cookies match natively.
 *
 * Never runs headless, never clicks or attempts to solve challenges automatically.
 */
export class PlaywrightBrowserFallback implements BrowserFallback {
  private readonly profileDir: string
  private readonly executablePath?: string
  private readonly waitMs: number
  private readonly pollIntervalMs: number

  private context?: BrowserContext
  private page?: Page
  private launching?: Promise<Page>

  constructor(options: PlaywrightBrowserFallbackOptions) {
    this.profileDir = options.profileDir
    this.executablePath = options.executablePath
    this.waitMs = options.waitMs ?? DEFAULT_BROWSER_WAIT_MS
    this.pollIntervalMs = options.pollIntervalMs ?? 1_000
  }

  get isActive(): boolean {
    return Boolean(this.context && this.page && !this.page.isClosed())
  }

  private async ensurePage(): Promise<Page> {
    if (this.page && !this.page.isClosed() && this.context) {
      return this.page
    }
    if (this.launching) return this.launching

    this.launching = (async () => {
      mkdirSync(this.profileDir, { recursive: true })
      const context = await this.launchVisibleContext()
      this.context = context
      context.on("close", () => {
        if (this.context === context) {
          this.context = undefined
          this.page = undefined
        }
      })
      const existing = context.pages().find((p) => !p.isClosed())
      const page = existing ?? (await context.newPage())
      this.page = page
      return page
    })()

    try {
      return await this.launching
    } finally {
      this.launching = undefined
    }
  }

  private async launchVisibleContext(): Promise<BrowserContext> {
    const baseOpts = {
      headless: false,
      viewport: null,
    } as const

    if (this.executablePath) {
      try {
        return await chromium.launchPersistentContext(this.profileDir, {
          ...baseOpts,
          executablePath: this.executablePath,
        })
      } catch (error) {
        throw new SourceError(
          "source_blocked",
          `tiermaker.com requested Cloudflare verification, and launching the configured browser (${this.executablePath}) failed: ${error instanceof Error ? error.message : String(error)}.`,
        )
      }
    }

    const errors: string[] = []
    for (const channel of CHANNELS) {
      try {
        return await chromium.launchPersistentContext(this.profileDir, {
          ...baseOpts,
          channel,
        })
      } catch (error) {
        errors.push(`${channel}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`)
      }
    }

    throw new SourceError(
      "source_blocked",
      `tiermaker.com requested Cloudflare verification, and no local Chrome/Edge/Chromium browser could be launched (${errors.join("; ")}). Install Chrome, set TIERMAKER_BROWSER_PATH, or set TIERMAKER_BROWSER_FALLBACK=0.`,
    )
  }

  private async waitForManualVerification(page: Page, targetUrl: URL): Promise<{ status: number; html: string }> {
    await page.bringToFront().catch(() => undefined)
    const deadline = Date.now() + this.waitMs
    while (Date.now() < deadline) {
      if (page.isClosed()) {
        throw new SourceError(
          "source_blocked",
          "The visible browser window was closed before Cloudflare verification completed. Repeat the request to open it again.",
        )
      }
      await sleep(this.pollIntervalMs)
      try {
        const currentUrl = page.url()
        if (!currentUrl.startsWith(SOURCE_ORIGIN)) continue
        const html = await page.content()
        if (!isChallengeText(html)) {
          return { status: 200, html }
        }
      } catch {
        // Page is mid-navigation after the user completed the challenge; keep waiting.
      }
    }

    throw new SourceError(
      "source_blocked",
      `Opened ${targetUrl.href} in a visible browser window for manual Cloudflare verification. Complete the check in the browser window, then repeat your request.`,
    )
  }

  private async navigateHtml(page: Page, url: URL): Promise<BrowserFetchResult> {
    const response = await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 30_000 })
    const initialStatus = response?.status() ?? 200
    const html = await page.content()
    const cfMitigated = (response?.headers()["cf-mitigated"] ?? "").toLowerCase() === "challenge"

    if (initialStatus === 403 || cfMitigated || isChallengeText(html)) {
      const cleared = await this.waitForManualVerification(page, url)
      return {
        status: cleared.status,
        headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
        body: Buffer.from(cleared.html, "utf8"),
      }
    }

    const headers = new Headers()
    const rawHeaders = response?.headers() ?? {}
    for (const [key, value] of Object.entries(rawHeaders)) {
      if (key.toLowerCase() !== "content-encoding" && key.toLowerCase() !== "content-length") {
        headers.set(key, value)
      }
    }
    if (!headers.has("content-type")) headers.set("content-type", "text/html; charset=utf-8")
    return { status: initialStatus, headers, body: Buffer.from(html, "utf8") }
  }

  private async fetchSameOriginAsset(
    page: Page,
    url: URL,
    accept: string,
    extraHeaders?: Record<string, string>,
  ): Promise<BrowserFetchResult> {
    // Ensure the page is already on the tiermaker.com origin so credentials/cookies apply.
    if (!page.url().startsWith(SOURCE_ORIGIN)) {
      const landing = extraHeaders?.Referer && extraHeaders.Referer.startsWith(SOURCE_ORIGIN)
        ? new URL(extraHeaders.Referer)
        : new URL("/", SOURCE_ORIGIN)
      await this.navigateHtml(page, landing)
    }

    const runInBrowser = async () =>
      page.evaluate(
        async ({ target, acceptHeader }) => {
          const res = await fetch(target, {
            method: "GET",
            credentials: "include",
            headers: { Accept: acceptHeader },
          })
          const buf = await res.arrayBuffer()
          const bytes = new Uint8Array(buf)
          let binary = ""
          const chunkSize = 0x8000
          for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
          }
          return {
            status: res.status,
            contentType: res.headers.get("content-type") ?? "application/octet-stream",
            cfMitigated: res.headers.get("cf-mitigated") ?? "",
            base64: btoa(binary),
          }
        },
        { target: url.href, acceptHeader: accept },
      )

    let result = await runInBrowser()
    let body = Buffer.from(result.base64, "base64")
    const looksBlocked =
      result.status === 403 ||
      result.cfMitigated.toLowerCase() === "challenge" ||
      (result.contentType.toLowerCase().includes("html") && isChallengeText(body.toString("utf8")))

    if (looksBlocked) {
      const landing = extraHeaders?.Referer && extraHeaders.Referer.startsWith(SOURCE_ORIGIN)
        ? new URL(extraHeaders.Referer)
        : new URL("/", SOURCE_ORIGIN)
      await this.navigateHtml(page, landing)
      result = await runInBrowser()
      body = Buffer.from(result.base64, "base64")
    }

    const headers = new Headers({ "content-type": result.contentType })
    if (result.cfMitigated) headers.set("cf-mitigated", result.cfMitigated)
    return { status: result.status, headers, body }
  }

  async fetch(url: URL, accept: string, extraHeaders?: Record<string, string>): Promise<BrowserFetchResult> {
    assertAllowedUrl(url)
    const page = await this.ensurePage()
    if (accept.includes("text/html")) {
      return this.navigateHtml(page, url)
    }
    return this.fetchSameOriginAsset(page, url, accept, extraHeaders)
  }

  async close(): Promise<void> {
    const context = this.context
    this.context = undefined
    this.page = undefined
    if (context) {
      await context.close().catch(() => undefined)
    }
  }
}
