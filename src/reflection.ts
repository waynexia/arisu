import type {
  ArisuConfig,
  PluginContext,
  TaskRecord,
  TurnInfo,
} from './types.js'
import type { Logger } from './logger.js'
import type { StateStore } from './state.js'
import type { SessionManager } from './sessions.js'
import { buildReflectionSummary } from './prompts.js'
import { errorMessage, randomId, truncate } from './util.js'

interface ReflectionJob {
  kind: 'main' | 'task'
  sourceSessionId: string
  summary: string
  label: string
}

export interface ReflectionManagerHost {
  ctx: PluginContext
  config: ArisuConfig
  state: StateStore
  logger: Logger
  sessions: SessionManager
  lifetime: AbortSignal
}

function localDayKey(timeZone: string, now = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
  } catch {
    return now.toISOString().slice(0, 10)
  }
}

export class ReflectionManager {
  private readonly queue: ReflectionJob[] = []
  private running = false
  private stopped = false
  private readonly waiters = new Map<string, { resolve: () => void; timer: NodeJS.Timeout }>()

  constructor(private readonly host: ReflectionManagerHost) {}

  private resetDayIfNeeded(): void {
    const key = localDayKey(this.host.config.timeZone)
    if (this.host.state.data.reflection.dayKey !== key) {
      this.host.state.mutate(data => {
        data.reflection.dayKey = key
        data.reflection.countToday = 0
      })
    }
  }

  private canEnqueue(sourceSessionId: string): boolean {
    const exp = this.host.config.experience
    if (!exp.reflect || exp.maxReflectionsPerDay <= 0) return false
    if (this.queue.length >= 10) return false
    this.resetDayIfNeeded()
    if (this.host.state.data.reflection.countToday >= exp.maxReflectionsPerDay) return false
    const last = this.host.state.data.reflection.lastAtBySession[sourceSessionId] ?? 0
    if (last && Date.now() - last < exp.reflectionCooldownMinutes * 60_000) return false
    return true
  }

  private enqueue(job: ReflectionJob): void {
    if (this.stopped) return
    if (!this.canEnqueue(job.sourceSessionId)) return
    this.resetDayIfNeeded()
    const now = Date.now()
    this.host.state.mutate(data => {
      data.reflection.lastAtBySession[job.sourceSessionId] = now
      data.reflection.countToday += 1
    })
    void this.host.state.save().catch(() => {})
    this.queue.push(job)
    void this.drain()
  }

  maybeAfterMainTurn(turn: TurnInfo): void {
    const exp = this.host.config.experience
    if (!exp.reflect) return
    if (turn.correctionDetected) {
      this.host.logger.appendJsonl('corrections.jsonl', {
        sessionId: turn.sessionId,
        turn: turn.turn,
        userTexts: turn.userTexts.map(text => truncate(text, 1000)),
        assistantReply: truncate(turn.finalText, 1500),
      })
    }
    if (!turn.correctionDetected && turn.toolCalls < exp.reflectAfterToolCalls) return
    if (!turn.correctionDetected && !turn.finalText.trim() && turn.toolCalls === 0) return
    const summary = buildReflectionSummary({
      scope: 'main',
      userTexts: turn.userTexts,
      assistantTexts: turn.assistantTexts,
      toolNames: turn.toolNames,
      correction: turn.correctionDetected,
      finalText: turn.finalText,
    })
    this.enqueue({
      kind: 'main',
      sourceSessionId: turn.sessionId,
      summary,
      label: turn.correctionDetected ? '用户纠正复盘' : '主会话经验复盘',
    })
  }

  maybeAfterTaskTurn(task: TaskRecord, turn: TurnInfo): void {
    const exp = this.host.config.experience
    if (!exp.reflect) return
    if (task.kind !== 'one-off') return
    if (turn.toolCalls < exp.reflectAfterToolCalls) return
    const summary = buildReflectionSummary({
      scope: 'task',
      userTexts: turn.userTexts,
      assistantTexts: turn.assistantTexts,
      toolNames: turn.toolNames,
      correction: false,
      task,
      finalText: turn.finalText,
    })
    this.enqueue({
      kind: 'task',
      sourceSessionId: turn.sessionId,
      summary,
      label: `任务复盘：${task.title}`,
    })
  }

