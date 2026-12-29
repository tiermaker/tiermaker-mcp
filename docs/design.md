# tiermaker-mcp — design

Unofficial MCP server for **tiermaker.com**: search its public template
catalog, build tier lists locally, and render them to PNG. Runs over stdio on
the user's machine; no hosted service, no persistent storage, no writes to
tiermaker.com.

This project is independent and not affiliated with tiermaker.com or
tiermaker.ru.

## Naming

- This repository: `github.com/tiermaker/tiermaker-mcp`, npm package
  `tiermaker-mcp` — the MCP for the original tiermaker.com.
- The sibling project (MCP for tiermaker.ru) lives at
  `github.com/tiermaker/tiermaker-ru-mcp`, package `tiermaker-ru-mcp`. Its
  `mcp.tiermaker.ru` endpoint and in-server name are unchanged.
- Publication step: this repo is created **new** under the `tiermaker`
  account — it is not a transfer of the ru repo. The ru repo was renamed in
  place instead.

## Goals / non-goals

**Goals**

- Read the public tiermaker.com catalog: search, categories, template metadata,
  full item rosters with public image URLs.
- Create and edit tier-list boards in local process memory (reuse the proven
  board/codec/render core of tiermaker-ru-mcp).
- Render boards to PNG, returned inline as MCP image content.
- Hand the finished board to the **tiermaker.ru** editor for manual
  continuation (import link / short link); tiermaker.com is used strictly as a
  read-only source — it offers no way to pre-populate a board.
- Export board state as JSON for interoperability.

**Non-goals**

- No hosted HTTP deployment in v1 (stdio only; HTTP may come later).
- No database, no object storage, no image proxying/persistence.
- No writes to tiermaker.com (no accounts, no publishing, no scraping of
  non-public data).
- No Cloudflare evasion of any kind: plain `undici` HTTP client by default, no
  TLS fingerprinting, no CAPTCHA solving, no proxy rotation, no stealth
  tooling. When tiermaker.com presents a Cloudflare challenge on a desktop
  machine, an optional visible-browser human-in-the-loop fallback opens the
  user's own installed Chrome window so the human can complete verification
  directly (`TIERMAKER_BROWSER_FALLBACK=0` disables it).

## Architecture

Single Node.js ≥22.13 / TypeScript package, forked in structure from
tiermaker-ru-mcp. Entry `dist/index.js` starts an MCP stdio server.

### Source client (`src/com-source.ts`)

- Transport: plain `undici` (honoring explicit `HTTPS_PROXY`/`HTTP_PROXY` if
  set) for HTML pages, the template API and images. If tiermaker.com returns
  HTTP 403 / Cloudflare challenge on a desktop environment and
  `TIERMAKER_BROWSER_FALLBACK` is enabled, `src/browser-fallback.ts` opens a
  visible (`headless: false`) window of the user's installed Chrome/Edge/Chromium
  via `playwright-core` (no downloaded browser binaries) so the human can pass
  the check directly, then runs subsequent tiermaker.com calls inside that same
  browser session so TLS/UA/cookies remain consistent.
- `get_template`, `create_tierlist`, and `search_templates` accept both raw
  slugs and full `https://tiermaker.com/create/<slug>` /
  `https://tiermaker.com/categories/<slug>` URLs.
- Verified route (subject to live re-check): `GET /create/<slug>` → 200 +
  `PHPSESSID` cookie → `GET /api/?type=templates-v2&id=<slug>&lastEdited=<date>`
  with that cookie → 200 JSON roster
  `["/media/template_images/<base>", "img1.png", ...]`.
- Cookie jar kept in process memory; refreshed per process.
- `listCategories()` — parse `/categories` listing (slug, title).
- `searchTemplates({query, category, page})` — parse `/search/?q=` and
  `/categories/<slug>` server-rendered results → `{slug, title, itemCount,
  thumbUrl}`.
- `getTemplate(slug)` — fetch create page (title, description, category,
  cover, `lastEdited`), then roster API → items `{name, imageUrl}` where
  `imageUrl = https://tiermaker.com/images + base + "/" + filename`.
- Item names are humanized from image filenames (same `_humanize` rules as the
  ru project: strip extension/index, split separators).
- `get_template` returns URLs only; bytes are fetched lazily by
  `render_image`, `create_tierlist` validation and `fetchImageBytes`. Fetched
  image bytes are cached in process memory for the stdio session lifetime so
  repeated renders and previews do not re-download the catalog.
- Politeness: serialized per-host queue with ~1 req/s gap to tiermaker.com,
  honor `Retry-After` on 429, small retry budget with backoff on 5xx.
- Failures surface as tool errors: `source_blocked` (HTTP 403 / challenge
  HTML — reported as-is, **never** worked around), `template_not_found` (404),
  `source_unavailable` (network/5xx after retries). Error text tells the user
  what happened and that the source may be temporarily unreachable.

### Boards (`src/board.ts`, `src/storage.ts`, `src/codec.ts`)

- In-memory `BoardStore` (base class from the ru project): boards live for the
  stdio process lifetime. No SQLite, no artifacts table, no expiry sweeps.
- Board: id, title, ordered tiers `{label, color?, items[]}`, unplaced item
  pool. Limits from the ru project: ≤20 tiers, ≤200 items per board, labels ≤
  80 chars, ≤512 KB serialized.
