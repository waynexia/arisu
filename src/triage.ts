import type { ArisuConfig, OffloadAnchor, TaskRecord, TurnInfo } from './types.js'
import type { Logger } from './logger.js'
import type { StateStore } from './state.js'
import type { SessionManager } from './sessions.js'
import type { TaskManager } from './tasks.js'
import { buildMainTriagePrompt } from './prompts.js'
import { tokenize } from './routing.js'
import { errorMessage, randomId, truncate } from './util.js'

export interface MainTriageHost {
  config: ArisuConfig
  state: StateStore
  logger: Logger
  sessions: SessionManager
  tasks: TaskManager
  archiveSession?(sessionId: string): Promise<void>
  cancelSession?(sessionId: string): Promise<void>
}

export interface TriageCandidate {
  anchor: OffloadAnchor
  task: TaskRecord
}

export interface TriageRoute {
  anchor: OffloadAnchor
  task: TaskRecord
  confidence: number
}

export type TriageDecision =
  | { target: 'main'; confidence: number; rawTarget?: string }
  | { target: 'offload'; anchor: OffloadAnchor; confidence: number; rawTarget?: string }

interface TriageWaiter {
  resolve(turn: TurnInfo | undefined): void
  timer: NodeJS.Timeout
}

/**
 * Tiny, tool-less DSH session whose only job is to decide whether an incoming
 * main-bound message continues one of the recorded offload anchors. It is
 * deliberately outside the main session: a confident hit never reaches main.
 */
export class MainTriage {
  private readonly waiters = new Map<string, TriageWaiter>()
  private stopped = false

  constructor(private readonly host: MainTriageHost) {}

  private log(record: Record<string, unknown>): void {
    this.host.logger.appendJsonl('routing.jsonl', { type: 'triage', ...record })
  }

  private candidatesFor(messageText: string): TriageCandidate[] {
    const messageTokens = new Set(tokenize(messageText))
    const candidates: Array<TriageCandidate & { overlap: number }> = []
    for (const anchor of this.host.state.data.routing.offloads) {
      const task = this.host.tasks.get(anchor.taskId)
      if (!task) continue
      if (task.status === 'cancelled') continue
      if (task.status === 'archived' && task.archivedReason !== 'expired') continue
      if (!task.sessionId) continue
      if (!anchor.userText && !anchor.assistantText) continue
      const haystack = new Set(tokenize(`${task.title}\n${task.keywords?.join(' ') ?? ''}\n${anchor.userText}\n${anchor.assistantText ?? ''}`))
      let overlap = 0
      for (const token of messageTokens) if (haystack.has(token)) overlap += 1
      candidates.push({ anchor, task, overlap })
    }
    candidates.sort((a, b) => {
      if ((a.overlap > 0) !== (b.overlap > 0)) return b.overlap > 0 ? 1 : -1
      if (a.overlap !== b.overlap) return b.overlap - a.overlap
      return b.anchor.at - a.anchor.at
    })
    const max = Math.max(1, this.host.config.routing.mainTriageMaxAnchors)
    return candidates.slice(0, max).map(({ anchor, task }) => ({ anchor, task }))
  }

  async route(messageText: string): Promise<TriageRoute | undefined> {
    if (this.stopped || !this.host.config.routing.mainTriage) return undefined
    const candidates = this.candidatesFor(messageText)
    if (candidates.length === 0) return undefined
    const startedAt = Date.now()
    const prompt = buildMainTriagePrompt({ message: messageText, candidates })
    let output: string
    try {
      output = await this.runRouterSession(prompt)
    } catch (error) {
      this.log({
        decision: 'fallback',
        reason: `error: ${errorMessage(error)}`,
        candidates: candidates.length,
        durationMs: Date.now() - startedAt,
        message: truncate(messageText, 200),
      })
      this.host.logger.warn(`主会话入口续问路由失败，回退主会话：${errorMessage(error)}`)
      return undefined
    }
    const decision = parseTriageDecision(output, candidates)
    const threshold = this.host.config.routing.mainTriageMinConfidence
    if (decision.target !== 'offload') {
      this.log({
        decision: 'main',
        confidence: decision.confidence,
        candidates: candidates.length,
        durationMs: Date.now() - startedAt,
        message: truncate(messageText, 200),
        ...(decision.rawTarget ? { rawTarget: decision.rawTarget } : {}),
      })
      return undefined
    }
    if (decision.confidence < threshold) {
      this.log({
        decision: 'main',
        reason: `confidence ${decision.confidence.toFixed(2)} < ${threshold}`,
        confidence: decision.confidence,
        offloadId: decision.anchor.id,
        candidates: candidates.length,
        durationMs: Date.now() - startedAt,
        message: truncate(messageText, 200),
      })
      return undefined
    }
    // Re-load the task: the classifier is an extra model round-trip and the
    // topic may have been archived while it was running.
    const task = this.host.tasks.get(decision.anchor.taskId)
    if (!task || task.status === 'cancelled' || (task.status === 'archived' && task.archivedReason !== 'expired')) {
      this.log({
        decision: 'main',
        reason: 'target-unavailable',
        offloadId: decision.anchor.id,
        candidates: candidates.length,
        durationMs: Date.now() - startedAt,
        message: truncate(messageText, 200),
      })
      return undefined
    }
    this.log({
      decision: 'offload',
      offloadId: decision.anchor.id,
      topicId: task.id,
      confidence: decision.confidence,
      candidates: candidates.length,
      durationMs: Date.now() - startedAt,
      message: truncate(messageText, 200),
    })
    return { anchor: decision.anchor, task, confidence: decision.confidence }
  }

