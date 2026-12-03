import {
  AgentPermissionMode,
  ChatAttachment,
  ChatMessage,
  RecalledMemoryItem,
  SendMessagePayload,
  StreamUpdatePayload,
  TokenUsageStats,
  ToolCallItem,
  ToolPermissionLevel
} from '@shared/types'
import { ConfigStore } from '../store/ConfigStore'
import {
  OpenAICompatibleClient,
  OpenAIMessageContentPart,
  OpenAIMessagePayload
} from '../llm/OpenAIClient'
import { ToolRegistry } from '../tools/ToolRegistry'
import { maskSensitiveSecrets } from '@shared/secretMasker'
import { CompactPipeline } from '../context/CompactPipeline'
import { SystemPromptBuilder } from './SystemPromptBuilder'
import { SkillManager } from '../skills/SkillManager'
import { McpManager } from '../mcp/McpManager'
import { HierarchicalMemoryEngine } from '../memory/HierarchicalMemoryEngine'

/**
 * Clean-room replica of Claude Code's core `QueryEngine.ts`, enhanced with:
 * - Per-query L1-L5 Hierarchical Memory Search & Recall Callback (`retrieveForQuery`)
 * - Non-blocking Automatic Post-Turn Memory Crystallization (`autoCrystallizeTurn`)
 * - Codex Skills & MCP dynamic context + tool execution hooks
 */
export class QueryEngine {
  private messages: ChatMessage[] = []
  private isBusy = false
  private busyStartedAt: number | null = null
  private abortController: AbortController | null = null
  private emitUpdate: (payload: StreamUpdatePayload) => void
  private pendingApprovals = new Map<
    string,
    {
      resolve: (decision: 'approve_once' | 'approve_session' | 'reject') => void
      toolCall: ToolCallItem
    }
  >()

  // Persistent Session-Level Scratchpad Ledger (Context-Folding & Multi-turn Continuity)
  private sessionInspectedFiles = new Set<string>()
  private sessionModifiedFiles = new Map<string, 'ok' | 'warning'>()
  private sessionFindings: string[] = []
  private prunedToolCallIds = new Set<string>()

  constructor(
    private configStore: ConfigStore,
    private llmClient: OpenAICompatibleClient,
    private toolRegistry: ToolRegistry,
    private compactPipeline: CompactPipeline,
    rawEmitUpdate: (payload: StreamUpdatePayload) => void,
    private onSwarmDelegation?: (goal: string) => Promise<string>,
    private skillManager?: SkillManager,
    private mcpManager?: McpManager,
    private memoryEngine?: HierarchicalMemoryEngine,
    private threadId = 'thread_initial',
    private workspaceDirOverride?: string
  ) {
    this.emitUpdate = (payload: StreamUpdatePayload) => {
      rawEmitUpdate({
        ...payload,
        threadId: payload.threadId || this.threadId
      })
    }
  }

  getThreadId(): string {
    return this.threadId
  }

  getIsBusy(): boolean {
    return this.isBusy
  }

  getBusyStartedAt(): number | null {
    return this.busyStartedAt
  }

  getPendingApproval(): ToolCallItem | null {
    for (const item of this.pendingApprovals.values()) {
      return item.toolCall
    }
    return null
  }

  hasPendingApproval(toolCallId: string): boolean {
    return this.pendingApprovals.has(toolCallId)
  }

  setWorkspaceDir(dir?: string): void {
    if (dir && dir.trim()) {
      this.workspaceDirOverride = dir.trim()
    }
  }

  getEffectiveWorkspaceDir(fallbackDir?: string): string {
    return (
      (this.workspaceDirOverride && this.workspaceDirOverride.trim()) ||
      fallbackDir ||
      this.configStore.getConfig().workspaceDir
    )
  }

  getMessages(): ChatMessage[] {
    return [...this.messages]
  }

  setMessages(
    nextMessages: ChatMessage[],
    options?: { emitState?: boolean; forceAbort?: boolean }
  ): void {
    const emitState = options?.emitState ?? true
    const forceAbort = options?.forceAbort ?? true
    if (this.isBusy && !forceAbort) {
      return
    }
    if (this.isBusy || this.abortController) {
      this.abort(false)
    }
    const now = Date.now()
    this.messages = Array.isArray(nextMessages)
      ? nextMessages.map((msg) => {
          const sanitizedToolCalls = msg.toolCalls?.map((tc) =>
            tc.status === 'running' || tc.status === 'pending_approval'
              ? {
                  ...tc,
                  status: 'error' as const,
                  resultOutput: tc.resultOutput || '会话已中断',
                  completedAt: tc.completedAt || now
                }
              : tc
          )
          const wasStreaming = Boolean(msg.isThinkingStreaming)
          return {
            ...msg,
            isThinkingStreaming: false,
            thinkingDurationMs:
              msg.thinkingDurationMs ||
              (wasStreaming ? Math.max(200, now - (msg.timestamp || now)) : undefined),
            ...(wasStreaming && !msg.content?.trim() && !(msg.toolCalls?.length)
              ? { interrupted: true }
              : {}),
            ...(sanitizedToolCalls ? { toolCalls: sanitizedToolCalls } : {})
          }
        })
      : []
    this.compactPipeline.resetSessionState()
    if (emitState) {
      this.emitFullState()
    }
  }

  getTokenStats(): TokenUsageStats {
    const cfg = this.configStore.getConfig()
    return this.compactPipeline.calculateStats(this.messages, cfg.maxContextTokens)
  }

  clearSession(): void {
    this.abort(false)
    this.messages = []
    this.sessionInspectedFiles.clear()
    this.sessionModifiedFiles.clear()
    this.sessionFindings = []
    this.prunedToolCallIds.clear()
    this.compactPipeline.resetSessionState()
    this.emitFullState()
  }

