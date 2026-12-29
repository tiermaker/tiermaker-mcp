import { describe, expect, it } from "vitest"
import {
  ComSource,
  assertAllowlistedSourceUrl,
  humanizeFilename,
  isChallengeHtml,
  parseCategories,
  parseCreatePage,
  parseRoster,
  parseTemplateList,
} from "../src/com-source.js"
import { SourceError } from "../src/schema.js"
import {
  CATEGORIES_PAGE_HTML,
  CATEGORY_HTML,
  CHALLENGE_HTML,
  CREATE_LEGACY_HTML,
  CREATE_MODERN_HTML,
  HOMEPAGE_HTML,
  ROSTER_LEGACY_JSON,
  ROSTER_MODERN_JSON,
  SEARCH_HTML,
} from "./fixtures/catalog.js"
import { mockSourceFetch, pngBytes, type RecordedCall } from "./helpers.js"

describe("HTML and JSON parsers", () => {
  it("parses categories and ignores nested tier-lists links", () => {
    const cats = parseCategories(CATEGORIES_PAGE_HTML)
    expect(cats).toEqual([
      { slug: "video-games", title: "Video Games" },
      { slug: "anime-and-manga", title: "Anime & Manga" },
      { slug: "food-and-drink", title: "Food and Drink" },
    ])
  })

  it("parses search results with background-image thumbnails and pagination", () => {
    const parsed = parseTemplateList(SEARCH_HTML, 1)
    expect(parsed.hasNextPage).toBe(true)
    expect(parsed.templates).toEqual([
      {
        slug: "pokemon-sets-15676930",
        title: "EVERY POKEMON CARD SET",
        itemCount: 128,
        thumbUrl: "https://tiermaker.com/images/templates/pokemon-sets-15676930/cover.png",
        sourceUrl: "https://tiermaker.com/create/pokemon-sets-15676930",
      },
      {
        slug: "pokemon-unite-17093910",
        title: "Pokemon Unite & Co",
        itemCount: 1493,
        thumbUrl: "https://tiermaker.com/images/media/hero_images/2024/pokemon-unite.png",
        sourceUrl: "https://tiermaker.com/create/pokemon-unite-17093910",
      },
    ])
  })

  it("parses category listings with lazy data-src images and comma-formatted counts", () => {
    const parsed = parseTemplateList(CATEGORY_HTML, 1)
    expect(parsed.hasNextPage).toBe(false)
    expect(parsed.templates).toEqual([
      {
        slug: "1000-video-games-15303565",
        title: "1000+ Video Games",
        itemCount: 1493,
        thumbUrl: "https://tiermaker.com/images/templates/1000-video-games.png",
        sourceUrl: "https://tiermaker.com/create/1000-video-games-15303565",
      },
      {
        slug: "candy",
        title: "Candy",
        itemCount: 24,
        thumbUrl: "https://tiermaker.com/images/templates/candy.jpg",
        sourceUrl: "https://tiermaker.com/create/candy",
      },
    ])
  })

  it("parses modern and legacy /create/<slug> pages", () => {
    const modern = parseCreatePage(CREATE_MODERN_HTML, "pokemon-starters-99")
    expect(modern).toEqual({
      slug: "pokemon-starters-99",
      title: "Pokemon Starters",
      description: "Rank the best starters across generations.",
      category: "Pokemon",
      categorySlug: "pokemon",
      coverUrl: "https://tiermaker.com/images/templates/pokemon-starters-99/cover.png",
      lastEdited: "2026-12-23 21:18:41",
      baseImagePath: "/images/template_images/2024/99/pokemon-starters-99",
      itemCountHint: 3,
    })

    const legacy = parseCreatePage(CREATE_LEGACY_HTML, "candy")
    expect(legacy).toEqual({
      slug: "candy",
      title: "Candy",
      description: "Classic candy brands",
      category: "Food and Drink",
      categorySlug: "food-and-drink",
      coverUrl: "https://tiermaker.com/images/templates/candy-cover.png",
      lastEdited: "2019-01-17",
    })
  })

  it("parses modern and legacy templates-v2 rosters and humanizes filenames", () => {
    const modernItems = parseRoster(ROSTER_MODERN_JSON, "pokemon-starters-99", "/images/template_images/2024/99/pokemon-starters-99")
    expect(modernItems).toEqual([
      {
        name: "Bulbasaur",
        imageUrl: "https://tiermaker.com/images/template_images/2024/99/pokemon-starters-99/zzzzz-17000001_bulbasaur.png",
      },
      {
        name: "Charmander V2",
        imageUrl: "https://tiermaker.com/images/template_images/2024/99/pokemon-starters-99/charmander-v2.webp",
      },
      {
        name: "Shiny Squirtle",
        imageUrl: "https://tiermaker.com/images/template_images/2024/99/pokemon-starters-99/squirtle_shiny.png",
      },
    ])

    const legacyItems = parseRoster(ROSTER_LEGACY_JSON, "candy")
    expect(legacyItems).toEqual([
      {
        name: "Item 1",
        imageUrl: "https://tiermaker.com/images/chart/chart/candy/06fbf809-5fd7-4368-9ce7-6829e02f952bjpeg",
      },
      {
        name: "Reeses Peanut Butter Cups",
        imageUrl: "https://tiermaker.com/images/chart/chart/candy/reeses_peanut_butter_cups.png",
      },
    ])

    expect(humanizeFilename("100.png", 4)).toBe("Item 5")
    expect(humanizeFilename("super-mario-64.jpg", 0)).toBe("Super Mario 64")
  })

  it("rejects malformed roster payloads with source_unavailable", () => {
    expect(() => parseRoster({ bad: true }, "broken")).toThrowError(SourceError)
    try {
      parseRoster([], "broken")
    } catch (error) {
      expect(error).toBeInstanceOf(SourceError)
      expect((error as SourceError).code).toBe("source_unavailable")
    }
  })

  it("detects Cloudflare challenge HTML", () => {
    expect(isChallengeHtml(CHALLENGE_HTML)).toBe(true)
    expect(isChallengeHtml(HOMEPAGE_HTML)).toBe(false)
  })
})

