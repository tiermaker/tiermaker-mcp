# tiermaker-mcp

Unofficial [MCP](https://modelcontextprotocol.io) server for **tiermaker.com**:
search its public template catalog, build tier-list boards locally, and render
them to PNG. Runs over stdio on your own machine — no hosted service, no
persistent storage, and no writes to tiermaker.com.

This project is independent and **not affiliated with** tiermaker.com or
tiermaker.ru.

## Features

- **Read the public catalog** — search templates, list categories, and fetch a
  template's items with their public image URLs.
- **Build boards locally** — create and edit tier lists in process memory
  (tiers, items, placements); nothing is written to disk unless you explicitly
  pass `output_path`.
- **Render to PNG** — return a tier-list image inline as MCP image content
  (1200 px wide, Latin + Cyrillic Inter fonts, placeholders on image failure,
  in-memory session image cache).
- **Export JSON** — export TierListImport v1 JSON inline with `tiermaker.com`
  source attribution.
- **Continue in an editor** — generate a [tiermaker.ru](https://tiermaker.ru)
  editor link (`#tm=` or `/s/<id>` short link); tiermaker.com is read-only and
  offers no way to pre-populate a board.

Templates larger than the 200-item board limit are reported clearly, never
silently truncated; both `get_template` and `create_tierlist` accept
`limit`/`offset` so you can browse and import a subset.

## Install & Run

Requires Node.js `>=22.13`.

```sh
git clone https://github.com/tiermaker/tiermaker-mcp.git
cd tiermaker-mcp
npm ci
npm run build
node dist/index.js
```

Stdio MCP client configuration (replace with your absolute checkout path):

```json
{
  "mcpServers": {
    "tiermaker": {
      "command": "node",
      "args": ["/absolute/path/tiermaker-mcp/dist/index.js"]
    }
  }
}
```

### Environment variables

- `TIERMAKER_EDITOR_BASE_URL` (default `https://tiermaker.ru`) — target editor
  origin used by `get_editor_link`.
- `TIERMAKER_SHORT_LINKS=0` — disable saving drafts to the editor site for
  `/s/<id>` short links (returns local `#tm=` links only).
- `TIERMAKER_BROWSER_FALLBACK=0` — disable opening a visible local Chrome
  window for manual Cloudflare verification when plain HTTP receives `403`
  (auto-disabled on headless Linux without `DISPLAY`/`WAYLAND_DISPLAY`).
- `TIERMAKER_BROWSER_PATH` — optional path to a local Chrome/Edge/Chromium
  executable (by default uses installed `chrome`, `msedge`, or `chromium`).
- `TIERMAKER_BROWSER_PROFILE_DIR` — optional persistent profile directory for
  the visible browser fallback (default `~/.cache/tiermaker-mcp/browser`).
- `TIERMAKER_BROWSER_WAIT_MS` — how long to wait for manual Cloudflare
  verification in the visible window before asking you to retry (default `45000`).
- `HTTPS_PROXY` / `HTTP_PROXY` — optional outbound proxy for `tiermaker.com`
  HTTP requests.

## Tools

| Tool | Purpose |
|---|---|
| `search_templates` | Search public templates by `query`, `category`, and `page` |
| `list_categories` | List public template categories on tiermaker.com |
| `get_template` | Fetch template metadata and paged item roster (`limit`/`offset`) |
| `create_tierlist` | Create a local board from scratch, `items[]`, or `template_slug` (`limit`/`offset`) |
| `set_tiers` / `update_tier` / `remove_tier` | Manage tiers (up to 20) |
| `add_items` / `update_item` / `remove_items` | Manage cards (up to 200, labels and/or `https://` image URLs) |
| `place_items` / `move_item` | Place and reorder items across tiers or return them to the pool |
| `get_tierlist` | Inspect the full current board state |
| `render_image` | Render the board to PNG inline as MCP image content |
| `get_editor_link` | Hand off the board to the tiermaker.ru editor (`#tm=` or `/s/<id>`) |
| `export_json` | Export TierListImport v1 JSON inline with source attribution |

## Design principles

- **No stealth or CAPTCHA solving.** Plain `undici` HTTP is tried first, with
  no TLS impersonation, no headless evasion, and no proxy rotation. If
  tiermaker.com presents a Cloudflare challenge (`403` / `cf-mitigated`), on
  desktop machines the server can open a **visible** window of your locally
  installed Chrome (`playwright-core`, no downloaded browsers) so **you** can
  complete the verification directly; subsequent requests reuse that same
  browser session. With `TIERMAKER_BROWSER_FALLBACK=0` (or in headless
  environments), it returns a clear `source_blocked` error immediately.
- **Public data only**, fetched politely (serialized per host with ~1 req/s
  spacing, honoring `Retry-After` on 429).
- **SSRF-guarded** fetching: source calls only ever contact
  `https://tiermaker.com`; user-supplied custom image URLs must be `https://`
  and resolve to public unicast IP addresses across every redirect hop.

Because this server relies on tiermaker.com's public pages and undocumented
endpoints, it may stop working if the site changes; errors report this plainly.
See [`docs/design.md`](docs/design.md) for architecture details and open legal
review notes.

## Checks

Run checks inside the dev container:

```sh
docker compose -f compose.dev.yml run --rm dev npm ci
docker compose -f compose.dev.yml run --rm dev npm run lint
docker compose -f compose.dev.yml run --rm dev npm test
docker compose -f compose.dev.yml run --rm dev npm run build
docker compose -f compose.dev.yml run --rm dev npm pack --dry-run
```

Opt-in live integration test against tiermaker.com (skipped by default):

```sh
docker compose -f compose.dev.yml run --rm -e MCP_LIVE=1 dev npm test
```

## Related

- [`tiermaker-ru-mcp`](https://github.com/tiermaker/tiermaker-ru-mcp) — the
  sibling MCP for tiermaker.ru, with a hosted remote endpoint.

## License

MIT — see [LICENSE](LICENSE).
