import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { z } from "zod"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import {
  BoardStore,
  addItems,
  details,
  moveItem,
  placeItems,
  removeItems,
  removeTier,
  setTiers,
  summary,
  toImport,
  updateItem,
  updateTier,
} from "./board.js"
import { ComSource, type ComSourceOptions } from "./com-source.js"
import { buildEditorLink, encodePayload, payloadSize, saveDraft } from "./codec.js"
import { DEFAULT_EDITOR_BASE_URL, VERSION } from "./config.js"
import type { Fetch } from "./public-fetch.js"
import { renderBoardPng } from "./render.js"
import { BoardError, MAX_COMPRESSED_BYTES, MAX_ITEMS, MAX_TEXT_LENGTH, MAX_TIERS, fail } from "./schema.js"
import { MemoryBoardStore } from "./storage.js"

export type ServerDeps = {
  /** Pre-configured tiermaker.com source client (or constructed from `sourceOptions`). */
  source?: ComSource
  sourceOptions?: ComSourceOptions
  /** Base URL for the tiermaker.ru editor handoff links (default https://tiermaker.ru). */
  editorBaseUrl?: string
  /** Optional custom fetch used for tiermaker.ru short-link creation in tests. */
  editorFetch?: Fetch
  /** Save boards to tiermaker.ru for `/s/<id>` short links (falls back to `#tm=`). */
  shortLinks?: boolean
  store?: BoardStore
}

const boardId = z.string().max(128).describe("Board id returned by create_tierlist")
const tierInput = z.object({
  id: z.string().optional().describe("Keep an existing tier id to preserve its items; omit for a new tier"),
  label: z.string().describe(`Tier name, up to ${MAX_TEXT_LENGTH} characters`),
  color: z.string().optional().describe('CSS color, e.g. "#ef4444"'),
})
const itemInput = z.object({
  label: z.string().optional().describe("Text shown on the card"),
  image_url: z.string().optional().describe("Direct https link to an image"),
})

type ToolResult = {
  structuredContent?: Record<string, unknown>
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>
  isError?: boolean
}

function ok(data: unknown): ToolResult {
  return {
    structuredContent: data as Record<string, unknown>,
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  }
}

function failure(error: unknown): ToolResult {
  const message =
    error instanceof BoardError
      ? error.message
      : `Unexpected error: ${error instanceof Error ? error.message : String(error)}`
  return { isError: true, content: [{ type: "text" as const, text: message }] }
}

function safely<A extends unknown[]>(handler: (...args: A) => ToolResult | Promise<ToolResult>) {
  return async (...args: A): Promise<ToolResult> => {
    try {
      return await handler(...args)
    } catch (error) {
      return failure(error)
    }
  }
}

function writeOutputFile(path: string, data: string | Buffer): string {
  const full = resolve(path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, data)
  return full
}

