#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { PlaywrightBrowserFallback } from "./browser-fallback.js"
import { ComSource } from "./com-source.js"
import {
  resolveBrowserExecutable,
  resolveBrowserFallback,
  resolveBrowserProfileDir,
  resolveBrowserWaitMs,
  resolveEditorBaseUrl,
  resolveProxyUrl,
  resolveShortLinks,
} from "./config.js"
import { createServer } from "./tools.js"

async function main() {
  const browserFallback = resolveBrowserFallback()
    ? new PlaywrightBrowserFallback({
        profileDir: resolveBrowserProfileDir(),
        executablePath: resolveBrowserExecutable(),
        waitMs: resolveBrowserWaitMs(),
      })
    : undefined

  const source = new ComSource({
    proxyUrl: resolveProxyUrl(),
    browserFallback,
  })

  const server = createServer({
    source,
    editorBaseUrl: resolveEditorBaseUrl(),
    shortLinks: resolveShortLinks(),
  })

  const shutdown = () => {
    void source.close().finally(() => process.exit(0))
  }
  process.once("SIGINT", shutdown)
  process.once("SIGTERM", shutdown)
  process.stdin.once("close", () => {
    void source.close()
  })

  await server.connect(new StdioServerTransport())
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
