# tiermaker-mcp

Unofficial [MCP](https://modelcontextprotocol.io) server for **tiermaker.com**:
search its public template catalog, build tier-list boards locally, and render
them to PNG. Runs over stdio on your own machine — no hosted service, no
persistent storage, and no writes to tiermaker.com.

This project is independent and **not affiliated with** tiermaker.com or
tiermaker.ru.

> **Status: design stage.** This repository currently holds the design only
> ([`docs/design.md`](docs/design.md)); the implementation is in progress and
> lands here when ready. Watch the repo for the first release.

## What it will do

- **Read the public catalog** — search templates, list categories, and fetch a
  template's items with their public image URLs.
- **Build boards locally** — create and edit tier lists in process memory
  (tiers, items, placements); nothing is stored on disk or uploaded.
- **Render to PNG** — return a tier-list image inline as MCP image content.
- **Export JSON** — hand the board state to other tools.
- **Continue in an editor** — link out to the [tiermaker.ru](https://tiermaker.ru)
  editor to keep working by hand.

Templates larger than a board's item limit are reported, not silently
truncated; `get_template` takes `limit`/`offset` so you can import a subset.

## Design principles

- **No stealth.** A plain HTTP client is used, with no browser or TLS
  impersonation, no CAPTCHA solving and no proxy rotation. If the source blocks
  an automated request, the tool returns a clear `source_blocked` error rather
  than trying to evade the block.
- **Public data only**, fetched politely (serialized per host, honoring
  `Retry-After`).
- **SSRF-guarded** image fetching: only the allowlisted source host, and
  user-supplied image URLs are validated and resolved to public addresses
  before download.

Because it relies on tiermaker.com's public pages and undocumented endpoints,
the server may stop working if the site changes; errors say so plainly.

## Related

- [`tiermaker-ru-mcp`](https://github.com/tiermaker/tiermaker-ru-mcp) — the
  sibling MCP for tiermaker.ru, with a hosted remote endpoint.

## License

MIT — see [LICENSE](LICENSE).
