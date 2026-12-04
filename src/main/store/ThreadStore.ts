import fs from 'fs'
import os from 'os'
import path from 'path'

export interface StoredThreadRecord {
  id: string
  title: string
  workspaceDir: string
  messages: unknown[]
  messageCount?: number
  messagesLoaded?: boolean
  sideChatMessages?: unknown[]
  sideChatUpdatedAt?: number
  sideChatExpired?: boolean
  isSideChatOpen?: boolean
  status: 'idle' | 'running' | 'waiting_approval' | 'completed'
  pinned: boolean
  updatedAt: number
  toolCount: number
}

export interface ThreadsUpsertPayload {
  threads?: StoredThreadRecord[]
  deletedIds?: string[]
  orderedIds?: string[]
}

const MAX_STORED_THREADS = 80
const ASYNC_WRITE_DEBOUNCE_MS = 350

/**
 * Persistent disk-backed storage for Codex conversation threads.
 * Stored in `~/.patrick-ai-agent/threads.json` with an in-memory cache,
 * incremental single-thread upsert, lazy history hydration, and non-blocking
 * atomic async disk writes (`writeFile` + `rename`) plus quit-time `flushSync()`.
 */
export class ThreadStore {
  private storageDir: string
  private filePath: string
  private cache: StoredThreadRecord[] | null = null
  private dirty = false
  private flushTimer: NodeJS.Timeout | null = null
  private writeChain: Promise<void> = Promise.resolve()

  constructor(baseDir?: string) {
    this.storageDir = baseDir || path.join(os.homedir(), '.patrick-ai-agent')
    this.filePath = path.join(this.storageDir, 'threads.json')
    this.ensureDir()
  }

  private ensureDir(): void {
    try {
      if (!fs.existsSync(this.storageDir)) {
        fs.mkdirSync(this.storageDir, { recursive: true })
      }
    } catch {
      // ignore
    }
  }

  private normalizeStoredRecord(raw: StoredThreadRecord): StoredThreadRecord {
    const msgs = Array.isArray(raw.messages) ? raw.messages : []
    const sideMsgs = Array.isArray(raw.sideChatMessages) ? raw.sideChatMessages : []
    const { messagesLoaded: _ml, ...rest } = raw
    return {
      ...rest,
      messages: msgs,
      messageCount: msgs.length,
      sideChatMessages: sideMsgs
    }
  }

