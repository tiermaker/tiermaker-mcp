import { describe, expect, it } from "vitest"
import type { BrowserFallback, BrowserFetchResult } from "../src/browser-fallback.js"
import { ComSource, normalizeCategorySlug, normalizeTemplateSlug } from "../src/com-source.js"
import { resolveBrowserFallback, resolveBrowserWaitMs, resolveProxyUrl } from "../src/config.js"
import { SourceError } from "../src/schema.js"
import {
  CATEGORIES_PAGE_HTML,
  CHALLENGE_HTML,
  CREATE_MODERN_HTML,
  HOMEPAGE_HTML,
  ROSTER_MODERN_JSON,
  SEARCH_HTML,
} from "./fixtures/catalog.js"

function createMockBrowserFallback(
  handler: (url: URL, accept: string) => Promise<BrowserFetchResult>,
): BrowserFallback & { calls: string[]; closed: boolean } {
  let active = false
  const calls: string[] = []
  let closed = false
  return {
    get isActive() { return active },
    get calls() { return calls },
    get closed() { return closed },
    async fetch(url: URL, accept: string) {
      calls.push(url.href)
      const result = await handler(url, accept)
      active = true
      return result
    },
    async close() {
      active = false
      closed = true
    },
  }
}

describe("URL/slug normalization", () => {
  it("accepts raw slugs, relative paths, and full tiermaker.com URLs", () => {
    expect(normalizeTemplateSlug("pokemon-starters-99")).toBe("pokemon-starters-99")
    expect(normalizeTemplateSlug("https://tiermaker.com/create/pokemon-starters-99")).toBe("pokemon-starters-99")
    expect(normalizeTemplateSlug("https://www.tiermaker.com/create/pokemon-starters-99/?ref=share")).toBe("pokemon-starters-99")
    expect(normalizeTemplateSlug("/create/pokemon-starters-99/")).toBe("pokemon-starters-99")

    expect(normalizeCategorySlug("video-games")).toBe("video-games")
    expect(normalizeCategorySlug("https://tiermaker.com/categories/video-games/")).toBe("video-games")
    expect(normalizeCategorySlug("/categories/video-games")).toBe("video-games")
  })

  it("rejects foreign hosts and malformed paths", () => {
    expect(() => normalizeTemplateSlug("https://evil.example/create/foo")).toThrow(/tiermaker\.com/)
    expect(() => normalizeTemplateSlug("https://tiermaker.com/categories/video-games")).toThrow(/\/create\/<slug>/)
    expect(() => normalizeCategorySlug("https://evil.example/categories/games")).toThrow(/tiermaker\.com/)
    expect(() => normalizeTemplateSlug("../etc/passwd")).toThrow(/Invalid/)
  })
})