  private async drain(): Promise<void> {
    if (this.running || this.stopped) return
    this.running = true
    while (!this.stopped && this.queue.length > 0) {
      const job = this.queue.shift()!
      try {
        await this.runJob(job)
      } catch (error) {
        this.host.logger.error(`复盘任务失败（${job.label}）`, error)
      }
    }
    this.running = false
  }

  private async runJob(job: ReflectionJob): Promise<void> {
    const sessionId = randomId('arisu-reflect-')
    const title = `Arisu · ${job.label}`
    this.host.state.mutate(data => {
      data.internalSessions[sessionId] = {
        role: 'reflection',
        title,
        createdAt: Date.now(),
        parentSessionId: job.sourceSessionId,
      }
    })
    await this.host.state.save()
    let completed = false
    let finalText = ''
    try {
      await this.host.sessions.ensureSession({
        sessionId,
        preset: 'arisu-task',
        title,
        retries: 3,
      })
      const donePromise = new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          this.waiters.delete(sessionId)
          resolve()
        }, 10 * 60_000)
        if (typeof timer.unref === 'function') timer.unref()
        this.waiters.set(sessionId, { resolve, timer })
      })
      const prompt = `请根据下面的工作记录决定是否更新 Arisu 的经验（记忆或技能）。\n\n${job.summary}`
      await this.host.sessions.sendPrompt(sessionId, `arisu:reflect:${sessionId}`, prompt, 'queue')
      await donePromise
      completed = true
      finalText = this.lastFinalText.get(sessionId) ?? ''
    } finally {
      this.lastFinalText.delete(sessionId)
      const waiter = this.waiters.get(sessionId)
      if (waiter) {
        clearTimeout(waiter.timer)
        this.waiters.delete(sessionId)
      }
      if (this.host.config.experience.archiveReflectionSessions) {
        try {
          await this.host.ctx.workspaceRegistry.archiveSession?.(sessionId)
        } catch (error) {
          this.host.logger.warn(`归档复盘会话 ${sessionId} 失败：${errorMessage(error)}`)
        }
      }
      this.host.state.mutate(data => { delete data.internalSessions[sessionId] })
      await this.host.state.save().catch(() => {})
      this.host.logger.appendJsonl('reflections.jsonl', {
        kind: job.kind,
        sourceSessionId: job.sourceSessionId,
        sessionId,
        label: job.label,
        completed,
        finalText: truncate(finalText, 2000),
      })
      this.host.logger.info(`复盘完成：${job.label}（session=${sessionId}）`)
    }
  }

  private readonly lastFinalText = new Map<string, string>()

  handleInternalTurnEnd(role: 'reflection' | 'curator', turn: TurnInfo): void {
    if (role === 'reflection') {
      this.lastFinalText.set(turn.sessionId, turn.finalText)
      const waiter = this.waiters.get(turn.sessionId)
      if (waiter) {
        clearTimeout(waiter.timer)
        this.waiters.delete(turn.sessionId)
        waiter.resolve()
      }
      return
    }
    this.host.logger.appendJsonl('curator.jsonl', {
      sessionId: turn.sessionId,
      turn: turn.turn,
      toolCalls: turn.toolCalls,
      finalText: truncate(turn.finalText, 2000),
    })
    this.host.logger.info(`经验库整理回合完成：session=${turn.sessionId}`)
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.queue.length = 0
    for (const [sessionId, waiter] of this.waiters) {
      clearTimeout(waiter.timer)
      waiter.resolve()
      this.waiters.delete(sessionId)
    }
  }

  queueLength(): number {
    return this.queue.length
  }

  isRunning(): boolean {
    return this.running
  }
}
