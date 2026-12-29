import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { decodePayload } from "../src/codec.js"
import { connect, EDITOR_BASE } from "./helpers.js"

describe("MCP tools end-to-end", () => {
  it("exposes the expected tool catalog and searches/reads templates with source attribution", async () => {
    const { client, call } = await connect()
    const listed = await client.listTools()
    const names = listed.tools.map((t) => t.name).sort()
    expect(names).toEqual([
      "add_items",
      "create_tierlist",
      "export_json",
      "get_editor_link",
      "get_template",
      "get_tierlist",
      "list_categories",
      "move_item",
      "place_items",
      "remove_items",
      "remove_tier",
      "render_image",
      "search_templates",
      "set_tiers",
      "update_item",
      "update_tier",
    ])

    const cats = await call("list_categories")
    expect(cats.isError).toBe(false)
    expect(cats.data.categories).toHaveLength(3)
    expect(cats.data.source).toBe("tiermaker.com")

    const search = await call("search_templates", { query: "pokemon" })
    expect(search.isError).toBe(false)
    expect(search.data.templates).toHaveLength(2)
    expect(search.data.templates[0].sourceUrl).toBe("https://tiermaker.com/create/pokemon-sets-15676930")

    const tpl = await call("get_template", { slug: "https://tiermaker.com/create/pokemon-starters-99/", limit: 2, offset: 0 })
    expect(tpl.isError).toBe(false)
    expect(tpl.data.slug).toBe("pokemon-starters-99")
    expect(tpl.data.itemCount).toBe(3)
    expect(tpl.data.returnedCount).toBe(2)
    expect(tpl.data.hasMore).toBe(true)
    expect(tpl.data.source).toBe("tiermaker.com")
    expect(tpl.data.sourceUrl).toBe("https://tiermaker.com/create/pokemon-starters-99")

    const catSearch = await call("search_templates", { category: "https://tiermaker.com/categories/video-games" })
    expect(catSearch.isError).toBe(false)
    expect(catSearch.data.templates).toHaveLength(2)
  })

  it("refuses silent truncation of huge templates and allows subset import via limit/offset", async () => {
    const { call } = await connect()
    const rejected = await call("create_tierlist", { title: "Too Big", template_slug: "huge-roster" })
    expect(rejected.isError).toBe(true)
    expect(rejected.text).toContain("250")
    expect(rejected.text).toContain("200")

    const subset = await call("create_tierlist", {
      title: "Subset",
      template_slug: "huge-roster",
      limit: 10,
      offset: 50,
    })
    expect(subset.isError).toBe(false)
    expect(subset.data.item_count).toBe(10)
    expect(subset.data.template_item_count).toBe(250)
    expect(subset.data.imported_range).toEqual({ offset: 50, count: 10 })
    expect(subset.data.source_url).toBe("https://tiermaker.com/create/huge-roster")
  })

  it("supports full board editing lifecycle and enforces limits", async () => {
    const { call } = await connect()
    const created = await call("create_tierlist", {
      title: "Starters",
      template_slug: "pokemon-starters-99",
    })
    expect(created.isError).toBe(false)
    const boardId = created.data.board_id
    expect(created.data.pool_item_ids).toEqual(["i1", "i2", "i3"])

    const placed = await call("place_items", { board_id: boardId, placements: { S: ["i1", "i3"], A: ["i2"] } })
    expect(placed.isError).toBe(false)
    expect(placed.data.pool_item_ids).toEqual([])

    const moved = await call("move_item", { board_id: boardId, item_id: "i2", tier_id: "S", position: 0 })
    expect(moved.data.tiers.find((t: { id: string }) => t.id === "S").item_ids).toEqual(["i2", "i1", "i3"])

    const updatedTier = await call("update_tier", { board_id: boardId, tier_id: "S", label: "GOAT", color: "gold", position: 0 })
    expect(updatedTier.data.tiers[0]).toMatchObject({ id: "S", label: "GOAT", color: "#fbbf24" })

    const setTiersRes = await call("set_tiers", {
      board_id: boardId,
      tiers: [{ id: "S", label: "Best" }, { label: "Meh", color: "#64748b" }],
    })
    expect(setTiersRes.isError).toBe(false)
    expect(setTiersRes.data.tiers).toHaveLength(2)

    const removedTier = await call("remove_tier", { board_id: boardId, tier_id: "S" })
    expect(removedTier.data.pool_item_ids).toEqual(["i1", "i2", "i3"])

    const added = await call("add_items", { board_id: boardId, items: [{ label: "Pikachu", image_url: "https://img.example/ok.png" }] })
    expect(added.data.added_item_ids).toEqual(["i4"])

    const badHttp = await call("add_items", { board_id: boardId, items: [{ label: "Insecure", image_url: "http://img.example/ok.png" }] })
    expect(badHttp.isError).toBe(true)
    expect(badHttp.text).toMatch(/https/i)

    const updatedItem = await call("update_item", { board_id: boardId, item_id: "i4", label: "Raichu" })
    expect(updatedItem.isError).toBe(false)

    const removed = await call("remove_items", { board_id: boardId, item_ids: ["i4"] })
    expect(removed.data.item_count).toBe(3)

    const full = await call("get_tierlist", { board_id: boardId })
    expect(full.data.items).toHaveLength(3)

    // Tier limit violation
    const tooManyTiers = await call("set_tiers", {
      board_id: boardId,
      tiers: Array.from({ length: 21 }, (_, i) => ({ label: `T${i}` })),
    })
    expect(tooManyTiers.isError).toBe(true)
  })

  it("exports inline TierListImport v1 JSON with source attribution and optional output_path", async () => {
    const { call } = await connect()
    const created = await call("create_tierlist", { title: "Candy", template_slug: "candy" })
    const boardId = created.data.board_id

    const exported = await call("export_json", { board_id: boardId })
    expect(exported.isError).toBe(false)
    expect(exported.data.board.version).toBe(1)
    expect(exported.data.board.templateSlug).toBe("candy")
    expect(exported.data.source).toBe("tiermaker.com")
    expect(exported.data.sourceUrl).toBe("https://tiermaker.com/create/candy")
    expect(exported.data.file).toBeUndefined()

    const dir = mkdtempSync(join(tmpdir(), "tiermaker-export-"))
    const outPath = join(dir, "candy.tierlist.json")
    const saved = await call("export_json", { board_id: boardId, output_path: outPath })
    expect(saved.data.file).toBe(outPath)
    expect(existsSync(outPath)).toBe(true)
    expect(JSON.parse(readFileSync(outPath, "utf8")).title).toBe("Candy")
  })

  it("generates tiermaker.ru editor links (#tm= and short /s/<id> with graceful fallback)", async () => {
    // 1. Offline #tm= link
    const local = await connect({ shortLinks: false })
    const b1 = (await local.call("create_tierlist", { title: "Drinks", items: [{ label: "Tea" }, { label: "Coffee" }] })).data.board_id
    await local.call("place_items", { board_id: b1, placements: { S: ["i1"], A: ["i2"] } })
    const link1 = await local.call("get_editor_link", { board_id: b1 })
    expect(link1.isError).toBe(false)
    expect(link1.data.url).toMatch(new RegExp(`^${EDITOR_BASE}/create#tm=`))
    const decoded = decodePayload(link1.data.url.split("#tm=")[1])
    expect(decoded.title).toBe("Drinks")
    expect(decoded.placements.S).toEqual(["i1"])

    // 2. Short link success
    const shortOk = await connect({
      shortLinks: true,
      editorFetch: (async () =>
        new Response(JSON.stringify({ id: "AbCdEf1234", expires_at: "2027-06-01T00:00:00Z" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    })
    const b2 = (await shortOk.call("create_tierlist", { title: "Short", items: [{ label: "A" }] })).data.board_id
    const link2 = await shortOk.call("get_editor_link", { board_id: b2 })
    expect(link2.data.url).toBe(`${EDITOR_BASE}/s/AbCdEf1234`)
    expect(link2.data.expires_at).toBe("2027-06-01T00:00:00Z")

    // 3. Short link failure falls back to #tm=
    const shortFail = await connect({
      shortLinks: true,
      editorFetch: (async () => new Response("down", { status: 503 })) as typeof fetch,
    })
    const b3 = (await shortFail.call("create_tierlist", { title: "Fallback", items: [{ label: "A" }] })).data.board_id
    const link3 = await shortFail.call("get_editor_link", { board_id: b3 })
    expect(link3.data.url).toMatch(new RegExp(`^${EDITOR_BASE}/create#tm=`))
    expect(link3.data.note).toMatch(/503/)
  })
})
