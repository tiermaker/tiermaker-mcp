import { lookup } from "node:dns"
import { Agent, fetch as undiciFetch } from "undici"
import ipaddr from "ipaddr.js"
import { WorkQueue } from "./limits.js"

export type Fetch = typeof fetch

export function isPublicAddress(address: string): boolean {
  try {
    const parsed = ipaddr.process(address)
    return parsed.range() === "unicast"
  } catch {
    return false
  }
}

/** Guarded DNS lookup passed directly to every socket opened by undici. */
export const publicLookup: import("node:net").LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
    if (error) {
      callback(error, "", 4)
      return
    }
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
      callback(new Error("Non-public image host blocked"), "", 4)
      return
    }
    if (options.all) callback(null, addresses)
    else callback(null, addresses[0]!.address, addresses[0]!.family)
  })
}

const dispatcher = new Agent({ connections: 4, pipelining: 1, connect: { lookup: publicLookup } })
const downloads = new WorkQueue(4, 32)
const MAX_BODY_BYTES = 5 * 1024 * 1024

/**
 * SSRF-guarded fetch for user-supplied custom image URLs.
 * Requires `https:`, rejects credentials/non-443 ports, resolves every socket to public unicast IPs,
 * and checks every redirect hop. No proxy environment is inherited.
 */
export const publicFetch: Fetch = async (input, init) => downloads.run(async () => {
  const signal = init?.signal ?? AbortSignal.timeout(8_000)
  let url = new URL(String(input))
  for (let hop = 0; hop <= 5; hop++) {
    const host = url.hostname.replace(/^\[|\]$/g, "")
    if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) {
      throw new Error("Unsupported image URL")
    }
    if (ipaddr.isValid(host) && !isPublicAddress(host)) {
      throw new Error("Non-public image host blocked")
    }
    const response = await undiciFetch(
      url,
      { ...init, signal, redirect: "manual", dispatcher } as Parameters<typeof undiciFetch>[1],
    )
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      if (init?.method === "HEAD" || [204, 205, 304].includes(response.status)) {
        return new Response(null, { status: response.status, headers: Object.fromEntries(response.headers) })
      }
      const chunks: Uint8Array[] = []
      let size = 0
      if (Number(response.headers.get("content-length")) > MAX_BODY_BYTES) {
        await response.body?.cancel()
        throw new Error("Remote response too large")
      }
      if (response.body) {
        for await (const chunk of response.body) {
          size += chunk.byteLength
          if (size > MAX_BODY_BYTES) throw new Error("Remote response too large")
          chunks.push(chunk)
        }
      }
      const headers = new Headers(Object.fromEntries(response.headers))
      headers.delete("content-encoding")
      headers.delete("content-length")
      return new Response(Buffer.concat(chunks), { status: response.status, headers })
    }
    await response.body?.cancel()
    const location = response.headers.get("location")
    if (!location || hop === 5) throw new Error("Invalid image redirect")
    url = new URL(location, url)
  }
  throw new Error("Too many image redirects")
})