  private ensureLoaded(): StoredThreadRecord[] {
    if (this.cache !== null) {
      return this.cache
    }
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8')
        if (raw.trim()) {
          const parsed = JSON.parse(raw)
          if (Array.isArray(parsed)) {
            this.cache = parsed
              .filter(
                (item): item is StoredThreadRecord =>
                  Boolean(item && typeof item === 'object' && typeof item.id === 'string')
              )
              .slice(0, MAX_STORED_THREADS)
              .map((item) => this.normalizeStoredRecord(item))
            return this.cache
          }
        }
      }
    } catch (err) {
      console.error('Failed to load threads from disk:', err)
    }
    this.cache = []
    return this.cache
  }

  loadThreads(): StoredThreadRecord[] {
    return this.ensureLoaded().map((t) => ({
      ...t,
      messageCount: Array.isArray(t.messages) ? t.messages.length : 0,
      messagesLoaded: true
    }))
  }

  /**
   * Returns full messages only for the first `hydrateFirstCount` thread(s),
   * while returning lightweight metadata (`messages: []`, `messagesLoaded: false`)
   * for inactive historical threads to keep Renderer heap & IPC payloads small.
   */
  loadThreadSummaries(hydrateFirstCount = 1): StoredThreadRecord[] {
    const all = this.ensureLoaded()
    return all.map((t, idx) => {
      const msgCount = Array.isArray(t.messages) ? t.messages.length : 0
      if (idx < hydrateFirstCount) {
        return {
          ...t,
          messageCount: msgCount,
          messagesLoaded: true
        }
      }
      return {
        ...t,
        messages: [],
        sideChatMessages: [],
        messageCount: msgCount,
        messagesLoaded: false
      }
    })
  }

  getThread(threadId: string): StoredThreadRecord | null {
    if (!threadId) return null
    const found = this.ensureLoaded().find((t) => t.id === threadId)
    if (!found) return null
    return {
      ...found,
      messageCount: Array.isArray(found.messages) ? found.messages.length : 0,
      messagesLoaded: true
    }
  }

  private mergeRecord(
    existing: StoredThreadRecord | undefined,
    incoming: StoredThreadRecord
  ): StoredThreadRecord {
    if (incoming.messagesLoaded === false && existing) {
      const { messages: _m, sideChatMessages: _sc, messagesLoaded: _ml, ...meta } = incoming
      const preservedMsgs = Array.isArray(existing.messages) ? existing.messages : []
      return {
        ...existing,
        ...meta,
        messages: preservedMsgs,
        messageCount: preservedMsgs.length,
        sideChatMessages: incoming.sideChatExpired
          ? []
          : Array.isArray(existing.sideChatMessages)
            ? existing.sideChatMessages
            : []
      }
    }
    return this.normalizeStoredRecord(incoming)
  }

  upsertThreads(payload: ThreadsUpsertPayload): boolean {
    if (!payload || typeof payload !== 'object') return false
    const current = this.ensureLoaded()
    const byId = new Map<string, StoredThreadRecord>()
    for (const item of current) {
      byId.set(item.id, item)
    }

    if (Array.isArray(payload.deletedIds)) {
      for (const delId of payload.deletedIds) {
        if (typeof delId === 'string') {
          byId.delete(delId)
        }
      }
    }

    if (Array.isArray(payload.threads)) {
      for (const raw of payload.threads) {
        if (!raw || typeof raw.id !== 'string' || !raw.id) continue
        const merged = this.mergeRecord(byId.get(raw.id), raw)
        byId.set(raw.id, merged)
      }
    }

    let nextList: StoredThreadRecord[]
    if (Array.isArray(payload.orderedIds) && payload.orderedIds.length > 0) {
      const seen = new Set<string>()
      nextList = []
      for (const id of payload.orderedIds) {
        const rec = byId.get(id)
        if (rec && !seen.has(id)) {
          seen.add(id)
          nextList.push(rec)
        }
      }
      for (const [id, rec] of byId.entries()) {
        if (!seen.has(id)) {
          nextList.push(rec)
        }
      }
    } else {
      nextList = Array.from(byId.values())
      nextList.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    }

    this.cache = nextList.slice(0, MAX_STORED_THREADS)
    this.scheduleAsyncFlush()
    return true
  }

  deleteThread(threadId: string): boolean {
    if (!threadId) return false
    const current = this.ensureLoaded()
    const filtered = current.filter((t) => t.id !== threadId)
    if (filtered.length === current.length) return true
    this.cache = filtered
    this.scheduleAsyncFlush()
    return true
  }

  saveThreads(threads: StoredThreadRecord[]): boolean {
    if (!Array.isArray(threads)) return false
    const current = this.ensureLoaded()
    const existingById = new Map<string, StoredThreadRecord>()
    for (const item of current) {
      existingById.set(item.id, item)
    }

    this.cache = threads
      .filter(
        (item): item is StoredThreadRecord =>
          Boolean(item && typeof item === 'object' && typeof item.id === 'string')
      )
      .slice(0, MAX_STORED_THREADS)
      .map((item) => this.mergeRecord(existingById.get(item.id), item))

    this.scheduleAsyncFlush()
    return true
  }

  private scheduleAsyncFlush(): void {
    this.dirty = true
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.flushAsync()
    }, ASYNC_WRITE_DEBOUNCE_MS)
  }

  async flushAsync(): Promise<void> {
    if (!this.dirty || !this.cache) return
    this.dirty = false
    const snapshot = this.cache.slice(0, MAX_STORED_THREADS)
    this.writeChain = this.writeChain.then(async () => {
      this.ensureDir()
      const tmpPath = `${this.filePath}.tmp.${process.pid}`
      try {
        const json = JSON.stringify(snapshot)
        await fs.promises.writeFile(tmpPath, json, 'utf-8')
        await fs.promises.rename(tmpPath, this.filePath)
      } catch (err) {
        console.error('Failed to save threads asynchronously:', err)
        try {
          if (fs.existsSync(tmpPath)) await fs.promises.unlink(tmpPath)
        } catch {
          // ignore
        }
      }
    })
    return this.writeChain
  }

  flushSync(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (!this.dirty || !this.cache) return
    this.dirty = false
    this.ensureDir()
    const tmpPath = `${this.filePath}.tmp.${process.pid}.sync`
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(this.cache.slice(0, MAX_STORED_THREADS)), 'utf-8')
      fs.renameSync(tmpPath, this.filePath)
    } catch (err) {
      console.error('Failed to flush threads synchronously on quit:', err)
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
      } catch {
        // ignore
      }
    }
  }
}