export function createServer(deps: ServerDeps = {}): McpServer {
  const store = deps.store ?? new MemoryBoardStore()
  const source = deps.source ?? new ComSource(deps.sourceOptions)
  const editorBaseUrl = deps.editorBaseUrl ?? DEFAULT_EDITOR_BASE_URL
  const shortLinks = deps.shortLinks ?? true
  const imageFetcher = source.createImageFetcher()

  const server = new McpServer({ name: "tiermaker-mcp", version: VERSION })
  const mutations = new Set([
    "set_tiers",
    "update_tier",
    "remove_tier",
    "add_items",
    "update_item",
    "remove_items",
    "place_items",
    "move_item",
  ])

  function tool<S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    handler: (args: z.infer<z.ZodObject<S>>) => Promise<ToolResult>,
  ) {
    const readOnly = !mutations.has(name) && !["create_tierlist", "get_editor_link"].includes(name)
    const inputSchema = z.object(shape).strict()
    server.registerTool<z.ZodRawShape, typeof inputSchema>(
      name,
      {
        title: name.split("_").map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" "),
        description,
        inputSchema,
        annotations: {
          readOnlyHint: readOnly,
          destructiveHint: name.startsWith("remove_") || name === "set_tiers",
          idempotentHint: readOnly && !["render_image", "get_editor_link", "export_json"].includes(name),
          openWorldHint: ["search_templates", "list_categories", "get_template", "render_image", "get_editor_link"].includes(name),
        },
      },
      async (args) => handler(args),
    )
  }

  tool(
    "search_templates",
    "Search public tiermaker.com templates by query and/or category slug (or tiermaker.com/categories/<slug> URL). Returns slugs, titles, item counts, thumbnails, and source URLs.",
    {
      query: z.string().max(256).optional().describe("Search query"),
      category: z.string().max(256).optional().describe("Category slug from list_categories or a tiermaker.com/categories/<slug> URL"),
      page: z.number().int().min(1).max(100).optional().describe("1-based results page"),
    },
    safely(async ({ query, category, page }) => ok(await source.searchTemplates({ query, category, page }))),
  )

  tool(
    "list_categories",
    "List public template categories available on tiermaker.com.",
    {},
    safely(async () => {
      const result = await source.listCategories()
      return ok({ ...result, source: "tiermaker.com" })
    }),
  )

  tool(
    "get_template",
    `Fetch a tiermaker.com template's metadata and public item roster (names and image URLs). Accepts either a template slug or a full https://tiermaker.com/create/<slug> URL. Supports limit/offset paging so templates larger than the ${MAX_ITEMS}-item board limit can be inspected without silent truncation.`,
    {
      slug: z.string().max(512).describe("Template slug or full https://tiermaker.com/create/<slug> URL"),
      limit: z.number().int().min(1).max(500).optional().describe(`Number of items to return (default ${MAX_ITEMS})`),
      offset: z.number().int().min(0).optional().describe("0-based item offset for paging"),
    },
    safely(async ({ slug, limit, offset }) => ok(await source.getTemplate(slug, { limit, offset }))),
  )

  tool(
    "create_tierlist",
    `Create a local in-memory tier-list board (lives only for this stdio session; nothing is written to tiermaker.com). Without tiers you get S/A/B/C/D. Optionally pre-fill the pool from a tiermaker.com template_slug or full https://tiermaker.com/create/<slug> URL (use limit/offset for templates with >${MAX_ITEMS} items) and/or custom items[]. Limits: ${MAX_TIERS} tiers, ${MAX_ITEMS} items.`,
    {
      title: z.string().describe(`Board title, up to ${MAX_TEXT_LENGTH} characters`),
      tiers: z.array(tierInput).max(MAX_TIERS).optional(),
      template_slug: z.string().max(512).optional().describe("Optional tiermaker.com template slug or full https://tiermaker.com/create/<slug> URL"),
      limit: z.number().int().min(1).max(MAX_ITEMS).optional().describe(`Max items to import from template_slug (up to ${MAX_ITEMS})`),
      offset: z.number().int().min(0).optional().describe("0-based offset into template_slug's item roster"),
      items: z.array(itemInput).max(MAX_ITEMS).optional().describe("Optional custom items to add to the pool"),
    },
    safely(async ({ title, tiers, template_slug, limit, offset, items }) => {
      let templateInfo: { slug: string; sourceUrl: string; total: number; offset: number; count: number } | undefined
      const initialItems: Array<{ label?: string; image_url?: string }> = []

      if (template_slug) {
        const full = await source.fetchFullTemplate(template_slug)
        const start = offset ?? 0
        if (start >= full.itemCount) {
          fail(`offset ${start} is out of range for template "${full.slug}" (${full.itemCount} items).`)
        }
        const remaining = full.itemCount - start
        if (limit === undefined && remaining > MAX_ITEMS) {
          fail(
            `Template "${full.slug}" has ${full.itemCount} items (remaining from offset ${start}: ${remaining}), which exceeds the board limit of ${MAX_ITEMS}. Call get_template to browse the roster and pass limit (<= ${MAX_ITEMS}) and optional offset to create_tierlist.`,
          )
        }
        const count = limit === undefined ? remaining : Math.min(limit, remaining)
        const subset = full.items.slice(start, start + count)
        for (const item of subset) {
          initialItems.push({ label: item.name, image_url: item.imageUrl })
        }
        templateInfo = {
          slug: full.slug,
          sourceUrl: full.sourceUrl,
          total: full.itemCount,
          offset: start,
          count: subset.length,
        }
      }

      if (items) {
        initialItems.push(...items)
      }
      if (initialItems.length > MAX_ITEMS) {
        fail(`A board can have at most ${MAX_ITEMS} items (requested ${initialItems.length}).`)
      }

      const board = store.create(title, tiers)
      if (templateInfo) {
        board.templateSlug = templateInfo.slug
        board.templateSourceUrl = templateInfo.sourceUrl
      }
      if (initialItems.length > 0) {
        addItems(board, initialItems)
      }
      store.save(board)

      return ok({
        ...summary(board),
        ...(templateInfo
          ? {
              source: "tiermaker.com",
              template_item_count: templateInfo.total,
              imported_range: { offset: templateInfo.offset, count: templateInfo.count },
            }
          : {}),
      })
    }),
  )

  tool(
    "set_tiers",
    "Replace the whole tier list (names, colors, order). Tiers that keep their id keep their items; items of dropped tiers return to the pool.",
    { board_id: boardId, tiers: z.array(tierInput).max(MAX_TIERS) },
    safely(({ board_id, tiers }) =>
      store.transaction(() => {
        const board = store.get(board_id)
        setTiers(board, tiers)
        return ok(summary(board))
      }),
    ),
  )

  tool(
    "update_tier",
    "Change a tier's label, color, or position (0 = top).",
    {
      board_id: boardId,
      tier_id: z.string(),
      label: z.string().optional(),
      color: z.string().optional(),
      position: z.number().int().min(0).optional(),
    },
    safely(({ board_id, tier_id, ...patch }) =>
      store.transaction(() => {
        const board = store.get(board_id)
        updateTier(board, tier_id, patch)
        return ok(summary(board))
      }),
    ),
  )

  tool(
    "remove_tier",
    "Remove a tier; its items return to the unplaced pool.",
    { board_id: boardId, tier_id: z.string() },
    safely(({ board_id, tier_id }) =>
      store.transaction(() => {
        const board = store.get(board_id)
        removeTier(board, tier_id)
        return ok(summary(board))
      }),
    ),
  )

  tool(
    "add_items",
    `Add cards to the unplaced pool. Each needs a label, an https image_url, or both. Board limit: ${MAX_ITEMS} items.`,
    { board_id: boardId, items: z.array(itemInput).min(1).max(MAX_ITEMS) },
    safely(({ board_id, items }) =>
      store.transaction(() => {
        const board = store.get(board_id)
        const added = addItems(board, items)
        return ok({ ...summary(board), added_item_ids: added.map((item) => item.id) })
      }),
    ),
  )

  tool(
    "update_item",
    "Change an item's label or https image_url (null removes it; at least one must remain).",
    {
      board_id: boardId,
      item_id: z.string(),
      label: z.string().nullable().optional(),
      image_url: z.string().nullable().optional(),
    },
    safely(({ board_id, item_id, ...patch }) =>
      store.transaction(() => {
        const board = store.get(board_id)
        updateItem(board, item_id, patch)
        return ok(summary(board))
      }),
    ),
  )

  tool(
    "remove_items",
    "Delete items from the board.",
    { board_id: boardId, item_ids: z.array(z.string()).min(1) },
    safely(({ board_id, item_ids }) =>
      store.transaction(() => {
        const board = store.get(board_id)
        removeItems(board, item_ids)
        return ok(summary(board))
      }),
    ),
  )

  tool(
    "place_items",
    "Set the contents of the listed tiers: {tier_id: [item_ids]}, order = array order. Items listed in a tier leave their previous place; tiers not mentioned are untouched; items omitted from a listed tier return to the pool.",
    { board_id: boardId, placements: z.record(z.string(), z.array(z.string())) },
    safely(({ board_id, placements }) =>
      store.transaction(() => {
        const board = store.get(board_id)
        placeItems(board, placements)
        return ok(summary(board))
      }),
    ),
  )

  tool(
    "move_item",
    'Move one item to a tier id or to "pool", optionally at a position (0 = first).',
    {
      board_id: boardId,
      item_id: z.string(),
      tier_id: z.string().describe('Tier id or "pool"'),
      position: z.number().int().min(0).optional(),
    },
    safely(({ board_id, item_id, tier_id, position }) =>
      store.transaction(() => {
        const board = store.get(board_id)
        moveItem(board, item_id, tier_id, position)
        return ok(summary(board))
      }),
    ),
  )

  tool(
    "get_tierlist",
    "Return the full current board state: tiers with placed item ids, unplaced pool, and all items.",
    { board_id: boardId },
    safely(({ board_id }) => ok(details(store.get(board_id)))),
  )

  tool(
    "render_image",
    "Render the board to a PNG returned inline as MCP image content. Image fetches are SSRF-guarded and cached in memory for the session; unavailable images render as placeholders. Nothing is written to disk unless output_path is explicitly provided.",
    {
      board_id: boardId,
      output_path: z.string().optional().describe("Optional local file path to also save the rendered PNG"),
    },
    safely(async ({ board_id, output_path }) => {
      const board = store.get(board_id)
      const png = await renderBoardPng(board, imageFetcher)
      const savedPath = output_path ? writeOutputFile(output_path, png) : undefined
      const meta = { bytes: png.byteLength, ...(savedPath ? { path: savedPath } : {}) }
      return {
        structuredContent: meta,
        content: [
          { type: "text" as const, text: JSON.stringify(meta) },
          { type: "image" as const, data: png.toString("base64"), mimeType: "image/png" },
        ],
      }
    }),
  )

  tool(
    "get_editor_link",
    "Generate a link to continue editing this board in the tiermaker.ru editor (`#tm=` URL or `/s/<id>` short link when enabled; tiermaker.com is read-only and does not accept pre-populated boards). If the board is too large for a URL, returns inline TierListImport v1 JSON with import instructions.",
    { board_id: boardId },
    safely(async ({ board_id }) => {
      const board = store.get(board_id)
      const payload = toImport(board)
      if (payloadSize(payload) <= MAX_COMPRESSED_BYTES) {
        const encoded = encodePayload(payload)
        let url = buildEditorLink(editorBaseUrl, encoded)
        let note: string | undefined
        let expires_at: string | undefined
        if (shortLinks) {
          const saved = await saveDraft(editorBaseUrl, encoded, deps.editorFetch)
          if (saved.ok) {
            url = saved.draft.url
            expires_at = saved.draft.expiresAt
          } else {
            note = `Short link unavailable (${saved.reason}); returning full #tm= link instead.`
          }
        }
        return ok({
          url,
          markdown: `[Continue in tiermaker.ru editor](${url})`,
          editor: "tiermaker.ru",
          ...(expires_at ? { expires_at } : {}),
          ...(note ? { note } : {}),
          ...(board.templateSourceUrl ? { source: "tiermaker.com", sourceUrl: board.templateSourceUrl } : {}),
        })
      }
      return ok({
        too_large_for_link: true,
        editor: "tiermaker.ru",
        instructions: `The board is too large for a URL. Open ${editorBaseUrl}/create and import the TierListImport v1 JSON from export_json.`,
        json: payload,
        ...(board.templateSourceUrl ? { source: "tiermaker.com", sourceUrl: board.templateSourceUrl } : {}),
      })
    }),
  )

  tool(
    "export_json",
    "Export the board state as TierListImport v1 JSON inline text (with source attribution when created from a tiermaker.com template). Nothing is written to disk unless output_path is explicitly provided.",
    {
      board_id: boardId,
      output_path: z.string().optional().describe("Optional local file path to also save the TierListImport v1 JSON"),
    },
    safely(({ board_id, output_path }) => {
      const board = store.get(board_id)
      const payload = toImport(board)
      const savedPath = output_path ? writeOutputFile(output_path, JSON.stringify(payload, null, 2)) : undefined
      return ok({
        board: payload,
        ...(board.templateSourceUrl ? { source: "tiermaker.com", sourceUrl: board.templateSourceUrl } : {}),
        ...(savedPath ? { file: savedPath } : {}),
      })
    }),
  )

  return server
}
