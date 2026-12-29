import { describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
  addresses: [] as Array<Array<{ address: string; family: number }>>,
  responses: [] as Response[],
}))

vi.mock("node:dns", () => ({
  lookup: (_host: string, _options: unknown, cb: (error: null, addresses: unknown) => void) =>
    cb(null, state.addresses.shift() ?? []),
}))

vi.mock("undici", async (original) => ({
  ...(await original<typeof import("undici")>()),
  fetch: async () => {
    const response = state.responses.shift()
    if (!response) throw new Error("No upstream response")
    return response
  },
}))

import { isPublicAddress, publicFetch, publicLookup } from "../src/public-fetch.js"

describe("SSRF protections", () => {
  it("classifies public vs private/metadata IPs accurately", () => {
    expect(isPublicAddress("8.8.8.8")).toBe(true)
    expect(isPublicAddress("127.0.0.1")).toBe(false)
    expect(isPublicAddress("10.0.0.1")).toBe(false)
    expect(isPublicAddress("169.254.169.254")).toBe(false)
    expect(isPublicAddress("::1")).toBe(false)
    expect(isPublicAddress("::ffff:10.0.0.1")).toBe(false)
  })

  it("rejects http:// URLs and redirects to internal or metadata endpoints", async () => {
    await expect(publicFetch("http://images.example/photo.png")).rejects.toThrow(/Unsupported/)
    for (const target of ["https://127.0.0.1/", "https://169.254.169.254/latest/", "https://[::ffff:10.0.0.1]/"]) {
      state.responses.push(new Response(null, { status: 302, headers: { location: target } }))
      await expect(publicFetch("https://images.example/photo.png")).rejects.toThrow(/Non-public/)
    }
  })

  it("validates every socket lookup including DNS rebinding and mixed answers", async () => {
    state.addresses.push([{ address: "8.8.8.8", family: 4 }], [{ address: "127.0.0.1", family: 4 }])
    const lookup = () =>
      new Promise<unknown>((resolve, reject) =>
        publicLookup("images.example", { family: 0, hints: 0 }, (error, address) => (error ? reject(error) : resolve(address))),
      )
    expect(await lookup()).toBe("8.8.8.8")
    await expect(lookup()).rejects.toThrow(/Non-public/)

    state.addresses.push([
      { address: "8.8.8.8", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ])
    await expect(lookup()).rejects.toThrow(/Non-public/)
  })

  it("rejects oversized chunked responses over 5 MB", async () => {
    state.responses.push(new Response(new Uint8Array(5 * 1024 * 1024 + 1)))
    await expect(publicFetch("https://images.example/photo.png")).rejects.toThrow(/too large/)
  })
})