describe("Browser fallback handoff", () => {
  it("does not launch the browser when plain HTTP succeeds", async () => {
    const browser = createMockBrowserFallback(async () => ({
      status: 200,
      headers: new Headers({ "content-type": "text/html" }),
      body: Buffer.from(SEARCH_HTML),
    }))
    const httpFetch = (async () =>
      new Response(SEARCH_HTML, { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch

    const source = new ComSource({ fetch: httpFetch, browserFallback: browser, wait: async () => {}, gapMs: 0 })
    const res = await source.searchTemplates({ query: "pokemon" })
    expect(res.templates).toHaveLength(2)
    expect(browser.calls).toEqual([])
    expect(browser.isActive).toBe(false)
  })

  it("switches to the visible browser session on 403/challenge and reuses it for subsequent requests", async () => {
    let httpCalls = 0
    const blockedHttp = (async () => {
      httpCalls++
      return new Response(CHALLENGE_HTML, {
        status: 403,
        headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
      })
    }) as typeof fetch

    const browser = createMockBrowserFallback(async (url) => {
      if (url.pathname === "/create/pokemon-starters-99") {
        return {
          status: 200,
          headers: new Headers({ "content-type": "text/html" }),
          body: Buffer.from(CREATE_MODERN_HTML),
        }
      }
      if (url.pathname === "/api/") {
        return {
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          body: Buffer.from(JSON.stringify(ROSTER_MODERN_JSON)),
        }
      }
      return {
        status: 200,
        headers: new Headers({ "content-type": "text/html" }),
        body: Buffer.from(SEARCH_HTML),
      }
    })

    const source = new ComSource({ fetch: blockedHttp, browserFallback: browser, wait: async () => {}, gapMs: 0 })

    // First call hits blocked plain HTTP once, then hands off to browser fallback
    const tpl = await source.getTemplate("https://tiermaker.com/create/pokemon-starters-99")
    expect(httpCalls).toBe(1)
    expect(tpl.slug).toBe("pokemon-starters-99")
    expect(tpl.itemCount).toBe(3)
    expect(browser.isActive).toBe(true)
    expect(browser.calls).toHaveLength(2) // /create/... and /api/... both through browser

    // Subsequent search goes directly through the active browser session without re-trying blocked HTTP
    const search = await source.searchTemplates({ query: "pokemon" })
    expect(httpCalls).toBe(1)
    expect(search.templates).toHaveLength(2)
    expect(browser.calls).toHaveLength(3)

    await source.close()
    expect(browser.closed).toBe(true)
  })

  it("avoids opening a browser in listCategories when /categories/ is blocked but / homepage is open", async () => {
    const httpFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname === "/categories/") {
        return new Response(CHALLENGE_HTML, { status: 403, headers: { "content-type": "text/html", "cf-mitigated": "challenge" } })
      }
      return new Response(HOMEPAGE_HTML, { status: 200, headers: { "content-type": "text/html" } })
    }) as typeof fetch

    const browser = createMockBrowserFallback(async () => ({
      status: 200,
      headers: new Headers({ "content-type": "text/html" }),
      body: Buffer.from(CATEGORIES_PAGE_HTML),
    }))

    const source = new ComSource({ fetch: httpFetch, browserFallback: browser, wait: async () => {}, gapMs: 0 })
    const res = await source.listCategories()
    expect(res.categories).toHaveLength(2)
    expect(res.note).toMatch(/homepage/i)
    expect(browser.calls).toEqual([])
  })

  it("uses browser fallback in listCategories when both /categories/ and / are blocked", async () => {
    const allBlocked = (async () =>
      new Response(CHALLENGE_HTML, { status: 403, headers: { "content-type": "text/html", "cf-mitigated": "challenge" } })) as typeof fetch

    const browser = createMockBrowserFallback(async () => ({
      status: 200,
      headers: new Headers({ "content-type": "text/html" }),
      body: Buffer.from(CATEGORIES_PAGE_HTML),
    }))

    const source = new ComSource({ fetch: allBlocked, browserFallback: browser, wait: async () => {}, gapMs: 0 })
    const res = await source.listCategories()
    expect(res.categories).toHaveLength(3)
    expect(browser.calls).toEqual(["https://tiermaker.com/categories/"])
  })

  it("surfaces source_blocked if the browser fallback itself still gets a challenge", async () => {
    const blockedHttp = (async () =>
      new Response(CHALLENGE_HTML, { status: 403, headers: { "content-type": "text/html" } })) as typeof fetch

    const stillBlocked = createMockBrowserFallback(async () => ({
      status: 403,
      headers: new Headers({ "content-type": "text/html", "cf-mitigated": "challenge" }),
      body: Buffer.from(CHALLENGE_HTML),
    }))

    const source = new ComSource({ fetch: blockedHttp, browserFallback: stillBlocked, wait: async () => {}, gapMs: 0 })
    await expect(source.searchTemplates({ query: "x" })).rejects.toBeInstanceOf(SourceError)
  })
})

describe("Config resolution", () => {
  it("resolves browser fallback, wait timeout, and proxy env vars", () => {
    expect(resolveBrowserFallback({}, "darwin")).toBe(true)
    expect(resolveBrowserFallback({ TIERMAKER_BROWSER_FALLBACK: "0" }, "darwin")).toBe(false)
    expect(resolveBrowserFallback({}, "linux")).toBe(false)
    expect(resolveBrowserFallback({ DISPLAY: ":0" }, "linux")).toBe(true)
    expect(resolveBrowserFallback({ TIERMAKER_BROWSER_FALLBACK: "1" }, "linux")).toBe(true)

    expect(resolveBrowserWaitMs({})).toBe(45_000)
    expect(resolveBrowserWaitMs({ TIERMAKER_BROWSER_WAIT_MS: "90000" })).toBe(90_000)

    expect(resolveProxyUrl({})).toBeUndefined()
    expect(resolveProxyUrl({ HTTPS_PROXY: "http://127.0.0.1:7890" })).toBe("http://127.0.0.1:7890")
  })
})
