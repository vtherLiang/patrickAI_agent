import React from 'react'
import { AlertTriangle, RotateCcw, Plus } from 'lucide-react'
import { useAppStore } from '../store/useAppStore'

interface AppErrorBoundaryState {
  hasError: boolean
  errorMessage: string
}

/**
 * Root-level ErrorBoundary preventing unhandled React render exceptions
 * from turning the entire Electron window into a blank white screen.
 */
export class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  AppErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props)
    this.state = { hasError: false, errorMessage: '' }
  }

  static getDerivedStateFromError(error: unknown): AppErrorBoundaryState {
    const msg = error instanceof Error ? error.message : String(error || '未知渲染错误')
    return { hasError: true, errorMessage: msg }
  }

  componentDidCatch(error: unknown, errorInfo: React.ErrorInfo): void {
    console.error('[AppErrorBoundary] Caught render exception:', error, errorInfo)
  }

  private handleRetry = (): void => {
    this.setState({ hasError: false, errorMessage: '' })
  }

  private handleResetToNewThread = async (): Promise<void> => {
    try {
      await useAppStore.getState().createNewThread()
    } catch {
      // ignore
    }
    this.setState({ hasError: false, errorMessage: '' })
  }

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children
    }

    return (
      <div className="h-screen w-screen flex items-center justify-center bg-[#F5F5F7] text-[#1d1d1f] p-6 select-text">
        <div className="max-w-md w-full rounded-3xl bg-white border border-black/[0.08] shadow-xl p-6 space-y-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-[#FF9500]/15 flex items-center justify-center shrink-0">
              <AlertTriangle className="w-5 h-5 text-[#D97706]" />
            </div>
            <div>
              <h2 className="text-[15px] font-semibold text-[#1d1d1f]">界面渲染遇到异常</h2>
              <p className="text-[12px] text-[#6e6e73]">
                已自动拦截白屏崩溃，您的历史会话与后台任务均安全保留
              </p>
            </div>
          </div>

          {this.state.errorMessage && (
            <pre className="p-3 rounded-2xl bg-[#F5F5F7] border border-black/[0.06] text-[11px] text-[#6e6e73] font-mono whitespace-pre-wrap break-words max-h-36 overflow-y-auto">
              {this.state.errorMessage}
            </pre>
          )}

          <div className="flex items-center justify-end gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => void this.handleResetToNewThread()}
              className="px-3.5 py-2 rounded-xl border border-black/[0.1] hover:bg-black/[0.04] text-[12px] font-medium text-[#1d1d1f] inline-flex items-center gap-1.5 transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>新建空白会话恢复</span>
            </button>
            <button
              type="button"
              onClick={this.handleRetry}
              className="px-4 py-2 rounded-xl bg-[#0071e3] hover:bg-[#0077ED] text-white text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors shadow-sm"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>立即重试渲染</span>
            </button>
          </div>
        </div>
      </div>
    )
  }
}

interface MessageTurnErrorBoundaryProps {
  turnId: string
  rawFallbackText?: string
  children: React.ReactNode
}

interface MessageTurnErrorBoundaryState {
  hasError: boolean
  showRaw: boolean
  errorMessage: string
}

/**
 * Fine-grained per-turn ErrorBoundary so malformed Markdown / KaTeX / tool payloads
 * in one message degrade gracefully inline without crashing the rest of the chat.
 */
export class MessageTurnErrorBoundary extends React.Component<
  MessageTurnErrorBoundaryProps,
  MessageTurnErrorBoundaryState
> {
  constructor(props: MessageTurnErrorBoundaryProps) {
    super(props)
    this.state = { hasError: false, showRaw: false, errorMessage: '' }
  }

  static getDerivedStateFromError(error: unknown): Partial<MessageTurnErrorBoundaryState> {
    const msg = error instanceof Error ? error.message : String(error || '渲染异常')
    return { hasError: true, errorMessage: msg }
  }

  componentDidUpdate(prevProps: MessageTurnErrorBoundaryProps): void {
    if (prevProps.turnId !== this.props.turnId && this.state.hasError) {
      this.setState({ hasError: false, showRaw: false, errorMessage: '' })
    }
  }

  componentDidCatch(error: unknown, errorInfo: React.ErrorInfo): void {
    console.warn('[MessageTurnErrorBoundary] Isolated turn render error:', error, errorInfo)
  }

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children
    }

    return (
      <div className="rounded-2xl border border-[#FF9500]/30 bg-[#FF9500]/[0.06] px-4 py-3 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[12px] text-[#9A5B00] font-medium">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>该条消息格式化渲染异常（已隔离保护，不影响当前对话）</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {this.props.rawFallbackText && (
              <button
                type="button"
                onClick={() => this.setState((s) => ({ showRaw: !s.showRaw }))}
                className="px-2 py-0.5 rounded-lg bg-white/80 border border-black/[0.08] text-[11px] text-[#1d1d1f] hover:bg-white transition-colors"
              >
                {this.state.showRaw ? '收起原文' : '查看纯文本'}
              </button>
            )}
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, errorMessage: '' })}
              className="px-2 py-0.5 rounded-lg bg-white/80 border border-black/[0.08] text-[11px] text-[#0071e3] hover:bg-white transition-colors"
            >
              重试
            </button>
          </div>
        </div>
        {this.state.showRaw && this.props.rawFallbackText && (
          <pre className="p-2.5 rounded-xl bg-white/90 border border-black/[0.06] text-[12px] text-[#1d1d1f] font-mono whitespace-pre-wrap break-words max-h-80 overflow-y-auto select-text">
            {this.props.rawFallbackText}
          </pre>
        )}
      </div>
    )
  }
}