  abort(emitState = true): void {
    if (this.abortController) {
      this.abortController.abort()
      this.abortController = null
    }
    for (const [, item] of this.pendingApprovals) {
      item.resolve('reject')
    }
    this.pendingApprovals.clear()

    let updated = false
    const now = Date.now()
    for (const msg of this.messages) {
      if (msg.isThinkingStreaming) {
        msg.isThinkingStreaming = false
        if (!msg.thinkingDurationMs) {
          msg.thinkingDurationMs = Math.max(200, now - msg.timestamp)
        }
        msg.interrupted = true
        updated = true
      }
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          if (tc.status === 'running' || tc.status === 'pending_approval') {
            tc.status = 'error'
            tc.resultOutput = '用户中断执行'
            tc.completedAt = now
            updated = true
          }
        }
      }
    }

    this.setBusy(false)
    if (updated && emitState) {
      this.emitFullState()
    }
  }

  resolveApproval(
    toolCallId: string,
    decision: 'approve_once' | 'approve_session' | 'reject'
  ): void {
    const pending = this.pendingApprovals.get(toolCallId)
    if (!pending) return
    this.pendingApprovals.delete(toolCallId)

    if (decision === 'approve_session') {
      this.configStore.updateConfig({ autoApproveWriteInSession: true })
    }
    pending.resolve(decision)
  }

  async triggerManualCompact(): Promise<string> {
    const cfg = this.configStore.getConfig()
    const effectiveWorkspaceDir = this.getEffectiveWorkspaceDir(cfg.workspaceDir)
    const effectiveCfg = { ...cfg, workspaceDir: effectiveWorkspaceDir }
    this.messages = this.compactPipeline.runMicroCompact(this.messages, {
      keepRecentCount: 2,
      workspaceDir: effectiveWorkspaceDir,
      activeGoal: '手动触发紧凑压缩',
      prunedToolCallIds: this.prunedToolCallIds
    })
    const { messages, summaryText } = await this.compactPipeline.runAutoCompact(
      this.messages,
      effectiveCfg
    )
    this.messages = messages
    this.emitFullState()
    return summaryText
  }

  private requiresManualApproval(
    level: ToolPermissionLevel,
    mode: AgentPermissionMode,
    sessionAutoApprove: boolean
  ): boolean {
    if (level === 'readonly') return false
    if (mode === 'bypassPermissions' || sessionAutoApprove) return false
    if (mode === 'acceptEdits' && level === 'write') return false
    return true
  }

  async sendUserMessage(input: string | SendMessagePayload): Promise<void> {
    const rawText = typeof input === 'string' ? input : input?.text || ''
    const attachments: ChatAttachment[] =
      typeof input === 'object' && Array.isArray(input?.attachments) ? input.attachments : []

    if (typeof input === 'object' && input !== null) {
      if (input.workspaceDir) {
        this.setWorkspaceDir(input.workspaceDir)
      }
      if (
        !this.isBusy &&
        this.messages.length === 0 &&
        Array.isArray(input.seedMessages) &&
        input.seedMessages.length > 0
      ) {
        this.setMessages(input.seedMessages, { emitState: false, forceAbort: false })
      }
    }

    const cleanText = rawText.trim()
    if ((!cleanText && attachments.length === 0) || this.isBusy) return

    // 0. Finalize any lingering messages to ensure streaming states are definitively frozen
    let lastInterruptedReasoning = ''
    for (const msg of this.messages) {
      if (msg.isThinkingStreaming) {
        msg.isThinkingStreaming = false
        if (!msg.thinkingDurationMs) {
          msg.thinkingDurationMs = Math.max(200, Date.now() - msg.timestamp)
        }
      }
      if (msg.role === 'assistant' && msg.interrupted && msg.reasoningContent) {
        lastInterruptedReasoning = msg.reasoningContent
      }
    }

    const isContinuation = /^(继续|接着|往下|continue|go on|proceed|继续输出|继续回答|接着写)/i.test(cleanText)
    const effectiveQuery =
      cleanText || `请阅读并深入分析我上传的附件 (${attachments.map((a) => a.name).join(', ')})`

    const promptQuery =
      isContinuation && lastInterruptedReasoning
        ? `用户指令「${cleanText}」：上一轮思考过程已由用户在此处中止。请直接依据此前思考成果，无需重新冗余思考，立即输出完整、结构清晰的最终回答与代码实现！`
        : effectiveQuery

    const userMsg: ChatMessage = {
      id: `msg_${Date.now()}`,
      role: 'user',
      content: cleanText,
      ...(attachments.length > 0 ? { attachments } : {}),
      timestamp: Date.now()
    }
    this.messages.push(userMsg)
    this.emitFullState()

    const cfg = this.configStore.getConfig()
    const initialWorkspaceDir = this.getEffectiveWorkspaceDir(cfg.workspaceDir)

    // 0. Automatic L1-L5 Hierarchical Memory Search & Recall Callback before every inquiry!
    const recalledMemories: RecalledMemoryItem[] = this.memoryEngine
      ? this.memoryEngine.retrieveForQuery(promptQuery, { topK: 5, recordAccess: true })
      : []

    // Demo fallback mode when user hasn't configured API key yet
    if (!cfg.apiKey && !cfg.baseUrl.includes('11434')) {
      await this.runBuiltInInteractiveDemo(promptQuery, recalledMemories)
      return
    }

    this.compactPipeline.loadAconRulesFromWorkspace(initialWorkspaceDir)
    this.setBusy(true)
    this.abortController = new AbortController()

    const collectedToolCalls: ToolCallItem[] = []
    let lastAssistantMsg: ChatMessage | null = null
    let isFirstTurnStep = true

    // LATS (Language Agent Tree Search) MCTS State Tracker & Reflexion Meta-Memory Buffer
    const actionSignatureCounts = new Map<string, number>()
    const latsPrunedSignatures = new Set<string>()
    let latsBestValueScore = 0.85
    let latsBacktrackCount = 0
    const reflexionLessons: string[] = []

    try {
      // 1. Prefix-Preserved Reversible Layer 1 MicroCompact:
      // Executed ONCE at Turn Boundary before the multi-step loop begins.
      // Keeps all message prefixes 100% immutable during intra-turn tool loops to maximize API Prompt Cache hits.
      this.messages = this.compactPipeline.runMicroCompact(this.messages, {
        keepRecentCount: 8,
        workspaceDir: initialWorkspaceDir,
        activeGoal: promptQuery,
        prunedToolCallIds: this.prunedToolCallIds
      })

      const maxTurns = 20
      let turnsRemaining = maxTurns
      while (turnsRemaining-- > 0) {
        const rawCurrentCfg = this.configStore.getConfig()
        const currentCfg = {
          ...rawCurrentCfg,
          workspaceDir: this.getEffectiveWorkspaceDir(rawCurrentCfg.workspaceDir)
        }
        const permissionMode = currentCfg.permissionMode || 'default'

        // 2. Check Layer 2 AutoCompact threshold
        const stats = this.getTokenStats()
        this.emitUpdate({ type: 'token_stats', tokenStats: stats })

        // Parallel Context Compaction (Cim et al., 2026):
        // Asynchronously pre-compact historical frozen turns when usage hits 68%,
        // eliminating the synchronous latency freeze when crossing the 85% threshold.
        if (stats.usageRatio >= 0.68 && stats.usageRatio < currentCfg.autoCompactThreshold) {
          this.compactPipeline.maybePrecompactInBackground(this.messages, currentCfg).catch(() => {})
        }

        if (stats.usageRatio >= currentCfg.autoCompactThreshold) {
          const compacted = await this.compactPipeline.runAutoCompact(this.messages, currentCfg)
          this.messages = compacted.messages
          this.emitFullState()
        }

        // 3. Prepare streaming assistant placeholder message (attach recalledMemories on first step!)
        const turnStart = Date.now()
        let firstThinkingAt: number | null = null
        const assistantMsgId = `asst_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
        const assistantMsg: ChatMessage = {
          id: assistantMsgId,
          role: 'assistant',
          content: '',
          reasoningContent: '',
          isThinkingStreaming: true,
          timestamp: turnStart,
          ...(isFirstTurnStep && recalledMemories.length > 0 ? { recalledMemories } : {})
        }
        isFirstTurnStep = false
        lastAssistantMsg = assistantMsg
        this.messages.push(assistantMsg)
        this.emitFullState()

        const allSchemas = this.toolRegistry.getOpenAIToolSchemas()
        const activeSchemas =
          permissionMode === 'plan'
            ? allSchemas.filter((s) => {
                const t = this.toolRegistry.getTool(s.function.name)
                return t?.permissionLevel === 'readonly'
              })
            : allSchemas

        // Convergence guard: inject warning when remaining turns are critically low
        const convergenceWarning =
          turnsRemaining <= 2 && collectedToolCalls.length > 0
            ? `[系统收敛警告]: 当前任务调用工具轮次即将达到系统上限（剩余 ${turnsRemaining} 轮）。请不要再调用任何新的工具，请立即依据已读取/获取的所有文件内容与事实细节，向用户交付完整、条理清晰的最终分析报告与核心结论！`
            : undefined

        // Build Dynamic Working Scratchpad (placed at tail to preserve prefix KV cache)
        const workingScratchpad = this.compactPipeline.buildWorkingScratchpad(
          effectiveQuery,
          collectedToolCalls,
          {
            bestValue: latsBestValueScore,
            prunedSignatures: Array.from(latsPrunedSignatures),
            backtrackCount: latsBacktrackCount
          },
          reflexionLessons,
          {
            sessionInspectedFiles: Array.from(this.sessionInspectedFiles),
            sessionModifiedFiles: Array.from(this.sessionModifiedFiles.entries()).map(([file, aciStatus]) => ({
              file,
              aciStatus
            })),
            sessionFindings: this.sessionFindings
          }
        )

        const apiMessages = this.buildOpenAIMessages(
          currentCfg.workspaceDir,
          permissionMode,
          promptQuery,
          recalledMemories,
          currentCfg.mainModel,
          assistantMsgId,
          isContinuation ? lastInterruptedReasoning : undefined,
          convergenceWarning,
          workingScratchpad
        )

        const result = await this.llmClient.streamChatCompletion({
          baseUrl: currentCfg.baseUrl,
          apiKey: currentCfg.apiKey,
          model: currentCfg.mainModel,
          messages: apiMessages,
          tools: activeSchemas,
          signal: this.abortController.signal,
          proxyMode: currentCfg.proxyMode,
          proxyUrl: currentCfg.customProxyUrl,
          globalProxyUrl: currentCfg.globalProxyUrl,
          onDelta: this.createStreamDeltaHandler(assistantMsg, turnStart, () => firstThinkingAt, (t) => {
            firstThinkingAt = t
          })
        })

        assistantMsg.content = result.content
        assistantMsg.reasoningContent = result.reasoningContent || undefined
        assistantMsg.isThinkingStreaming = false
        if (assistantMsg.reasoningContent && !assistantMsg.thinkingDurationMs) {
          assistantMsg.thinkingDurationMs = Math.max(200, Date.now() - (firstThinkingAt || turnStart))
        }

        if (!result.toolCalls || result.toolCalls.length === 0) {
          this.emitFullState()
          break
        }

        // 4. Process tool calls with permission mode gate
        assistantMsg.toolCalls = result.toolCalls.map((tc) => {
          const reg = this.toolRegistry.getTool(tc.name)
          let parsedArgs: Record<string, unknown> = {}
          try {
            parsedArgs = JSON.parse(tc.argumentsJson || '{}')
          } catch {
            parsedArgs = {}
          }
          const preview = reg?.preparePreview?.(parsedArgs, currentCfg.workspaceDir)
          return {
            id: tc.id,
            name: tc.name,
            argumentsJson: tc.argumentsJson,
            status: 'pending_approval',
            permissionLevel: reg?.permissionLevel || 'execute',
            description: parsedArgs.description ? String(parsedArgs.description) : undefined,
            diffPreview: preview?.diffPreview,
            commandPreview: preview?.commandPreview,
            startedAt: Date.now()
          }
        })
        this.emitFullState()

        for (const toolCall of assistantMsg.toolCalls) {
          const regTool = this.toolRegistry.getTool(toolCall.name)
          if (!regTool) {
            toolCall.status = 'error'
            toolCall.resultOutput = `未知工具: ${toolCall.name}`
            this.appendToolMessage(toolCall.id, toolCall.name, toolCall.resultOutput)
            continue
          }

          const rawLatestCfg = this.configStore.getConfig()
          const latestCfg = {
            ...rawLatestCfg,
            workspaceDir: this.getEffectiveWorkspaceDir(rawLatestCfg.workspaceDir)
          }
          const latestMode = latestCfg.permissionMode || 'default'

          if (latestMode === 'plan' && regTool.permissionLevel !== 'readonly') {
            toolCall.status = 'rejected'
            toolCall.resultOutput =
              '[Plan Mode 拦截] 当前处于只读规划模式，已阻止写入/命令操作。请仅输出规划方案。'
            toolCall.completedAt = Date.now()
            this.appendToolMessage(toolCall.id, toolCall.name, toolCall.resultOutput)
            this.emitFullState()
            continue
          }

          const needsManualApproval = this.requiresManualApproval(
            regTool.permissionLevel,
            latestMode,
            latestCfg.autoApproveWriteInSession
          )

          if (needsManualApproval) {
            this.emitUpdate({
              type: 'tool_approval_required',
              pendingApproval: toolCall
            })

            const decision = await new Promise<'approve_once' | 'approve_session' | 'reject'>(
              (resolve) => {
                this.pendingApprovals.set(toolCall.id, { resolve, toolCall })
              }
            )

            if (decision === 'reject') {
              toolCall.status = 'rejected'
              toolCall.resultOutput = '用户拒绝了本次工具执行操作。'
              toolCall.completedAt = Date.now()
              this.appendToolMessage(toolCall.id, toolCall.name, toolCall.resultOutput)
              this.emitFullState()
              continue
            }
          }

          toolCall.status = 'running'
          this.emitFullState()

          let parsedArgs: Record<string, unknown> = {}
          try {
            parsedArgs = JSON.parse(toolCall.argumentsJson || '{}')
          } catch {
            parsedArgs = {}
          }

          // Canonicalize action signature for LATS (Language Agent Tree Search) loop & dead-end pruning
          const canonicalArgs = Object.keys(parsedArgs)
            .filter((k) => k !== 'description')
            .sort()
            .map((k) => `${k}:${String(parsedArgs[k]).slice(0, 120)}`)
            .join('|')
          const actionSignature = `${toolCall.name}(${canonicalArgs})`
          const prevCount = actionSignatureCounts.get(actionSignature) || 0
          actionSignatureCounts.set(actionSignature, prevCount + 1)

          // LATS Pre-Execution Branch Pruning Gate: block repeated dead-end or stagnant calls
          if (latsPrunedSignatures.has(actionSignature)) {
            latsBacktrackCount += 1
            latsBestValueScore = Math.max(0.35, latsBestValueScore - 0.08)
            const pruneMsg = `[LATS 树搜索回溯与剪枝拦截 · Backtrack #${latsBacktrackCount}]: 行动分支 "${actionSignature}" 已被评估为死胡同或重复无效调用 (V(s)=0.12)，已自动剪枝并回溯至高价值父节点！请立即放弃该重复参数，切换其他工具或基于已有事实直接总结回答。`
            toolCall.status = 'error'
            toolCall.resultOutput = pruneMsg
            toolCall.completedAt = Date.now()
            collectedToolCalls.push(toolCall)
            this.appendToolMessage(toolCall.id, toolCall.name, toolCall.resultOutput)
            this.emitFullState()
            continue
          }

          try {
            const output = await regTool.execute(
              parsedArgs,
              {
                workspaceDir: latestCfg.workspaceDir,
                onTerminalOutput: (commandId, text, stream) => {
                  this.emitUpdate({
                    type: 'terminal_output',
                    terminalLine: { commandId, text: maskSensitiveSecrets(text), stream }
                  })
                },
                onDelegateSwarm: this.onSwarmDelegation,
                skillManager: this.skillManager,
                mcpManager: this.mcpManager
              },
              toolCall.id
            )
            toolCall.status = 'completed'
            toolCall.resultOutput = maskSensitiveSecrets(output)
            toolCall.completedAt = Date.now()
          } catch (err) {
            toolCall.status = 'error'
            toolCall.resultOutput = `工具执行异常: ${(err as Error).message}`
            toolCall.completedAt = Date.now()
          }

          // LATS Post-Execution State Value Estimator V(s) & Reflexion Meta-Evaluator
          const evaluation = this.evaluateLATSAndReflexion(
            toolCall,
            actionSignature,
            prevCount + 1
          )
          latsBestValueScore = evaluation.updatedValueScore
          if (evaluation.shouldPrune) {
            latsPrunedSignatures.add(actionSignature)
            this.prunedToolCallIds.add(toolCall.id)
            latsBacktrackCount += 1
          }
          if (evaluation.reflexionLesson) {
            reflexionLessons.push(evaluation.reflexionLesson)
            toolCall.resultOutput = `${toolCall.resultOutput}\n\n${evaluation.reflexionLesson}`
          }

          // Persistent Context Ledger & ACON (Agent Context Optimization) Diagnosis
          const fp = parsedArgs.file_path ? String(parsedArgs.file_path) : ''
          if (['read_file', 'inspect_code_symbols'].includes(toolCall.name) && fp) {
            if (
              this.sessionInspectedFiles.has(fp) &&
              (stats.autoCompactedCount > 0 || stats.microCompactedCount > 0)
            ) {
              this.compactPipeline.recordAconFailure(
                `文件 "${fp}" 存在压缩后重复勘探：后续紧凑压缩必须保留该文件导出的核心符号与行号范围`,
                latestCfg.workspaceDir
              )
            }
            this.sessionInspectedFiles.add(fp)
          } else if (['edit_file', 'write_file'].includes(toolCall.name) && fp) {
            const hasWarn = toolCall.resultOutput?.includes('ACI Linter 语法预检告警')
            this.sessionModifiedFiles.set(fp, hasWarn ? 'warning' : 'ok')
          } else if (toolCall.name === 'search_files' && toolCall.status === 'completed') {
            const firstLine = (toolCall.resultOutput || '').split('\n')[0] || ''
            if (firstLine && !this.sessionFindings.includes(firstLine)) {
              this.sessionFindings.push(`检索 (${parsedArgs.query || '目录'}): ${firstLine}`)
              if (this.sessionFindings.length > 12) this.sessionFindings.shift()
            }
          }

          if (toolCall.resultOutput?.includes('未找到完全匹配的 old_string')) {
            this.compactPipeline.recordAconFailure(
              `edit_file 在 "${fp || '目标文件'}" 发生锚点未命中：压缩时切勿过度截断被修改区域的代码原貌`,
              latestCfg.workspaceDir
            )
          }

          collectedToolCalls.push(toolCall)
          this.appendToolMessage(toolCall.id, toolCall.name, toolCall.resultOutput)
          this.emitFullState()
        }
      }

      // 4.5. Guaranteed Final Delivery Pass (绝对保障向用户交付完整正文结果，杜绝思考/执行完却无输出)
      // 覆盖三类异常收敛场景：
      // (a) 本轮执行过工具，但最后一条消息带工具调用或正文为空；
      // (b) 未调用工具，但模型仅输出了思考过程 (reasoningContent) 却未交付最终正文；
      // (c) 未调用工具且思考与正文均为空（例如中转站/模型因 tools 参数静默返回空流）。
      const rawCfgForSynth = this.configStore.getConfig()
      const currentCfgForSynth = {
        ...rawCfgForSynth,
        workspaceDir: this.getEffectiveWorkspaceDir(rawCfgForSynth.workspaceDir)
      }
      const hasFinalProse = Boolean(
        lastAssistantMsg &&
          !(lastAssistantMsg.toolCalls && lastAssistantMsg.toolCalls.length > 0) &&
          lastAssistantMsg.content &&
          lastAssistantMsg.content.trim()
      )

      if (!hasFinalProse && !this.abortController.signal.aborted) {
        const hadTools = collectedToolCalls.length > 0
        const canReuseLastMsg = Boolean(
          lastAssistantMsg &&
            !(lastAssistantMsg.toolCalls && lastAssistantMsg.toolCalls.length > 0) &&
            !lastAssistantMsg.content?.trim()
        )

        const targetMsg: ChatMessage = canReuseLastMsg
          ? lastAssistantMsg!
          : {
              id: `asst_${Date.now()}_synth`,
              role: 'assistant',
              content: '',
              reasoningContent: '',
              isThinkingStreaming: true,
              timestamp: Date.now()
            }

        if (!canReuseLastMsg) {
          this.messages.push(targetMsg)
          lastAssistantMsg = targetMsg
        } else {
          targetMsg.isThinkingStreaming = true
        }
        this.emitFullState()

        const existingReasoning = (targetMsg.reasoningContent || '').trim()
        const existingDurationMs = targetMsg.thinkingDurationMs || 0
        let synthError: Error | null = null

        const runNoToolsDelivery = async (modelToUse: string, isRetryWithFast: boolean): Promise<void> => {
          const passStart = Date.now()
          let passFirstThinkingAt: number | null = null
          let separatedPreviousReasoning = !existingReasoning

          const deliveryMessages = this.buildOpenAIMessages(
            currentCfgForSynth.workspaceDir,
            currentCfgForSynth.permissionMode || 'default',
            effectiveQuery,
            recalledMemories,
            modelToUse,
            targetMsg.id
          )

          const currentReasoning = (targetMsg.reasoningContent || '').trim()
          if (hadTools) {
            deliveryMessages.push({
              role: 'user',
              content:
                '请直接根据前文通过工具获取到的全部真实结果与上下文信息，向用户交付完整、清晰的最终回答（如果用户要求编写代码、生成 SVG 或修改文件，请直接给出完整结果与说明；如果用户请求分析文档或调研问题，请提炼核心结论与关键要点）。不要再调用任何工具。'
            })
          } else if (currentReasoning) {
            deliveryMessages.push({
              role: 'user',
              content: `你已完成内部思考过程，但尚未向用户输出最终正文交付内容。\n\n[已完成思考摘要]:\n${currentReasoning.slice(-4000)}\n\n请不要再重复长篇思考，立即依据上述思考结论直接向用户输出完整、可交付的最终回答！`
            })
          } else if (
            isRetryWithFast ||
            deliveryMessages[deliveryMessages.length - 1]?.role !== 'user'
          ) {
            deliveryMessages.push({
              role: 'user',
              content: effectiveQuery
            })
          }

          const synthResult = await this.llmClient.streamChatCompletion({
            baseUrl: currentCfgForSynth.baseUrl,
            apiKey: currentCfgForSynth.apiKey,
            model: modelToUse,
            messages: deliveryMessages,
            signal: this.abortController!.signal,
            proxyMode: currentCfgForSynth.proxyMode,
            proxyUrl: currentCfgForSynth.customProxyUrl,
            globalProxyUrl: currentCfgForSynth.globalProxyUrl,
            onDelta: this.createStreamDeltaHandler(
              targetMsg,
              passStart,
              () => passFirstThinkingAt,
              (t) => {
                passFirstThinkingAt = t
              },
              () => {
                if (!separatedPreviousReasoning) {
                  separatedPreviousReasoning = true
                  return '\n\n'
                }
                return ''
              }
            )
          })

          const mergedReasoning = [existingReasoning, synthResult.reasoningContent.trim()]
            .filter(Boolean)
            .join('\n\n')
          targetMsg.reasoningContent = mergedReasoning || undefined
          if (synthResult.content) {
            targetMsg.content = synthResult.content
          }
          targetMsg.isThinkingStreaming = false
          if (targetMsg.reasoningContent) {
            const passThinkMs = synthResult.reasoningContent
              ? Math.max(200, Date.now() - (passFirstThinkingAt || passStart))
              : 0
            targetMsg.thinkingDurationMs =
              Math.max(existingDurationMs + passThinkMs, targetMsg.thinkingDurationMs || 0) ||
              undefined
          }
          this.emitFullState()
        }

        try {
          await runNoToolsDelivery(currentCfgForSynth.mainModel, false)

          const fastModel = (currentCfgForSynth.fastModel || '').trim()
          const mainModel = (currentCfgForSynth.mainModel || '').trim()
          if (
            !targetMsg.content.trim() &&
            !this.abortController.signal.aborted &&
            fastModel &&
            fastModel !== mainModel
          ) {
            targetMsg.isThinkingStreaming = true
            this.emitFullState()
            await runNoToolsDelivery(fastModel, true)
          }
        } catch (err) {
          const isSynthAbort =
            Boolean(this.abortController?.signal.aborted) || (err as Error).name === 'AbortError'
          if (isSynthAbort) {
            throw err
          }
          synthError = err as Error
          console.error('Guaranteed delivery error:', synthError)
        } finally {
          targetMsg.isThinkingStreaming = false
          targetMsg.reasoningContent = targetMsg.reasoningContent?.trim() ? targetMsg.reasoningContent : undefined
          if (targetMsg.reasoningContent && !targetMsg.thinkingDurationMs) {
            targetMsg.thinkingDurationMs = Math.max(200, Date.now() - targetMsg.timestamp)
          }
        }

        if (!this.abortController.signal.aborted && !targetMsg.content.trim()) {
          if (synthError) {
            targetMsg.content = `⚠️ 思考/执行已完成，但在生成最终回复时发生异常: ${synthError.message}`
          } else if (targetMsg.reasoningContent?.trim()) {
            targetMsg.content =
              '⚠️ 模型已完成思考（可展开上方「已思考」查看推理过程），但未继续输出最终正文交付内容（可能是模型输出长度受限或流式提前结束）。请点击下方按钮直接生成回答或切换模型重试。'
          } else {
            targetMsg.content =
              '⚠️ 本次请求未从模型收到任何有效内容（可能接口流式提前断开、响应卡滞或返回格式不兼容）。请检查右上角模型配置与网络状态后重试。'
          }
          this.emitFullState()
        }
      }

      // 5. Non-blocking Automatic Post-Turn Memory Crystallization (`AutoDream` + `A-MEM`)!
      if (this.memoryEngine && lastAssistantMsg) {
        const targetMsgId = lastAssistantMsg.id
        const finalReplyText = lastAssistantMsg.content || ''
        this.memoryEngine
          .autoCrystallizeTurn(effectiveQuery, finalReplyText, collectedToolCalls)
          .then((crystallized) => {
            if (crystallized.length > 0) {
              const target = this.messages.find((m) => m.id === targetMsgId)
              if (target) {
                target.crystallizedMemories = crystallized
                this.emitFullState()
              }
            }
          })
          .catch((e) => console.error('AutoDream turn crystallization error:', e))
      }
    } catch (err) {
      const isAbort =
        Boolean(this.abortController?.signal.aborted) || (err as Error).name === 'AbortError'

      if (lastAssistantMsg) {
        if (lastAssistantMsg.isThinkingStreaming) {
          lastAssistantMsg.isThinkingStreaming = false
          if (!lastAssistantMsg.thinkingDurationMs) {
            lastAssistantMsg.thinkingDurationMs = Math.max(200, Date.now() - lastAssistantMsg.timestamp)
          }
        }
        lastAssistantMsg.reasoningContent = lastAssistantMsg.reasoningContent?.trim()
          ? lastAssistantMsg.reasoningContent
          : undefined
        if (isAbort) {
          lastAssistantMsg.interrupted = true
        }
      }

      if (!isAbort) {
        this.messages.push({
          id: `err_${Date.now()}`,
          role: 'assistant',
          content: `⚠️ 引擎请求异常: ${(err as Error).message}\n\n请点击右上角模型胶囊配置 OpenAI 兼容 API Key（如 DeepSeek、SiliconFlow、OpenRouter 或本地 Ollama）。`,
          timestamp: Date.now()
        })
      }
      this.emitFullState()
    } finally {
      let finalized = false
      const now = Date.now()
      for (const msg of this.messages) {
        if (msg.isThinkingStreaming) {
          msg.isThinkingStreaming = false
          if (!msg.thinkingDurationMs) {
            msg.thinkingDurationMs = Math.max(200, now - (msg.timestamp || now))
          }
          finalized = true
        }
        if (msg.reasoningContent === '') {
          msg.reasoningContent = undefined
        }
      }
      if (finalized) {
        this.emitFullState()
      }
      this.abortController = null
      this.setBusy(false)
    }
  }

  /**
   * Interactive local demonstration when API key is not yet filled in,
   * showcasing live L1-L5 memory recall, chat-driven Skill installation, and automatic post-turn crystallization!
   */
  private async runBuiltInInteractiveDemo(
    userText: string,
    recalledMemories: RecalledMemoryItem[]
  ): Promise<void> {
    this.setBusy(true)
    this.abortController = new AbortController()
    const rawCfg = this.configStore.getConfig()
    const cfg = { ...rawCfg, workspaceDir: this.getEffectiveWorkspaceDir(rawCfg.workspaceDir) }
    const mode = cfg.permissionMode || 'default'

    const asstId = `demo_${Date.now()}`
    const thinkStart = Date.now()
    const asstMsg: ChatMessage = {
      id: asstId,
      role: 'assistant',
      reasoningContent: '',
      isThinkingStreaming: true,
      content: '',
      timestamp: thinkStart,
      ...(recalledMemories.length > 0 ? { recalledMemories } : {})
    }
    this.messages.push(asstMsg)
    this.emitFullState()

    try {
      const urlMatch = userText.match(/https?:\/\/github\.com\/[^\s]+/)
      const isInstallSkillIntent = /(装载|安装|创建|添加).*skill/i.test(userText) || Boolean(urlMatch)
      const explicitSkills = this.skillManager?.findMentionedSkills(userText) || []

      const thoughtSteps = [
        `正在解析用户指令: "${userText}"\n`,
        ...(explicitSkills.length > 0
          ? [
              `🎯 检测到用户显式指定技能 [${explicitSkills.map((s) => `@${s.name}`).join(', ')}]：已强锁定为第一优先级执行准则，正在注入其领域完整规范与工具链编排...\n`
            ]
          : []),
        recalledMemories.length > 0
          ? `已从 L1-L5 分层记忆库召回 ${recalledMemories.length} 条相关记忆 (${recalledMemories.map((m) => m.layer).join(', ')}) 作为先验约束...\n`
          : `检查当前工作区上下文 (${cfg.workspaceDir}) 与激活模式 [${mode}]...\n`,
        isInstallSkillIntent
          ? `检测到 Skill 装载意图：准备调用 install_skill 工具写入 .claude-desktop/skills/ 并实时同步到左侧 Skills 页面。\n`
          : mode === 'plan'
            ? `当前处于 Plan Mode（只读规划模式）：仅调用 search_files 调研代码结构，不执行任何写入或副作用命令。\n`
            : `准备调用只读工具 search_files 扫描项目结构并汇报。`
      ]

      for (const chunk of thoughtSteps) {
        if (!this.isBusy || this.abortController === null || this.abortController.signal.aborted) {
          asstMsg.isThinkingStreaming = false
          asstMsg.interrupted = true
          asstMsg.thinkingDurationMs = Math.max(200, Date.now() - thinkStart)
          this.emitFullState()
          return
        }
        await new Promise((r) => setTimeout(r, 420))
        if (!this.isBusy || this.abortController === null || this.abortController.signal.aborted) {
          asstMsg.isThinkingStreaming = false
          asstMsg.interrupted = true
          asstMsg.thinkingDurationMs = Math.max(200, Date.now() - thinkStart)
          this.emitFullState()
          return
        }
        asstMsg.reasoningContent = (asstMsg.reasoningContent || '') + chunk
        this.emitUpdate({
          type: 'streaming_delta',
          streamingMessageId: asstId,
          reasoningDelta: chunk,
          outputTokenDelta: this.compactPipeline.estimateTokens(chunk)
        })
      }

      await new Promise((r) => setTimeout(r, 320))
      asstMsg.isThinkingStreaming = false
      asstMsg.thinkingDurationMs = Date.now() - thinkStart
      this.emitUpdate({
        type: 'streaming_delta',
        streamingMessageId: asstId,
        thinkingFinished: true,
        thinkingDurationMs: asstMsg.thinkingDurationMs
      })

      if (isInstallSkillIntent && this.skillManager) {
        const installCallId = `call_skill_${Date.now()}`
        const skillArgs = urlMatch
          ? {
              name: urlMatch[0].split('/').pop() || 'github-imported-skill',
              source_url: urlMatch[0],
              category: 'security'
            }
          : {
              name: userText.slice(0, 24),
              category: 'custom',
              summary: `根据对话指令「${userText.slice(0, 40)}」定制装载的智能体技能`
            }

        asstMsg.content = `正在为您装载 Skill 到本地技能库：`
        asstMsg.toolCalls = [
          {
            id: installCallId,
            name: 'install_skill',
            argumentsJson: JSON.stringify(skillArgs),
            status: 'running',
            permissionLevel: 'readonly',
            startedAt: Date.now()
          }
        ]
        this.emitFullState()

        const installTool = this.toolRegistry.getTool('install_skill')!
        const out = await installTool.execute(
          skillArgs,
          { workspaceDir: cfg.workspaceDir, skillManager: this.skillManager },
          installCallId
        )
        asstMsg.toolCalls[0].status = 'completed'
        asstMsg.toolCalls[0].resultOutput = out
        asstMsg.toolCalls[0].completedAt = Date.now()
        this.appendToolMessage(installCallId, 'install_skill', out)

        const summaryMsg: ChatMessage = {
          id: `demo_skill_done_${Date.now()}`,
          role: 'assistant',
          content: `已完成 Skill 装载！你现在可以点击左侧边栏的 **Skills** 菜单，查看该技能的详细原理解释、能力清单以及一键可运行的使用示例。`,
          timestamp: Date.now()
        }
        this.messages.push(summaryMsg)
        if (this.memoryEngine) {
          const cryst = await this.memoryEngine.autoCrystallizeTurn(
            userText,
            summaryMsg.content,
            asstMsg.toolCalls
          )
          if (cryst.length > 0) summaryMsg.crystallizedMemories = cryst
        }
        this.emitFullState()
        return
      }

      const searchCallId = `call_search_${Date.now()}`
      asstMsg.content =
        mode === 'plan'
          ? `已根据 **Plan Mode（只读规划模式）** 完成工作区调研：`
          : `已完成记忆回调与工作区扫描（右上角填入 API Key 即可连接真实大模型）：`
      asstMsg.toolCalls = [
        {
          id: searchCallId,
          name: 'search_files',
          argumentsJson: JSON.stringify({ query: '' }),
          status: 'running',
          permissionLevel: 'readonly',
          startedAt: Date.now()
        }
      ]
      this.emitFullState()

      const searchTool = this.toolRegistry.getTool('search_files')!
      const searchOut = await searchTool.execute(
        {},
        { workspaceDir: cfg.workspaceDir },
        searchCallId
      )
      asstMsg.toolCalls[0].status = 'completed'
      asstMsg.toolCalls[0].resultOutput = searchOut
      asstMsg.toolCalls[0].completedAt = Date.now()
      this.appendToolMessage(searchCallId, 'search_files', searchOut)

      if (this.memoryEngine) {
        const cryst = await this.memoryEngine.autoCrystallizeTurn(
          userText,
          asstMsg.content,
          asstMsg.toolCalls
        )
        if (cryst.length > 0) asstMsg.crystallizedMemories = cryst
      }

      this.emitFullState()
    } finally {
      if (asstMsg.isThinkingStreaming) {
        asstMsg.isThinkingStreaming = false
        if (!asstMsg.thinkingDurationMs) {
          asstMsg.thinkingDurationMs = Math.max(200, Date.now() - thinkStart)
        }
        this.emitFullState()
      }
      this.abortController = null
      this.setBusy(false)
    }
  }

  private appendToolMessage(toolCallId: string, toolName: string, content: string): void {
    this.messages.push({
      id: `tool_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      role: 'tool',
      toolCallId,
      toolName,
      content,
      timestamp: Date.now()
    })
  }

  private supportsVisionImageUrl(modelName: string): boolean {
    const m = (modelName || '').toLowerCase()
    if (m.includes('deepseek-reasoner') || m.includes('deepseek-chat')) {
      return false
    }
    return /(gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-4\.5|gpt-5|claude-3|claude-4|claude-sonnet|claude-opus|gemini|vl|vision|pixtral|llava|minicpm-v|o1|o3|o4)/i.test(
      m
    )
  }

  private formatMessageWithAttachments(
    msg: ChatMessage,
    enableVisionParts: boolean
  ): string | OpenAIMessageContentPart[] {
    const atts = msg.attachments || []
    if (atts.length === 0) {
      return msg.content
    }

    const blocks: string[] = []
    if (msg.content && msg.content.trim()) {
      blocks.push(msg.content.trim())
    } else {
      blocks.push('请阅读并分析以下上传的附件内容：')
    }

    for (const att of atts) {
      if (att.kind === 'image') {
        const ocrBody = att.extractedText?.trim()
          ? `[图像文字识别 (OCR) 提取内容]:\n${att.extractedText.trim()}`
          : '[图像附件：未检出明显纯文本字符，请结合上下文或视觉信息分析]'
        blocks.push(
          `<attached_image name="${att.name}" format="${att.ext}" meta="${att.summaryMeta || att.mimeType}">\n${ocrBody}\n</attached_image>`
        )
      } else {
        blocks.push(
          `<attached_document name="${att.name}" format="${att.ext}" meta="${att.summaryMeta || att.mimeType}">\n${att.extractedText || '(空文档)'}\n</attached_document>`
        )
      }
    }

    const combinedText = blocks.join('\n\n')
    const imageAtts = atts.filter(
      (a) => a.kind === 'image' && Boolean(a.previewDataUrl) && !a.omitImageFromContext
    )

    if (enableVisionParts && imageAtts.length > 0) {
      const parts: OpenAIMessageContentPart[] = [{ type: 'text', text: combinedText }]
      for (const img of imageAtts) {
        parts.push({
          type: 'image_url',
          image_url: { url: img.previewDataUrl! }
        })
      }
      return parts
    }

    return combinedText
  }

  /**
   * LATS (Language Agent Tree Search, ICML 2024) State Value Estimator V(s)
   * & Reflexion (NeurIPS 2023) Meta-Self-Correction Evaluator.
   */
  private evaluateLATSAndReflexion(
    toolCall: ToolCallItem,
    actionSignature: string,
    callCount: number
  ): {
    updatedValueScore: number
    shouldPrune: boolean
    reflexionLesson?: string
  } {
    const out = toolCall.resultOutput || ''

    // 1. Detect duplicate stagnant exploration
    if (callCount >= 2 && ['read_file', 'search_files', 'inspect_code_symbols'].includes(toolCall.name)) {
      return {
        updatedValueScore: 0.22,
        shouldPrune: true,
        reflexionLesson: `[Reflexion 元反思自愈]: 检测到重复调用相同只读探针 "${actionSignature}" (第 ${callCount} 次)。假设偏差: 重复读取同一位置不会产生新信息 -> 修正处方: 该分支已被 LATS 剪枝，请基于已有内容推进或探查其他模块。`
      }
    }

    // 2. Detect explicit tool errors or missing files
    if (toolCall.status === 'error' || out.startsWith('Error:')) {
      if (out.includes('未找到完全匹配的 old_string')) {
        return {
          updatedValueScore: 0.25,
          shouldPrune: true,
          reflexionLesson: `[Reflexion 元反思自愈]: edit_file 锚点匹配失败。假设偏差: 凭记忆或过期片段构造了 old_string -> 环境根因: 文件实际内容或缩进与预期不一致 -> 修正处方: 必须先调用 read_file 或 inspect_code_symbols 获取目标行最新精确文本，再执行替换。`
        }
      }
      if (out.includes('不存在')) {
        return {
          updatedValueScore: 0.20,
          shouldPrune: true,
          reflexionLesson: `[Reflexion 元反思自愈]: 目标路径不存在 (${actionSignature})。假设偏差: 臆测了未验证的文件路径 -> 修正处方: 该无效路径已被 LATS 剪枝，请先调用 search_files 检索工作区真实文件树。`
        }
      }
      return {
        updatedValueScore: 0.25,
        shouldPrune: callCount >= 2,
        reflexionLesson: `[Reflexion 元反思自愈]: 工具 ${toolCall.name} 执行报错 -> 修正处方: 请分析错误原因并调整参数或改用替代工具，切勿原样重试。`
      }
    }

    // 3. Detect SWE-agent ACI Syntax Linter warnings after code edits
    if (out.includes('ACI Linter 语法预检告警')) {
      return {
        updatedValueScore: 0.35,
        shouldPrune: false,
        reflexionLesson: `[Reflexion 元反思自愈 · ACI 语法阻断]: 刚才的修改引入了未闭合括号或语法错误 -> 修正处方: 请立即在下一步调用 edit_file 修复告警指出的行号，严禁带着破损语法继续其他任务！`
      }
    }

    // 4. Detect non-zero exit code or command failure in run_bash
    if (toolCall.name === 'run_bash' && (out.includes('Exit Code: 1') || out.includes('Exit Code: 127') || out.includes('command not found'))) {
      return {
        updatedValueScore: 0.32,
        shouldPrune: callCount >= 2,
        reflexionLesson: `[Reflexion 元反思自愈]: 终端命令执行返回非零状态 (${actionSignature.slice(0, 80)}) -> 修正处方: 若为文档/代码读取请直接使用内置 read_file (已原生支持 PDF/Word/Excel) 或 inspect_code_symbols，避免盲目依赖外部命令。`
      }
    }

    // 5. High-value state transition
    return {
      updatedValueScore: 0.94,
      shouldPrune: false
    }
  }

  private buildOpenAIMessages(
    workspaceDir: string,
    permissionMode: AgentPermissionMode,
    userQuery: string,
    recalledMemories: RecalledMemoryItem[],
    modelName: string,
    currentAssistantMsgId?: string,
    interruptedReasoningHint?: string,
    convergenceHint?: string,
    workingScratchpad?: string
  ): OpenAIMessagePayload[] {
    const enableVision = this.supportsVisionImageUrl(modelName)

    // Prefix-Preserved KV Cache Alignment (Prompt-Cooperative KV Cache Reuse):
    // The base systemPrompt at payload[0] stays 100% byte-identical across ALL turns in the session.
    // Dynamic per-turn memories and query-specific skills are isolated to the active user message.
    let systemPrompt = SystemPromptBuilder.build(
      workspaceDir,
      permissionMode,
      {
        mcpBlock: this.mcpManager ? this.mcpManager.buildPromptInjection() : undefined
      },
      { includePerTurnDynamicBlocks: false }
    )

    if (interruptedReasoningHint) {
      systemPrompt += `\n\n[上下文先验·上一轮被中止思考概要]:\n${interruptedReasoningHint.slice(0, 1800)}\n(注意：用户此前已在思考阶段中止并显式指令「继续输出」。请直接承接上述思考脉络，无需进行漫长重新思考，立即输出结构化、详尽的最终回答与代码解决方案！)`
    }

    const payload: OpenAIMessagePayload[] = [
      {
        role: 'system',
        content: systemPrompt
      }
    ]

    const turnDynamicContext = SystemPromptBuilder.buildTurnDynamicContext({
      recalledMemoriesBlock: this.memoryEngine
        ? this.memoryEngine.formatRecalledForPrompt(recalledMemories)
        : undefined,
      skillsBlock: this.skillManager
        ? this.skillManager.buildPromptInjection(userQuery)
        : undefined
    })

    // Find latest user message to attach turnDynamicContext and identify active turn boundary
    let latestUserIdx = -1
    let latestUserMsgId: string | null = null
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this.messages[i].role === 'user') {
        latestUserIdx = i
        latestUserMsgId = this.messages[i].id
        break
      }
    }
    const supportsIntraTurnReasoning = /deepseek|reasoner/i.test(modelName)

    for (let msgIdx = 0; msgIdx < this.messages.length; msgIdx++) {
      const msg = this.messages[msgIdx]
      // Exclude placeholder currently being generated in this turn
      if (currentAssistantMsgId && msg.id === currentAssistantMsgId) continue

      if (msg.role === 'user') {
        const formatted = this.formatMessageWithAttachments(msg, enableVision)
        if (msg.id === latestUserMsgId && turnDynamicContext) {
          if (typeof formatted === 'string') {
            payload.push({
              role: 'user',
              content: `${formatted}\n\n[本轮先验知识与技能上下文]:\n${turnDynamicContext}`
            })
          } else if (Array.isArray(formatted)) {
            const parts: OpenAIMessageContentPart[] = [...formatted]
            if (parts.length > 0 && parts[0].type === 'text') {
              parts[0] = {
                type: 'text',
                text: `${parts[0].text}\n\n[本轮先验知识与技能上下文]:\n${turnDynamicContext}`
              }
            } else {
              parts.push({
                type: 'text',
                text: `[本轮先验知识与技能上下文]:\n${turnDynamicContext}`
              })
            }
            payload.push({ role: 'user', content: parts })
          } else {
            payload.push({ role: 'user', content: formatted })
          }
        } else {
          payload.push({
            role: 'user',
            content: formatted
          })
        }
      } else if (msg.role === 'assistant') {
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          const includeReasoning =
            supportsIntraTurnReasoning &&
            msgIdx > latestUserIdx &&
            Boolean(msg.reasoningContent?.trim())
          payload.push({
            role: 'assistant',
            content: msg.content || null,
            ...(includeReasoning ? { reasoning_content: msg.reasoningContent } : {}),
            tool_calls: msg.toolCalls.map((tc) => ({
              id: tc.id,
              type: 'function',
              function: {
                name: tc.name,
                arguments: tc.argumentsJson || '{}'
              }
            }))
          })
        } else {
          const effectiveContent =
            msg.content?.trim() ||
            (msg.interrupted
              ? '[思考过程已在中断处固化，等待用户继续推进输出]'
              : '')
          if (effectiveContent) {
            payload.push({ role: 'assistant', content: effectiveContent })
          }
        }
      } else if (msg.role === 'tool' && msg.toolCallId) {
        payload.push({
          role: 'tool',
          tool_call_id: msg.toolCallId,
          name: msg.toolName,
          content: msg.content
        })
      }
    }

    // Attach Dynamic Working Scratchpad & Convergence Hint strictly at the tail message
    // so prefix tokens (0..N-1) remain byte-for-byte identical across intra-turn tool steps!
    const tailDynamicBlock = [workingScratchpad, convergenceHint].filter(Boolean).join('\n\n')
    if (tailDynamicBlock && payload.length > 1) {
      const lastItem = payload[payload.length - 1]
      if (lastItem.role === 'tool' && typeof lastItem.content === 'string') {
        payload[payload.length - 1] = {
          ...lastItem,
          content: `${lastItem.content}\n\n${tailDynamicBlock}`
        }
      } else if (lastItem.role === 'user') {
        if (typeof lastItem.content === 'string') {
          payload[payload.length - 1] = {
            ...lastItem,
            content: `${lastItem.content}\n\n${tailDynamicBlock}`
          }
        } else if (Array.isArray(lastItem.content)) {
          const parts = [...lastItem.content]
          parts.push({ type: 'text', text: tailDynamicBlock })
          payload[payload.length - 1] = {
            ...lastItem,
            content: parts
          }
        }
      }
    }

    return payload
  }

  private createStreamDeltaHandler(
    targetMsg: ChatMessage,
    turnStart: number,
    getFirstThinkingAt: () => number | null,
    setFirstThinkingAt: (t: number) => void,
    getReasoningPrefix?: () => string
  ) {
    return (delta: {
      content?: string
      reasoning?: string
      toolCalling?: boolean
      toolArgsDelta?: string
      usageCompletionTokens?: number
    }): void => {
      if (this.abortController?.signal.aborted || targetMsg.interrupted) {
        return
      }
      const wasThinkingStreaming = Boolean(targetMsg.isThinkingStreaming)
      let emittedReasoning = delta.reasoning

      if (delta.reasoning) {
        if (!getFirstThinkingAt()) setFirstThinkingAt(Date.now())
        const prefix = getReasoningPrefix ? getReasoningPrefix() : ''
        emittedReasoning = prefix ? prefix + delta.reasoning : delta.reasoning
        targetMsg.reasoningContent = (targetMsg.reasoningContent || '') + emittedReasoning
        targetMsg.isThinkingStreaming =
          !targetMsg.content && !(targetMsg.toolCalls && targetMsg.toolCalls.length > 0)
      }

      if (delta.content) {
        if (targetMsg.isThinkingStreaming) {
          targetMsg.isThinkingStreaming = false
          targetMsg.thinkingDurationMs = Math.max(
            200,
            Date.now() - (getFirstThinkingAt() || turnStart)
          )
        }
        targetMsg.content += delta.content
      }

      if (delta.toolCalling && targetMsg.isThinkingStreaming) {
        targetMsg.isThinkingStreaming = false
        targetMsg.thinkingDurationMs = Math.max(
          200,
          Date.now() - (getFirstThinkingAt() || turnStart)
        )
      }

      const deltaText =
        (emittedReasoning || '') + (delta.content || '') + (delta.toolArgsDelta || '')
      const outputTokenDelta = deltaText ? this.compactPipeline.estimateTokens(deltaText) : 0

      this.emitUpdate({
        type: 'streaming_delta',
        streamingMessageId: targetMsg.id,
        contentDelta: delta.content,
        reasoningDelta: emittedReasoning,
        thinkingFinished: wasThinkingStreaming && !targetMsg.isThinkingStreaming,
        thinkingDurationMs: targetMsg.thinkingDurationMs,
        toolCalling: delta.toolCalling,
        ...(outputTokenDelta > 0 ? { outputTokenDelta } : {}),
        ...(delta.usageCompletionTokens !== undefined
          ? { usageOutputTokens: delta.usageCompletionTokens }
          : {})
      })
    }
  }

  private setBusy(busy: boolean): void {
    this.isBusy = busy
    this.busyStartedAt = busy ? this.busyStartedAt || Date.now() : null
    this.emitUpdate({ type: 'agent_status', isBusy: busy })
  }

  private emitFullState(): void {
    this.emitUpdate({
      type: 'messages_updated',
      messages: this.getMessages(),
      tokenStats: this.getTokenStats()
    })
  }
}
