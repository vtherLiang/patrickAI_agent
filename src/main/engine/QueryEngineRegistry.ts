import {
  ChatMessage,
  GetSessionStateResult,
  SendMessagePayload,
  SessionThreadRuntimeSnapshot,
  SetSessionMessagesPayload,
  StreamUpdatePayload,
  TokenUsageStats
} from '@shared/types'
import { ConfigStore } from '../store/ConfigStore'
import { OpenAICompatibleClient } from '../llm/OpenAIClient'
import { ToolRegistry } from '../tools/ToolRegistry'
import { CompactPipeline } from '../context/CompactPipeline'
import { SkillManager } from '../skills/SkillManager'
import { McpManager } from '../mcp/McpManager'
import { HierarchicalMemoryEngine } from '../memory/HierarchicalMemoryEngine'
import { QueryEngine } from './QueryEngine'

/**
 * Multi-Session Parallel Engine Registry:
 * Maintains an isolated `QueryEngine` + `CompactPipeline` instance per conversation `threadId`,
 * enabling multiple threads across different project folders to stream, run tools, and await
 * approvals concurrently in the background without interrupting each other when switching threads.
 */
export class QueryEngineRegistry {
  private engines = new Map<string, QueryEngine>()
  private activeThreadId = 'thread_initial'

  constructor(
    private configStore: ConfigStore,
    private llmClient: OpenAICompatibleClient,
    private toolRegistry: ToolRegistry,
    private emitUpdate: (payload: StreamUpdatePayload) => void,
    private onSwarmDelegation?: (goal: string) => Promise<string>,
    private skillManager?: SkillManager,
    private mcpManager?: McpManager,
    private memoryEngine?: HierarchicalMemoryEngine
  ) {}

  private normalizeThreadId(threadId?: string): string {
    const clean = typeof threadId === 'string' ? threadId.trim() : ''
    return clean || this.activeThreadId || 'thread_initial'
  }

  getOrCreate(threadId?: string, workspaceDir?: string): QueryEngine {
    const id = this.normalizeThreadId(threadId)
    let engine = this.engines.get(id)
    if (!engine) {
      const pipeline = new CompactPipeline(this.llmClient)
      engine = new QueryEngine(
        this.configStore,
        this.llmClient,
        this.toolRegistry,
        pipeline,
        this.emitUpdate,
        this.onSwarmDelegation,
        this.skillManager,
        this.mcpManager,
        this.memoryEngine,
        id,
        workspaceDir
      )
      this.engines.set(id, engine)
    } else if (workspaceDir && workspaceDir.trim()) {
      engine.setWorkspaceDir(workspaceDir)
    }
    this.pruneIdleEngines(id)
    return engine
  }

  hasActiveWork(): boolean {
    for (const eng of this.engines.values()) {
      if (eng.getIsBusy() || Boolean(eng.getPendingApproval())) {
        return true
      }
    }
    return false
  }

  pruneIdleEngines(keepId?: string, maxIdle = 4): void {
    if (this.engines.size <= maxIdle + 2) return
    const idleIds: string[] = []
    for (const [tid, eng] of this.engines.entries()) {
      if (tid === this.activeThreadId || tid === keepId) continue
      if (eng.getIsBusy() || Boolean(eng.getPendingApproval())) continue
      idleIds.push(tid)
    }
    while (idleIds.length > maxIdle) {
      const oldestId = idleIds.shift()
      if (oldestId) {
        this.engines.delete(oldestId)
      }
    }
  }

  getActiveThreadId(): string {
    return this.activeThreadId
  }

  getMessages(threadId?: string): ChatMessage[] {
    return this.getOrCreate(threadId).getMessages()
  }

  getTokenStats(threadId?: string): TokenUsageStats {
    return this.getOrCreate(threadId).getTokenStats()
  }

  getSessionState(threadId?: string): GetSessionStateResult {
    const id = this.normalizeThreadId(threadId)
    if (threadId && threadId.trim()) {
      this.activeThreadId = id
    }
    const engine = this.getOrCreate(id)
    const activeThreads: Record<string, SessionThreadRuntimeSnapshot> = {}
    for (const [tid, eng] of this.engines.entries()) {
      const msgs = eng.getMessages()
      const busy = eng.getIsBusy()
      const pending = eng.getPendingApproval()
      if (busy || pending || msgs.length > 0) {
        activeThreads[tid] = {
          threadId: tid,
          messages: msgs,
          tokenStats: eng.getTokenStats(),
          isBusy: busy,
          busyStartedAt: eng.getBusyStartedAt(),
          pendingApproval: pending
        }
      }
    }
    return {
      threadId: id,
      messages: engine.getMessages(),
      tokenStats: engine.getTokenStats(),
      isBusy: engine.getIsBusy(),
      busyStartedAt: engine.getBusyStartedAt(),
      pendingApproval: engine.getPendingApproval(),
      activeThreads
    }
  }

  async sendUserMessage(input: string | SendMessagePayload): Promise<void> {
    const threadId =
      typeof input === 'object' && input !== null && input.threadId
        ? input.threadId
        : this.activeThreadId
    const workspaceDir =
      typeof input === 'object' && input !== null ? input.workspaceDir : undefined
    if (threadId && threadId.trim()) {
      this.activeThreadId = threadId.trim()
    }
    const engine = this.getOrCreate(threadId, workspaceDir)
    await engine.sendUserMessage(input)
  }

  setMessages(arg: ChatMessage[] | SetSessionMessagesPayload): void {
    if (Array.isArray(arg)) {
      const engine = this.getOrCreate(this.activeThreadId)
      engine.setMessages(arg, { emitState: true, forceAbort: false })
      return
    }
    const id = this.normalizeThreadId(arg?.threadId)
    this.activeThreadId = id
    const engine = this.getOrCreate(id, arg?.workspaceDir)
    if (arg?.forceAbort) {
      engine.setMessages(arg.messages || [], { emitState: true, forceAbort: true })
    } else if (!engine.getIsBusy()) {
      const incoming = arg?.messages || []
      const existing = engine.getMessages()
      const isSameTail =
        existing.length === incoming.length &&
        (existing.length === 0 ||
          existing[existing.length - 1]?.id === incoming[incoming.length - 1]?.id)
      if (!isSameTail) {
        engine.setMessages(incoming, { emitState: false, forceAbort: false })
      }
    }
  }

  abort(threadId?: string): void {
    const id = this.normalizeThreadId(threadId)
    const engine = this.engines.get(id)
    if (engine) {
      engine.abort()
    }
  }

  clearSession(arg?: string | { threadId?: string; remove?: boolean }): void {
    const threadId = typeof arg === 'string' ? arg : arg?.threadId
    const remove = typeof arg === 'object' && Boolean(arg?.remove)
    const id = this.normalizeThreadId(threadId)
    const engine = this.engines.get(id)
    if (engine) {
      engine.clearSession()
      if (remove) {
        this.engines.delete(id)
      }
    }
  }

  resolveApproval(
    toolCallId: string,
    decision: 'approve_once' | 'approve_session' | 'reject',
    threadId?: string
  ): void {
    if (threadId) {
      const target = this.engines.get(threadId)
      if (target && target.hasPendingApproval(toolCallId)) {
        target.resolveApproval(toolCallId, decision)
        return
      }
    }
    for (const engine of this.engines.values()) {
      if (engine.hasPendingApproval(toolCallId)) {
        engine.resolveApproval(toolCallId, decision)
        return
      }
    }
  }

  async triggerManualCompact(threadId?: string): Promise<string> {
    const engine = this.getOrCreate(threadId)
    return await engine.triggerManualCompact()
  }
}
