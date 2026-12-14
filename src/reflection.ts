import type {
  ArisuConfig,
  PluginContext,
  TaskRecord,
  TurnInfo,
} from './types.js'
import type { Logger } from './logger.js'
import type { StateStore } from './state.js'
import type { SessionManager } from './sessions.js'
import {
  buildAssemblerPrompt,
  buildIdleReflectionPrompt,
  buildReflectionSummary,
} from './prompts.js'
import { errorMessage, truncate } from './util.js'

interface BaseJob {
  sourceSessionId: string
  label: string
  prompt: string
  taskId?: string
  parentSessionId?: string
  summary?: string
}

interface ReflectionJob extends BaseJob {
  kind: 'main' | 'task' | 'idle-topic' | 'idle-main'
}

export interface ReflectionManagerHost {
  ctx: PluginContext
  config: ArisuConfig
  state: StateStore
  logger: Logger
  sessions: SessionManager
  lifetime: AbortSignal
}

interface InternalSessionResult {
  sessionId: string
  finalText: string
  completed: boolean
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
  private readonly lastFinalText = new Map<string, string>()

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
      prompt: `请根据下面的工作记录决定是否更新 Arisu 的经验（记忆或技能）。\n\n${summary}`,
      label: turn.correctionDetected ? '用户纠正复盘' : '主会话经验复盘',
    })
  }

  maybeAfterTaskTurn(task: TaskRecord, turn: TurnInfo): void {
    const exp = this.host.config.experience
    if (!exp.reflect) return
    if (task.kind === 'topic') {
      if (!turn.correctionDetected && turn.toolCalls < exp.reflectAfterToolCalls) return
    } else {
      if (task.kind !== 'one-off') return
      if (turn.toolCalls < exp.reflectAfterToolCalls) return
    }
    const summary = buildReflectionSummary({
      scope: task.kind === 'topic' ? 'topic' : 'task',
      userTexts: turn.userTexts,
      assistantTexts: turn.assistantTexts,
      toolNames: turn.toolNames,
      correction: turn.correctionDetected,
      task,
      finalText: turn.finalText,
    })
    this.enqueue({
      kind: 'task',
      sourceSessionId: turn.sessionId,
      summary,
      prompt: `请根据下面的工作记录决定是否更新 Arisu 的经验（记忆或技能）。\n\n${summary}`,
      label: `${task.kind === 'topic' ? '话题' : '任务'}复盘：${task.title}`,
    })
  }

  /** Enqueue the 6-hour-idle self-summary / self-improvement action for a topic or main session. */
  enqueueIdleReflection(input: {
    scope: 'topic' | 'main'
    sourceSessionId: string
    title: string
    context: string
    taskId?: string
  }): boolean {
    if (this.stopped) return false
    if (!this.canEnqueue(input.sourceSessionId)) return false
    const idleHours = this.host.config.lifecycle.idleHours
    const prompt = buildIdleReflectionPrompt({
      scope: input.scope,
      title: input.title,
      context: input.context,
      idleHours,
    })
    this.resetDayIfNeeded()
    const now = Date.now()
    this.host.state.mutate(data => {
      data.reflection.lastAtBySession[input.sourceSessionId] = now
      data.reflection.countToday += 1
    })
    void this.host.state.save().catch(() => {})
    this.queue.push({
      kind: input.scope === 'topic' ? 'idle-topic' : 'idle-main',
      sourceSessionId: input.sourceSessionId,
      prompt,
      label: input.scope === 'topic' ? `话题空闲总结：${input.title}` : '主会话空闲总结',
      ...(input.taskId ? { taskId: input.taskId } : {}),
    })
    void this.drain()
    return true
  }

  /**
   * Run a dedicated internal session that assembles a concise handoff summary for
   * a switched main session. Returns the assembled text.
   */
  async assembleMainContext(input: {
    reason: string
    fromSessionId: string
    toSessionId: string
    transcript: string
    topicsText: string
  }): Promise<string> {
    const prompt = buildAssemblerPrompt(input)
    const result = await this.runInternalSession({
      role: 'assembler',
      title: 'Arisu · 主会话交接拼装',
      parentSessionId: input.fromSessionId,
      prompt,
      requestPrefix: 'arisu:assembler',
    })
    return result.finalText
  }

  private async createInternalSession(
    role: 'reflection' | 'assembler',
    title: string,
    parentSessionId?: string,
  ): Promise<string> {
    const ensured = await this.host.sessions.ensureSession({
      preset: 'arisu-task',
      title,
      retries: 3,
      onCreated: async (createdSessionId) => {
        this.host.state.mutate(data => {
          data.internalSessions[createdSessionId] = {
            role,
            title,
            createdAt: Date.now(),
            ...(parentSessionId ? { parentSessionId } : {}),
          }
        })
        await this.host.state.save()
      },
    })
    return ensured.sessionId
  }

  private async runInternalSession(options: {
    role: 'reflection' | 'assembler'
    title: string
    parentSessionId?: string
    prompt: string
    requestPrefix: string
  }): Promise<InternalSessionResult> {
    let sessionId: string | undefined
    let completed = false
    let finalText = ''
    try {
      sessionId = await this.createInternalSession(options.role, options.title, options.parentSessionId)
      const donePromise = new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          if (sessionId) this.waiters.delete(sessionId)
          resolve()
        }, 10 * 60_000)
        if (typeof timer.unref === 'function') timer.unref()
        this.waiters.set(sessionId!, { resolve, timer })
      })
      await this.host.sessions.sendPrompt(sessionId, `${options.requestPrefix}:${sessionId}`, options.prompt, 'queue')
      await donePromise
      completed = true
      finalText = this.lastFinalText.get(sessionId) ?? ''
      return { sessionId, finalText, completed }
    } finally {
      if (sessionId) {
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
            this.host.logger.warn(`归档内部会话 ${sessionId} 失败：${errorMessage(error)}`)
          }
        }
        this.host.state.mutate(data => { delete data.internalSessions[sessionId!] })
        await this.host.state.save().catch(() => {})
      }
    }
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
    let sessionId: string | undefined
    let finalText = ''
    let completed = false
    try {
      const result = await this.runInternalSession({
        role: 'reflection',
        title: `Arisu · ${job.label}`,
        parentSessionId: job.sourceSessionId,
        prompt: job.prompt,
        requestPrefix: 'arisu:reflect',
      })
      sessionId = result.sessionId
      finalText = result.finalText
      completed = result.completed
      if (finalText.trim()) {
        if (job.kind === 'idle-topic' && job.taskId) {
          this.host.state.mutate(data => {
            const task = data.tasks[job.taskId!]
            if (task) {
              task.summary = truncate(finalText.trim(), 2000)
              task.updatedAt = Date.now()
            }
          })
          await this.host.state.save().catch(() => {})
        } else if (job.kind === 'idle-main') {
          this.host.state.mutate(data => {
            data.lifecycle.mainSummary = truncate(finalText.trim(), 2000)
          })
          await this.host.state.save().catch(() => {})
        }
      }
      this.host.logger.appendJsonl('reflections.jsonl', {
        kind: job.kind,
        sourceSessionId: job.sourceSessionId,
        ...(sessionId ? { sessionId } : {}),
        label: job.label,
        completed,
        finalText: truncate(finalText, 2000),
      })
      this.host.logger.info(`复盘完成：${job.label}（session=${sessionId ?? '未创建'}）`)
    } catch (error) {
      this.host.logger.appendJsonl('reflections.jsonl', {
        kind: job.kind,
        sourceSessionId: job.sourceSessionId,
        ...(sessionId ? { sessionId } : {}),
        label: job.label,
        completed: false,
        error: errorMessage(error),
      })
      throw error
    }
  }

  handleInternalTurnEnd(role: 'reflection' | 'curator' | 'assembler', turn: TurnInfo): void {
    if (role === 'curator') {
      this.host.logger.appendJsonl('curator.jsonl', {
        sessionId: turn.sessionId,
        turn: turn.turn,
        toolCalls: turn.toolCalls,
        finalText: truncate(turn.finalText, 2000),
      })
      this.host.logger.info(`经验库整理回合完成：session=${turn.sessionId}`)
      return
    }
    this.lastFinalText.set(turn.sessionId, turn.finalText)
    const waiter = this.waiters.get(turn.sessionId)
    if (waiter) {
      clearTimeout(waiter.timer)
      this.waiters.delete(turn.sessionId)
      waiter.resolve()
    }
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
