import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

type Pkg = { version: string; homepage: string; bugs: { url: string } }

function readPackage(): Pkg {
  for (const path of ["../package.json", "../../package.json"]) {
    try {
      return JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as Pkg
    } catch {
      // try the next location
    }
  }
  throw new Error("package.json not found next to the build")
}

const pkg = readPackage()

export const VERSION: string = pkg.version
export const USER_AGENT = `tiermaker-mcp/${VERSION} (+${pkg.homepage}; ${pkg.bugs.url})`
export const SOURCE_HOST = "tiermaker.com"
export const SOURCE_ORIGIN = `https://${SOURCE_HOST}`
export const DEFAULT_EDITOR_BASE_URL = "https://tiermaker.ru"
export const DEFAULT_BROWSER_WAIT_MS = 45_000

function isFalsyFlag(raw: string | undefined): boolean {
  const v = raw?.trim().toLowerCase()
  return v === "0" || v === "false" || v === "off" || v === "no"
}

function isTruthyFlag(raw: string | undefined): boolean {
  const v = raw?.trim().toLowerCase()
  return v === "1" || v === "true" || v === "on" || v === "yes"
}

export function resolveEditorBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.TIERMAKER_EDITOR_BASE_URL?.trim() || env.TIERMAKER_BASE_URL?.trim() || DEFAULT_EDITOR_BASE_URL
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`TIERMAKER_EDITOR_BASE_URL "${raw}" is not a valid URL.`)
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("TIERMAKER_EDITOR_BASE_URL must use http or https.")
  }
  return url.origin
}

/** Short links store the board on tiermaker.ru; `TIERMAKER_SHORT_LINKS=0` keeps links local (`#tm=` only). */
export function resolveShortLinks(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isFalsyFlag(env.TIERMAKER_SHORT_LINKS)
}

/**
 * Whether to open a visible local browser window for manual Cloudflare verification if plain HTTP receives 403/challenge.
 * Enabled by default on desktop environments; disabled if `TIERMAKER_BROWSER_FALLBACK=0` or on headless Linux (no DISPLAY/WAYLAND_DISPLAY).
 */
export function resolveBrowserFallback(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (isFalsyFlag(env.TIERMAKER_BROWSER_FALLBACK)) return false
  if (isTruthyFlag(env.TIERMAKER_BROWSER_FALLBACK)) return true
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return false
  return true
}

export function resolveBrowserExecutable(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.TIERMAKER_BROWSER_PATH?.trim()
  return raw || undefined
}

export function resolveBrowserProfileDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const explicit = env.TIERMAKER_BROWSER_PROFILE_DIR?.trim()
  if (explicit) return explicit
  if (platform === "win32" && env.LOCALAPPDATA) {
    return join(env.LOCALAPPDATA, "tiermaker-mcp", "browser")
  }
  const cacheHome = env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache")
  return join(cacheHome, "tiermaker-mcp", "browser")
}

export function resolveBrowserWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TIERMAKER_BROWSER_WAIT_MS?.trim()
  if (!raw) return DEFAULT_BROWSER_WAIT_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 1_000) return DEFAULT_BROWSER_WAIT_MS
  return Math.min(parsed, 300_000)
}

/** Detect an explicit outbound HTTP(S) proxy configured in the user's environment. */
export function resolveProxyUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.HTTPS_PROXY?.trim() || env.https_proxy?.trim() || env.HTTP_PROXY?.trim() || env.http_proxy?.trim()
  return raw || undefined
}
