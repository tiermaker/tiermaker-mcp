import { BoardStore, type Board } from "./board.js"
import { MAX_UNCOMPRESSED_BYTES, fail } from "./schema.js"

/**
 * In-memory board store for the stdio process lifetime.
 * Enforces the 512 KiB serialized board cap and transactional rollback on mutation errors.
 */
export class MemoryBoardStore extends BoardStore {
  private pending?: Map<string, Board>

  override get(id: string): Board {
    if (this.pending) {
      const staged = this.pending.get(id)
      if (staged) return staged
      const existing = super.get(id)
      const clone = structuredClone(existing)
      this.pending.set(id, clone)
      return clone
    }
    return super.get(id)
  }

  override save(board: Board): void {
    const bytes = Buffer.byteLength(JSON.stringify(board), "utf8")
    if (bytes > MAX_UNCOMPRESSED_BYTES) {
      fail("Board size limit exceeded (512 KiB); shorten labels or image URLs.")
    }
    super.save(board)
  }

  override transaction<T>(fn: () => T): T {
    if (this.pending) throw new Error("Nested transaction")
    this.pending = new Map()
    try {
      const result = fn()
      if (result instanceof Promise) throw new Error("Mutation must be synchronous")
      for (const board of this.pending.values()) {
        const bytes = Buffer.byteLength(JSON.stringify(board), "utf8")
        if (bytes > MAX_UNCOMPRESSED_BYTES) {
          fail("Board size limit exceeded (512 KiB); shorten labels or image URLs.")
        }
      }
      for (const board of this.pending.values()) super.save(board)
      return result
    } finally {
      this.pending = undefined
    }
  }
}