  private async runRouterSession(prompt: string): Promise<string> {
    if (this.stopped) throw new Error('triage stopped')
    let sessionId: string | undefined
    let timedOut = false
    try {
      const title = 'Arisu · 主会话续问路由'
      const ensured = await this.host.sessions.ensureSession({
        preset: 'arisu-task',
        title,
        retries: 2,
        onCreated: async (createdSessionId) => {
          this.host.state.mutate(data => {
            data.internalSessions[createdSessionId] = {
              role: 'router',
              title,
              createdAt: Date.now(),
            }
          })
          await this.host.state.save().catch(() => {})
        },
      })
      sessionId = ensured.sessionId
      const timeoutMs = Math.max(1000, this.host.config.routing.mainTriageTimeoutSeconds * 1000)
      const done = new Promise<TurnInfo | undefined>(resolve => {
        const timer = setTimeout(() => {
          timedOut = true
          this.waiters.delete(sessionId!)
          resolve(undefined)
        }, timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
        this.waiters.set(sessionId!, { resolve, timer })
      })
      try {
        await this.host.sessions.sendPrompt(sessionId, `arisu:triage:${randomId()}`, prompt, 'queue')
      } catch (error) {
        const waiter = this.waiters.get(sessionId)
        if (waiter) {
          clearTimeout(waiter.timer)
          this.waiters.delete(sessionId)
        }
        throw error
      }
      const turn = await done
      if (timedOut) {
        try {
          await this.host.cancelSession?.(sessionId)
        } catch {
          // best effort
        }
        throw new Error(`路由判定超时（${Math.round(timeoutMs / 1000)}s）`)
      }
      return turn?.finalText ?? ''
    } finally {
      if (sessionId) {
        const waiter = this.waiters.get(sessionId)
        if (waiter) {
          clearTimeout(waiter.timer)
          this.waiters.delete(sessionId)
        }
        this.host.state.mutate(data => {
          if (data.internalSessions[sessionId!]?.role === 'router') delete data.internalSessions[sessionId!]
        })
        await this.host.state.save().catch(() => {})
        if (this.host.config.experience.archiveReflectionSessions) {
          try {
            await this.host.archiveSession?.(sessionId)
          } catch (error) {
            this.host.logger.warn(`归档路由判定会话 ${sessionId} 失败：${errorMessage(error)}`)
          }
        }
      }
    }
  }

  handleTurnEnd(turn: TurnInfo): void {
    if (turn.role !== 'router') return
    const waiter = this.waiters.get(turn.sessionId)
    if (!waiter) return
    clearTimeout(waiter.timer)
    this.waiters.delete(turn.sessionId)
    waiter.resolve(turn)
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const [sessionId, waiter] of this.waiters) {
      clearTimeout(waiter.timer)
      this.waiters.delete(sessionId)
      waiter.resolve(undefined)
      try {
        await this.host.cancelSession?.(sessionId)
      } catch {
        // best effort
      }
    }
  }
}

function extractJsonObject(text: string): Record<string, any> | undefined {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return undefined
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const source = fenced?.[1] ?? trimmed
  const start = source.indexOf('{')
  const end = source.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const value = JSON.parse(source.slice(start, end + 1))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Parse the tiny router session's JSON. Malformed output, unknown ids and
 * "main" all safely mean "keep going to main".
 */
export function parseTriageDecision(
  output: string,
  candidates: readonly TriageCandidate[],
): TriageDecision {
  const parsed = extractJsonObject(output)
  if (!parsed) return { target: 'main', confidence: 0 }
  let raw: unknown = parsed.target ?? parsed.decision ?? parsed.offload_id ?? parsed.offloadId ?? parsed.anchor_id
  if (raw && typeof raw === 'object') {
    const nested = raw as Record<string, unknown>
    raw = nested.offload_id ?? nested.offloadId ?? nested.anchor_id ?? nested.id
  }
  const rawTarget = typeof raw === 'string' ? raw.trim() : ''
  let confidence = Number(parsed.confidence ?? parsed.score ?? 0)
  if (!Number.isFinite(confidence)) confidence = 0
  if (confidence > 1) confidence = confidence <= 100 ? confidence / 100 : 1
  confidence = Math.max(0, Math.min(1, confidence))
  if (!rawTarget || /^(main|none|null|false|主会话|无)$/i.test(rawTarget)) {
    return { target: 'main', confidence, ...(rawTarget ? { rawTarget } : {}) }
  }
  const id = rawTarget.replace(/^offload(?:\s*[_:：-]\s*(?:id\s*[_:：-]\s*)?|\s+id\s*[_:：-]\s*|\s+)/i, '').trim()
  const match = candidates.find(candidate =>
    candidate.anchor.id === id || candidate.anchor.taskId === id || candidate.anchor.sessionId === id)
  if (!match) return { target: 'main', confidence: 0, rawTarget }
  return { target: 'offload', anchor: match.anchor, confidence, rawTarget }
}