describe("ComSource client behavior", () => {
  it("captures PHPSESSID cookie and sends lastEdited + Referer to templates-v2 API", async () => {
    const calls: RecordedCall[] = []
    const source = new ComSource({ fetch: mockSourceFetch(calls), wait: async () => {}, gapMs: 0 })

    const page1 = await source.getTemplate("pokemon-starters-99", { limit: 2, offset: 0 })
    expect(page1.itemCount).toBe(3)
    expect(page1.returnedCount).toBe(2)
    expect(page1.hasMore).toBe(true)
    expect(page1.exceedsBoardLimit).toBe(false)
    expect(page1.source).toBe("tiermaker.com")
    expect(page1.sourceUrl).toBe("https://tiermaker.com/create/pokemon-starters-99")
    expect(source.getCookieHeader()).toContain("PHPSESSID=sess-modern-123")

    const apiCall = calls.find((c) => c.url.includes("/api/?type=templates-v2"))
    expect(apiCall).toBeDefined()
    expect(apiCall!.url).toContain("id=pokemon-starters-99")
    expect(apiCall!.url).toContain("lastEdited=2026-12-23+21%3A18%3A41")
    expect(apiCall!.headers.cookie).toContain("PHPSESSID=sess-modern-123")
    expect(apiCall!.headers.referer).toBe("https://tiermaker.com/create/pokemon-starters-99")

    // Second page reuses in-memory template cache without hitting network again
    const countBefore = calls.length
    const page2 = await source.getTemplate("pokemon-starters-99", { limit: 2, offset: 2 })
    expect(calls.length).toBe(countBefore)
    expect(page2.returnedCount).toBe(1)
    expect(page2.hasMore).toBe(false)
  })

  it("reports huge templates cleanly with exceedsBoardLimit and paging", async () => {
    const source = new ComSource({ fetch: mockSourceFetch(), wait: async () => {}, gapMs: 0 })
    const res = await source.getTemplate("huge-roster", { limit: 25, offset: 200 })
    expect(res.itemCount).toBe(250)
    expect(res.exceedsBoardLimit).toBe(true)
    expect(res.returnedCount).toBe(25)
    expect(res.offset).toBe(200)
    expect(res.hasMore).toBe(true)
  })

  it("surfaces source_blocked on 403 / Cloudflare challenge without retrying", async () => {
    let attempts = 0
    const blockedFetch = (async () => {
      attempts++
      return new Response(CHALLENGE_HTML, {
        status: 403,
        headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
      })
    }) as typeof fetch
    const source = new ComSource({ fetch: blockedFetch, wait: async () => {}, gapMs: 0 })

    let caught: unknown
    try {
      await source.searchTemplates({ query: "mario" })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(SourceError)
    expect((caught as SourceError).code).toBe("source_blocked")
    expect(attempts).toBe(1)
  })

  it("falls back to homepage featured categories when /categories/ is blocked", async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname === "/categories/") {
        return new Response(CHALLENGE_HTML, { status: 403, headers: { "content-type": "text/html", "cf-mitigated": "challenge" } })
      }
      if (url.pathname === "/") {
        return new Response(HOMEPAGE_HTML, { status: 200, headers: { "content-type": "text/html" } })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch
    const source = new ComSource({ fetch: fetchImpl, wait: async () => {}, gapMs: 0 })
    const res = await source.listCategories()
    expect(res.categories).toHaveLength(2)
    expect(res.note).toMatch(/homepage/i)
  })

  it("honors Retry-After on 429 and returns source_unavailable after exhausting 5xx retries", async () => {
    const waits: number[] = []
    let count = 0
    const flaky = (async () => {
      count++
      if (count === 1) {
        return new Response("slow down", { status: 429, headers: { "retry-after": "3" } })
      }
      return new Response(SEARCH_HTML, { status: 200, headers: { "content-type": "text/html" } })
    }) as typeof fetch
    const source = new ComSource({ fetch: flaky, wait: async (ms) => { waits.push(ms) }, gapMs: 0 })
    const okRes = await source.searchTemplates({ query: "pokemon" })
    expect(okRes.templates).toHaveLength(2)
    expect(waits).toEqual([3000])

    let downCalls = 0
    const always500 = (async () => {
      downCalls++
      return new Response("error", { status: 502 })
    }) as typeof fetch
    const downSource = new ComSource({ fetch: always500, wait: async () => {}, gapMs: 0, maxRetries: 2 })
    await expect(downSource.searchTemplates({ query: "x" })).rejects.toMatchObject({ code: "source_unavailable" })
    expect(downCalls).toBe(3)
  })

  it("serializes requests and enforces politeness gapMs", async () => {
    let clock = 1000
    const waits: number[] = []
    const source = new ComSource({
      fetch: mockSourceFetch(),
      now: () => clock,
      wait: async (ms) => {
        waits.push(ms)
        clock += ms
      },
      gapMs: 1000,
    })
    await Promise.all([source.searchTemplates({ query: "a" }), source.searchTemplates({ query: "b" })])
    expect(waits).toEqual([1000])
  })

  it("caches fetched image bytes in process memory and avoids repeat downloads", async () => {
    const calls: RecordedCall[] = []
    const source = new ComSource({ fetch: mockSourceFetch(calls), wait: async () => {}, gapMs: 0 })
    const imgUrl = "https://tiermaker.com/images/template_images/2024/99/a.png"
    const first = await source.fetchImageBytes(imgUrl)
    const second = await source.fetchImageBytes(imgUrl)
    expect(first.body.equals(pngBytes())).toBe(true)
    expect(second.body.equals(first.body)).toBe(true)
    expect(calls.filter((c) => c.url === imgUrl)).toHaveLength(1)
    expect(source.cachedImageCount).toBe(1)
  })

  it("rejects redirects off the allowlisted tiermaker.com host", async () => {
    const evilRedirect = (async () =>
      new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } })) as typeof fetch
    const source = new ComSource({ fetch: evilRedirect, wait: async () => {}, gapMs: 0, maxRetries: 0 })
    await expect(source.searchTemplates({ query: "x" })).rejects.toThrow(/source_unavailable|non-allowlisted/i)
    expect(() => assertAllowlistedSourceUrl("http://tiermaker.com/")).toThrow(/non-allowlisted/)
    expect(() => assertAllowlistedSourceUrl("https://evil.example/")).toThrow(/non-allowlisted/)
  })
})

describe.skipIf(process.env.MCP_LIVE !== "1")("ComSource live integration (MCP_LIVE=1)", () => {
  it("reads live categories, search, and a template roster from tiermaker.com", async () => {
    const source = new ComSource()
    const cats = await source.listCategories()
    expect(cats.categories.length).toBeGreaterThan(0)
    const search = await source.searchTemplates({ query: "pokemon" })
    expect(search.templates.length).toBeGreaterThan(0)
    const first = search.templates[0]!
    const tpl = await source.getTemplate(first.slug, { limit: 5 })
    expect(tpl.items.length).toBeGreaterThan(0)
  }, 30_000)
})
