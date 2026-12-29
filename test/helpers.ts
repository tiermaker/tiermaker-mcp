import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Resvg } from "@resvg/resvg-js"
import { ComSource } from "../src/com-source.js"
import { createServer } from "../src/tools.js"
import {
  CATEGORIES_PAGE_HTML,
  CATEGORY_HTML,
  CREATE_HUGE_HTML,
  CREATE_LEGACY_HTML,
  CREATE_MODERN_HTML,
  HOMEPAGE_HTML,
  ROSTER_HUGE_JSON,
  ROSTER_LEGACY_JSON,
  ROSTER_MODERN_JSON,
  SEARCH_HTML,
} from "./fixtures/catalog.js"

export const EDITOR_BASE = "https://tiermaker.ru.example"

export function pngBytes(color = "#3b82f6"): Buffer {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="${color}"/></svg>`
  return Buffer.from(new Resvg(svg).render().asPng())
}

export type RecordedCall = { url: string; headers: Record<string, string> }

export function mockSourceFetch(calls: RecordedCall[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const headers: Record<string, string> = {}
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value
      })
    }
    calls.push({ url, headers })

    const parsed = new URL(url)
    const html = (body: string, extra: Record<string, string> = {}, status = 200) =>
      new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", ...extra } })
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

    if (parsed.pathname === "/categories/") return html(CATEGORIES_PAGE_HTML)
    if (parsed.pathname === "/") return html(HOMEPAGE_HTML)
    if (parsed.pathname === "/search/") return html(SEARCH_HTML)
    if (parsed.pathname === "/categories/video-games") return html(CATEGORY_HTML)
    if (parsed.pathname === "/create/pokemon-starters-99") {
      return html(CREATE_MODERN_HTML, { "set-cookie": "PHPSESSID=sess-modern-123; path=/" })
    }
    if (parsed.pathname === "/create/candy") {
      return html(CREATE_LEGACY_HTML, { "set-cookie": "PHPSESSID=sess-legacy-456; path=/" })
    }
    if (parsed.pathname === "/create/huge-roster") {
      return html(CREATE_HUGE_HTML, { "set-cookie": "PHPSESSID=sess-huge-789; path=/" })
    }
    if (parsed.pathname === "/api/" && parsed.searchParams.get("type") === "templates-v2") {
      const id = parsed.searchParams.get("id")
      if (id === "pokemon-starters-99") return json(ROSTER_MODERN_JSON)
      if (id === "candy") return json(ROSTER_LEGACY_JSON)
      if (id === "huge-roster") return json(ROSTER_HUGE_JSON)
      return json([], 404)
    }
    if (parsed.pathname.startsWith("/images/")) {
      if (parsed.pathname.includes("missing")) return new Response("not found", { status: 404 })
      return new Response(new Uint8Array(pngBytes()), { status: 200, headers: { "content-type": "image/png" } })
    }
    return html("Not found", {}, 404)
  }) as typeof fetch
}

export function mockExternalImageFetch(calls: RecordedCall[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    calls.push({ url, headers: {} })
    if (url.endsWith("/ok.png")) {
      return new Response(new Uint8Array(pngBytes("#ef4444")), { status: 200, headers: { "content-type": "image/png" } })
    }
    if (url.endsWith("/page.html")) {
      return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } })
    }
    return new Response("not found", { status: 404 })
  }) as typeof fetch
}

export async function connect(options: {
  sourceFetch?: typeof fetch
  externalImageFetch?: typeof fetch
  editorFetch?: typeof fetch
  shortLinks?: boolean
  calls?: RecordedCall[]
  externalCalls?: RecordedCall[]
} = {}) {
  const source = new ComSource({
    fetch: options.sourceFetch ?? mockSourceFetch(options.calls),
    externalImageFetch: options.externalImageFetch ?? mockExternalImageFetch(options.externalCalls),
    wait: async () => {},
    gapMs: 0,
  })
  const server = createServer({
    source,
    editorBaseUrl: EDITOR_BASE,
    editorFetch: options.editorFetch,
    shortLinks: options.shortLinks ?? false,
  })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "test", version: "0" })
  await Promise.all([server.connect(serverSide), client.connect(clientSide)])

  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>
    }
    const text = result.content.find((part) => part.type === "text")?.text ?? ""
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let data: any
    try {
      data = JSON.parse(text)
    } catch {
      data = undefined
    }
    return { isError: Boolean(result.isError), text, data, content: result.content }
  }

  return { client, call, source }
}
