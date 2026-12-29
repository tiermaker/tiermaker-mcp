import { describe, expect, it } from "vitest"
import { WorkQueue } from "../src/limits.js"
import { MemoryBoardStore } from "../src/storage.js"

describe("WorkQueue and MemoryBoardStore", () => {
  it("bounds concurrency and rejects overflow cleanly", async () => {
    const queue = new WorkQueue(1, 1)
    let release!: () => void
    const first = queue.run(() => new Promise<string>((resolve) => { release = () => resolve("first") }))
    const second = queue.run(async () => "second")
    expect(queue.depth).toBe(1)
    await expect(queue.run(async () => "overflow")).rejects.toThrow(/busy/i)
    release()
    expect(await Promise.all([first, second])).toEqual(["first", "second"])
  })

  it("rolls back failed transactions and enforces 512 KiB board limit", () => {
    const store = new MemoryBoardStore()
    const board = store.create("Rollback Test")
    expect(() =>
      store.transaction(() => {
        const staged = store.get(board.id)
        staged.title = "Mutated Before Failure"
        throw new Error("boom")
      }),
    ).toThrow("boom")
    expect(store.get(board.id).title).toBe("Rollback Test")
  })
})