- `codec.ts` reused for `export_json` (TierListImport v1 JSON); the tiermaker.ru
  import-link codec (`#tm=` / `/s/<id>` short links) is kept as the
  `get_editor_link` mechanism below.

### Rendering (`src/render.ts`, `src/limits.ts`, `src/schema.ts`)

- Reused nearly verbatim: satori → SVG → resvg → PNG via sharp, Inter
  latin+cyrillic fonts, 1200px wide layout, cells with captions.
- `render_image` downloads each item's `imageUrl` with undici (per-image 8 s
  timeout, ≤5 MB, ≤4 concurrent downloads, render queue cap) and returns PNG
  as MCP `image` content. Boards are capped at 200 items, which bounds
  download volume; the process-lifetime image cache deduplicates repeats.
- `src/schema.ts` (zod shapes + `fail()` helper) and `src/limits.ts`
  (`WorkQueue`) reused.

### Tools (`src/tools.ts`, MCP server name `tiermaker-mcp`)

| Tool | Purpose |
|---|---|
| `search_templates` | `query?`, `category?`, `page?` → list of `{slug, title, itemCount, thumbUrl, sourceUrl}` |
| `list_categories` | → `[{slug, title}]` |
| `get_template` | `slug`, `limit?`, `offset?` → `{slug, title, description, category, itemCount, coverUrl, sourceUrl, items:[{name, imageUrl}]}` — rosters are paged so large catalogs (>200 items) can be browsed without truncation |
| `create_tierlist` | `title`, optional `templateSlug` + optional `limit`/`offset` (pre-fills the pool from the requested roster subset — large templates are created from a subset instead of failing), or `items[]` + optional `tiers[]` → board id |
| `set_tiers` / `update_tier` / `remove_tier` | tier list management |
| `add_items` / `update_item` / `remove_items` | item management (labels + optional image URLs) |
| `place_items` / `move_item` | assign items to tiers, reorder |
| `get_tierlist` | full board state JSON |
| `render_image` | PNG image content for the board |
| `get_editor_link` | board → a **tiermaker.ru** editor link (ru import codec, `#tm=` URL or `/s/<id>` short link via the ru API) so the user can continue editing there; tiermaker.com remains a read-only source — it cannot accept a pre-populated board |
| `export_json` | TierListImport v1 JSON inline text |

`get_template` and `export_json` include `sourceUrl`/`source` attribution.

### Package layout

```
package.json        name "tiermaker-mcp", bin dist/index.js, engines >=22.13
src/index.ts        stdio entry
src/com-source.ts   undici client + parsers + cookie jar + image cache + politeness
src/board.ts        board model (from ru repo)
src/codec.ts        export JSON + ru import links (from ru repo)
src/render.ts       satori/resvg/sharp render (from ru repo)
src/limits.ts       WorkQueue (from ru repo)
src/schema.ts       zod + fail() (from ru repo)
src/storage.ts      in-memory BoardStore wiring
src/tools.ts        tool registrations
test/               vitest unit tests with fixture HTML/JSON
docs/design.md      this file
README.md           install + client config + disclaimer
LICENSE             MIT
```

Dependencies: `@modelcontextprotocol/sdk`, `undici`, `zod`, `satori`,
`@resvg/resvg-js`, `sharp`, `image-size`, `@fontsource/inter`.
Dev: `typescript`, `vitest`, `eslint`.

## Security / legal notes

- Public catalog pages only. **Open item:** robots.txt and the tiermaker.com
  Terms of Service must be reviewed before public release; the current design
  assumes polite read-only GET access but does not assert that automated
  access is permitted. If either disallows it, the project does not ship.
- Plain HTTP client only — the server identifies itself honestly and does not
  attempt to look like a browser or bypass any protection; a 403 or challenge
  page is surfaced as `source_blocked`, not worked around.
- SSRF: the client only ever contacts `tiermaker.com` (allowlisted host +
  scheme https); user-supplied image URLs for custom items are validated
  https + public-IP resolved before download (reuse `image-net.ts` guard
  from the ru repo).
- No secrets in the repo; no postinstall binary downloads.

## Testing

vitest, no network in unit tests:

- parsers: fixture HTML of `/search`, `/categories`, `/create/<slug>` +
  fixture API JSON → expected structures; malformed/empty/challenge HTML →
  correct error kinds.
- cookie jar / lastEdited extraction logic; roster paging (`limit`/`offset`).
- image cache: second fetch hits memory, eviction at process end.
- board ops: create/set_tiers/place/move/remove incl. limit violations.
- codec: export JSON shape round-trip; ru editor-link generation.
- render: small synthetic board → PNG bytes, image fetch failure → placeholder.
- com-source integration test is opt-in (`MCP_LIVE=1`) and skipped by default.

Verification: `npm run lint`, `npm test`, `npm run build`.

## Rollout

1. The ru repo already lives at `tiermaker/tiermaker-ru-mcp` (renamed in
   place; remote updated to `git@github-oss:tiermaker/tiermaker-ru-mcp.git`).
2. Build this repo per the plan; initial commit = skeleton + vendored core
   modules + tests.
3. Create `github.com/tiermaker/tiermaker-mcp` as a **new** public repo under
   the `tiermaker` account (not a transfer) and push; npm publish is optional
   (`npx github:tiermaker/tiermaker-mcp` works without it).
