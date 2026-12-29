import { describe, expect, it } from "vitest"
import { buildEditorLink, decodePayload, encodePayload, saveDraft } from "../src/codec.js"
import type { TierListImport } from "../src/schema.js"

const SAMPLE: TierListImport = {
  version: 1,
  title: "Best Games",
  templateSlug: "best-games",
  tiers: [
    { id: "S", label: "S", color: "#dc2626" },
    { id: "A", label: "A", color: "#f97316" },
  ],
  items: [
    { id: "i1", label: "Hades", imageUrl: "https://tiermaker.com/images/template_images/hades.png" },
    { id: "i2", label: "Celeste" },
  ],
  placements: { S: ["i1"], A: ["i2"] },
}

describe("codec", () => {
  it("round-trips TierListImport v1 JSON through deflate + base64url", () => {
    const encoded = encodePayload(SAMPLE)
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(decodePayload(encoded)).toEqual(SAMPLE)
    expect(buildEditorLink("https://tiermaker.ru/", encoded)).toBe(`https://tiermaker.ru/create#tm=${encoded}`)
  })

  it("rejects tampered or invalid payloads", () => {
    expect(() => decodePayload("not+valid+base64!")).toThrow(/base64url/)
    expect(() => decodePayload("AAAA")).toThrow(/could not be decoded/)
  })

  it("handles saveDraft success, rate limits, and network errors without throwing", async () => {
    const ok = await saveDraft(
      "https://tiermaker.ru",
      "abc",
      (async () => new Response(JSON.stringify({ id: "12345abcde" }), { status: 200 })) as typeof fetch,
    )
    expect(ok).toEqual({ ok: true, draft: { url: "https://tiermaker.ru/s/12345abcde", expiresAt: undefined } })

    const limited = await saveDraft(
      "https://tiermaker.ru",
      "abc",
      (async () => new Response("", { status: 429 })) as typeof fetch,
    )
    expect(limited.ok).toBe(false)

    const offline = await saveDraft(
      "https://tiermaker.ru",
      "abc",
      (async () => { throw new Error("ECONNREFUSED") }) as typeof fetch,
    )
    expect(offline.ok).toBe(false)
  })
})
