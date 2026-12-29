import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { addItems, BoardStore, placeItems } from "../src/board.js"
import { fetchImage, renderBoardPng, renderBoardSvg } from "../src/render.js"
import { connect, pngBytes, type RecordedCall } from "./helpers.js"

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

describe("render_image", () => {
  it("renders inline PNG with cached template images, custom images, and failure placeholders", async () => {
    const sourceCalls: RecordedCall[] = []
    const externalCalls: RecordedCall[] = []
    const { call } = await connect({ calls: sourceCalls, externalCalls })

    const created = await call("create_tierlist", {
      title: "Привет, TierMaker",
      template_slug: "pokemon-starters-99",
    })
    const boardId = created.data.board_id
    await call("add_items", {
      board_id: boardId,
      items: [
        { label: "Custom OK", image_url: "https://img.example/ok.png" },
        { label: "Custom HTML", image_url: "https://img.example/page.html" },
        { label: "Missing", image_url: "https://tiermaker.com/images/missing.png" },
        { label: "Text Only" },
      ],
    })
    await call("place_items", { board_id: boardId, placements: { S: ["i1", "i4"], A: ["i2", "i5", "i6", "i7"] } })

    const first = await call("render_image", { board_id: boardId })
    expect(first.isError).toBe(false)
    expect(first.data.path).toBeUndefined()
    expect(first.data.bytes).toBeGreaterThan(1000)

    const imgPart = first.content.find((part) => part.type === "image")
    expect(imgPart?.mimeType).toBe("image/png")
    const png = Buffer.from(imgPart!.data!, "base64")
    expect(png.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true)
    expect(png.byteLength).toBe(first.data.bytes)

    const sourceImgCallsBefore = sourceCalls.filter((c) => c.url.includes("/images/template_images/")).length
    const externalCallsBefore = externalCalls.length

    // Second render hits the process-lifetime image cache for all successful images
    const second = await call("render_image", { board_id: boardId })
    expect(second.isError).toBe(false)
    expect(sourceCalls.filter((c) => c.url.includes("/images/template_images/")).length).toBe(sourceImgCallsBefore)
    expect(externalCalls.filter((c) => c.url.endsWith("/ok.png")).length).toBe(1)
    expect(externalCalls.length).toBe(externalCallsBefore)
  })

  it("writes to output_path only when explicitly requested", async () => {
    const { call } = await connect()
    const boardId = (await call("create_tierlist", { title: "Empty" })).data.board_id
    const dir = mkdtempSync(join(tmpdir(), "tiermaker-render-"))
    const outPath = join(dir, "nested", "board.png")
    const rendered = await call("render_image", { board_id: boardId, output_path: outPath })
    expect(rendered.isError).toBe(false)
    expect(rendered.data.path).toBe(outPath)
    expect(readFileSync(outPath).subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true)
  })

  it("renders synthetic boards to SVG and PNG cleanly", async () => {
    const store = new BoardStore()
    const board = store.create("Synthetic")
    addItems(board, [{ label: "Alpha" }, { label: "Beta", image_url: "https://img.example/ok.png" }])
    placeItems(board, { S: ["i1", "i2"] })
    const okFetch = (async () => new Response(new Uint8Array(pngBytes()), { headers: { "content-type": "image/png" } })) as typeof fetch
    const svg = await renderBoardSvg(board, okFetch, false)
    expect(svg).toContain("<svg")
    const png = await renderBoardPng(board, okFetch)
    expect(png.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true)
  })
})

describe("fetchImage limits", () => {
  const respond = (init: ResponseInit, body: BodyInit | null = new Uint8Array(pngBytes())) =>
    (async () => new Response(body, init)) as unknown as typeof fetch

  it("accepts valid images and rejects non-images, errors, and >5 MB bodies", async () => {
    expect(await fetchImage("https://x/a.png", respond({ headers: { "content-type": "image/png" } }))).toMatch(/^data:image\/png;base64,/)
    expect(await fetchImage("https://x/a", respond({ headers: { "content-type": "text/html" } }))).toBeUndefined()
    expect(await fetchImage("https://x/a", respond({ status: 500 }))).toBeUndefined()
    expect(await fetchImage("https://x/a", (async () => { throw new Error("net") }) as typeof fetch)).toBeUndefined()

    const big = new Uint8Array(5 * 1024 * 1024 + 1)
    expect(await fetchImage("https://x/a.png", respond({ headers: { "content-type": "image/png" } }, big))).toBeUndefined()
  })
})
