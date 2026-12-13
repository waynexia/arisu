import type {
  ArisuConfig,
  PluginContext,
  TaskRecord,
  TaskStatus,
  TurnInfo,
} from './types.js'
import type { Logger } from './logger.js'
import type { StateStore } from './state.js'
import type { SessionManager } from './sessions.js'
import { buildTaskSchedulePrompt, buildImplicitReportPrompt } from './prompts.js'
import { errorMessage, randomId, truncate } from './util.js'

const REPORT_STATUSES = ['completed', 'progress', 'waiting', 'blocked', 'failed', 'quiet'] as const
type ReportStatus = typeof REPORT_STATUSES[number]

export interface TaskManagerHost {
  ctx: PluginContext
  config: ArisuConfig
  state: StateStore
  logger: Logger
  sessions: SessionManager
  notifyUser(text: string): Promise<{ chatId: string; chunks: number }>
}

function normalizeTime(value: unknown, label: string): string {
  const text = String(value ?? '').trim()
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text)
  if (!match) throw new Error(`${label} 必须形如 HH:MM`)
  const hour = Number(match[1])
  const minute = Number(match[2])
  const second = match[3] === undefined ? undefined : Number(match[3])
  if (hour > 23 || minute > 59 || (second !== undefined && second > 59)) throw new Error(`${label} 不是有效时间`)
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}${second === undefined ? '' : `:${String(second).padStart(2, '0')}`}`
}

export function buildTimingFromArgs(args: Record<string, unknown>, config: ArisuConfig): Record<string, unknown> {
  const kind = String(args.kind ?? '').trim()
  const timeZone = typeof args.time_zone === 'string' && args.time_zone.trim() ? args.time_zone.trim() : config.timeZone
  switch (kind) {
    case 'after': {
      const seconds = Number(args.after_seconds)
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('after_seconds 必须是正数')
      return { kind: 'after', after_seconds: Math.floor(seconds) }
    }
    case 'at': {
      const at = String(args.at ?? '').trim()
      if (!at) throw new Error('at 需要 ISO 8601 时间字符串（带时区偏移或 Z）')
      return { kind: 'at', at }
    }
    case 'every': {
      const seconds = Number(args.every_seconds)
      if (!Number.isFinite(seconds) || seconds < 60) throw new Error('every_seconds 至少为 60 秒')
      return { kind: 'every', every_seconds: Math.floor(seconds) }
    }
    case 'daily': {
      return { kind: 'daily', daily: { time: normalizeTime(args.time, 'time'), time_zone: timeZone } }
    }
    case 'weekly': {
      const raw = Array.isArray(args.weekdays) ? args.weekdays.map(Number) : []
      const weekdays = [...new Set(raw.filter(d => Number.isInteger(d) && d >= 1 && d <= 7))].sort((a, b) => a - b)
      if (weekdays.length === 0) throw new Error('weekly 需要 weekdays 数组（1=周一 … 7=周日）')
      return {
        kind: 'weekly',
        weekly: { time: normalizeTime(args.time, 'time'), time_zone: timeZone, weekdays },
      }
    }
    case 'cron': {
      const expression = String(args.cron_expression ?? '').trim()
      if (!expression) throw new Error('cron 需要 cron_expression（五段 Cron 表达式）')
      return { kind: 'cron', cron: { expression, time_zone: timeZone } }
    }
    case 'rrule': {
      const rrule = String(args.rrule ?? '').trim()
      if (!rrule) throw new Error('rrule 需要包含 DTSTART 与 RRULE 两行')
      return { kind: 'rrule', rrule }
    }
    default:
      throw new Error('kind 必须是 after、at、every、daily、weekly、cron 或 rrule')
  }
}

function shortTitle(title: string): string {
  const clean = title.replace(/\s+/g, ' ').trim() || 'Arisu 定时任务'
  return truncate(clean, 120)
}

export class TaskManager {
  constructor(private readonly host: TaskManagerHost) {}

  publicTask(task: TaskRecord): Record<string, unknown> {
    return {
      task_id: task.id,
      session_id: task.sessionId,
      title: task.title,
      kind: task.kind,
      status: task.status,
      schedule_ids: [...task.scheduleIds],
      ...(task.lastReport ? { last_report: task.lastReport } : {}),
      ...(task.lastRunAt ? { last_run_at: task.lastRunAt } : {}),
      ...(task.error ? { error: task.error } : {}),
      created_at: task.createdAt,
      updated_at: task.updatedAt,
    }
  }

  get(taskId: string): TaskRecord | undefined {
    return this.host.state.data.tasks[taskId.trim()]
  }

  getBySession(sessionId: string): TaskRecord | undefined {
    return Object.values(this.host.state.data.tasks).find(task => task.sessionId === sessionId)
  }

  list(status?: string): TaskRecord[] {
    return Object.values(this.host.state.data.tasks)
      .filter(task => !status || task.status === status)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  private async ensureTaskSession(task: TaskRecord): Promise<any> {
    return this.host.sessions.ensureSession({
      sessionId: task.sessionId,
      preset: 'arisu-task',
      title: `Arisu · ${shortTitle(task.title)}`,
      retries: 3,
    })
  }

  async startOneOff(title: string, prompt: string): Promise<Record<string, unknown>> {
    const cleanTitle = title.trim()
    const cleanPrompt = prompt.trim()
    if (!cleanTitle) throw new Error('title 不能为空')
    if (!cleanPrompt) throw new Error('prompt 不能为空')
    const taskId = randomId('t-')
    const task: TaskRecord = {
      id: taskId,
      sessionId: randomId('arisu-task-'),
      title: shortTitle(cleanTitle),
      prompt: cleanPrompt,
      kind: 'one-off',
      status: 'starting',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      scheduleIds: [],
    }
    this.host.state.mutate(data => { data.tasks[task.id] = task })
    await this.host.state.save()
    try {
      await this.ensureTaskSession(task)
      await this.host.sessions.sendPrompt(task.sessionId, `arisu:task-start:${task.id}`, task.prompt, 'queue')
      this.host.state.mutate(() => {
        task.status = 'running'
        task.updatedAt = Date.now()
      })
      await this.host.state.save()
      this.host.logger.info(`启动一次性任务 ${task.id}（${task.title}）会话 ${task.sessionId}`)
      this.host.logger.appendJsonl('tasks.jsonl', { type: 'start', taskId: task.id, sessionId: task.sessionId, title: task.title })
      return { ok: true, task: this.publicTask(task) }
    } catch (error) {
      task.status = 'failed'
      task.error = errorMessage(error)
      task.updatedAt = Date.now()
      await this.host.state.save().catch(() => {})
      this.host.logger.error(`启动一次性任务 ${task.id} 失败`, error)
      throw new Error(`任务 ${task.id} 已创建但启动失败：${errorMessage(error)}`)
    }
  }

  async createSchedule(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const title = String(args.title ?? '').trim()
    const prompt = String(args.prompt ?? '').trim()
    if (!title) throw new Error('title 不能为空')
    if (!prompt) throw new Error('prompt 不能为空')
    const timing = buildTimingFromArgs(args, this.host.config)
    const baseTaskId = typeof args.task_id === 'string' && args.task_id.trim() ? args.task_id.trim() : undefined
    let task: TaskRecord | undefined
    let createdTask = false
    if (baseTaskId) {
      task = this.get(baseTaskId)
      if (!task) throw new Error(`任务 ${baseTaskId} 不存在`)
    } else {
      const taskId = randomId('t-')
      task = {
        id: taskId,
        sessionId: randomId('arisu-task-'),
        title: shortTitle(title),
        prompt,
        kind: 'scheduled',
        status: 'scheduled',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        scheduleIds: [],
      }
      createdTask = true
      this.host.state.mutate(data => { data.tasks[task!.id] = task! })
      await this.host.state.save()
      try {
        await this.ensureTaskSession(task)
      } catch (error) {
        this.host.state.mutate(data => { delete data.tasks[task!.id] })
        await this.host.state.save().catch(() => {})
        throw error
      }
    }
    const scheduleTitle = shortTitle(title)
    const schedulePrompt = buildTaskSchedulePrompt(prompt)
    let entry: any
    try {
      entry = await this.host.ctx.schedule.create(
        {
          title: scheduleTitle,
          prompt: schedulePrompt,
          timing,
          target: { kind: 'session', sessionId: task.sessionId },
        },
        undefined,
      )
    } catch (error) {
      if (createdTask) {
        this.host.state.mutate(data => { delete data.tasks[task!.id] })
        await this.host.state.save().catch(() => {})
        try {
          await this.host.ctx.workspaceRegistry.archiveSession?.(task.sessionId)
        } catch {
          // best effort cleanup
        }
      }
      throw error
    }
    const scheduleId = String(entry?.id ?? entry?.record?.id ?? '')
    if (scheduleId) task.scheduleIds.push(scheduleId)
    if (task.kind === 'scheduled') task.status = 'scheduled'
    task.updatedAt = Date.now()
    await this.host.state.save()
    this.host.logger.info(`创建定时计划 ${scheduleId}（${scheduleTitle}）→ 任务 ${task.id} 会话 ${task.sessionId}`)
    this.host.logger.appendJsonl('tasks.jsonl', {
      type: 'schedule_create',
      taskId: task.id,
      scheduleId,
      sessionId: task.sessionId,
      title: scheduleTitle,
      timing,
    })
    return {
      ok: true,
      task: this.publicTask(task),
      schedule: this.publicSchedule(entry, task.id),
    }
  }

  private publicSchedule(entry: any, taskId?: string): Record<string, unknown> | undefined {
    if (!entry || typeof entry !== 'object') return undefined
    const record = entry.record ?? entry
    const targetSessionId = entry.target?.sessionId ?? (entry.target?.kind === 'session' ? entry.target.sessionId : undefined)
    return {
      schedule_id: entry.id ?? record.id,
      title: entry.title ?? record.title,
      kind: entry.kind ?? record.kind,
      status: entry.status,
      scheduled_at: entry.scheduledAt ?? record.scheduledAt,
      ...(targetSessionId ? { session_id: targetSessionId } : {}),
      ...(taskId ? { task_id: taskId } : {}),
    }
  }

  async listSchedules(active?: boolean): Promise<Record<string, unknown>[]> {
    const result = await this.host.ctx.schedule.list({
      limit: 100,
      ...(active === undefined ? {} : { active }),
    })
    const items: any[] = Array.isArray(result?.items) ? result.items : []
    const taskBySession = new Map(Object.values(this.host.state.data.tasks).map(task => [task.sessionId, task]))
    const out: Record<string, unknown>[] = []
    for (const item of items) {
      const targetSessionId = item?.target?.kind === 'session' ? item.target.sessionId : undefined
      if (!targetSessionId) continue
      const task = taskBySession.get(targetSessionId)
      const internal = this.host.state.data.internalSessions[targetSessionId]
      const isMain = targetSessionId === this.host.config.mainSessionId
      if (!task && !internal && !isMain) continue
      out.push({
        schedule_id: item.id ?? item.record?.id,
        title: item.title ?? item.record?.title,
        kind: item.kind ?? item.record?.kind,
        status: item.status,
        scheduled_at: item.scheduledAt ?? item.record?.scheduledAt,
        session_id: targetSessionId,
        ...(task ? { task_id: task.id } : {}),
        ...(internal ? { internal_role: internal.role } : {}),
        ...(item.lastDelivery ? { last_delivery: item.lastDelivery } : {}),
      })
    }
    return out
  }

  async cancelSchedule(scheduleId: string): Promise<Record<string, unknown>> {
    const id = scheduleId.trim()
    if (!id) throw new Error('schedule_id 不能为空')
    const result = await this.host.ctx.schedule.edit({ id, action: 'delete' }, undefined)
    if (result?.code === 'schedule_not_found') throw new Error(`定时计划 ${id} 不存在`)
    if (result?.code === 'schedule_conflict') throw new Error(`定时计划 ${id} 有冲突，未删除`)
    let affectedTask: TaskRecord | undefined
    for (const task of Object.values(this.host.state.data.tasks)) {
      if (task.scheduleIds.includes(id)) {
        task.scheduleIds = task.scheduleIds.filter(s => s !== id)
        task.updatedAt = Date.now()
        if (task.kind === 'scheduled' && task.scheduleIds.length === 0) {
          task.status = 'cancelled'
        }
        affectedTask = task
      }
    }
    await this.host.state.save()
    this.host.logger.appendJsonl('tasks.jsonl', { type: 'schedule_cancel', scheduleId: id, taskId: affectedTask?.id })
    return {
      ok: true,
      schedule_id: id,
      deleted: true,
      ...(affectedTask ? { task: this.publicTask(affectedTask) } : {}),
    }
  }

  async cancelTask(taskId: string): Promise<Record<string, unknown>> {
    const task = this.get(taskId)
    if (!task) throw new Error(`任务 ${taskId} 不存在`)
    const scheduleIds = [...task.scheduleIds]
    for (const scheduleId of scheduleIds) {
      try {
        await this.host.ctx.schedule.edit({ id: scheduleId, action: 'delete' }, undefined)
      } catch (error) {
        this.host.logger.warn(`取消任务 ${task.id} 的定时计划 ${scheduleId} 失败：${errorMessage(error)}`)
      }
    }
    try {
      const agent = this.host.ctx.agents.get(task.sessionId)
      if (agent?.cancel) agent.cancel({ kind: 'user' })
      else await this.host.ctx.sessionController.cancel?.({ sessionId: task.sessionId })
    } catch (error) {
      this.host.logger.warn(`中止任务 ${task.id} 的会话失败：${errorMessage(error)}`)
    }
    task.scheduleIds = []
    task.status = 'cancelled'
    task.updatedAt = Date.now()
    await this.host.state.save()
    this.host.logger.appendJsonl('tasks.jsonl', { type: 'cancel', taskId: task.id })
    return { ok: true, task: this.publicTask(task) }
  }

  async messageTask(taskId: string, message: string): Promise<Record<string, unknown>> {
    const task = this.get(taskId)
    if (!task) throw new Error(`任务 ${taskId} 不存在`)
    const text = message.trim()
    if (!text) throw new Error('message 不能为空')
    await this.host.sessions.sendPrompt(task.sessionId, `arisu:task-msg:${task.id}:${randomId()}`, text, 'queue')
    if (task.kind === 'one-off' && task.status !== 'cancelled') task.status = 'running'
    task.updatedAt = Date.now()
    await this.host.state.save()
    return { ok: true, task: this.publicTask(task) }
  }

  async handleTaskReport(taskId: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const task = this.get(taskId)
    if (!task) throw new Error(`任务 ${taskId} 不存在`)
    const status = String(args.status ?? '').trim() as ReportStatus
    if (!REPORT_STATUSES.includes(status)) {
      throw new Error(`status 必须是 ${REPORT_STATUSES.join(' / ')}`)
    }
    const rawSummary = typeof args.summary === 'string' ? args.summary.trim() : ''
    const summary = truncate(rawSummary, this.host.config.taskReportMaxChars)
    const notifyUser = args.notify_user === true
    const userMessage = typeof args.message === 'string' && args.message.trim() ? args.message.trim() : undefined
    const now = Date.now()
    if (status !== 'quiet' || summary) {
      task.lastReport = { at: now, status, summary }
    }
    task.lastRunAt = now
    task.updatedAt = now
    if (task.kind === 'one-off') {
      if (status === 'completed') task.status = 'completed'
      else if (status === 'blocked') task.status = 'blocked'
      else if (status === 'failed') task.status = 'failed'
      else if (status === 'waiting') task.status = 'waiting'
      else if (status === 'progress') task.status = 'running'
    } else if (task.status !== 'cancelled') {
      task.status = 'scheduled'
    }
    await this.host.state.save()
    this.host.logger.appendJsonl('tasks.jsonl', {
      type: 'report',
      taskId: task.id,
      status,
      summary: truncate(summary, 500),
      notifyUser,
    })
    let notifyResult: Record<string, unknown> | undefined
    if (notifyUser) {
      const message = userMessage ?? summary ?? `[${task.title}] ${status}`
      if (message.trim()) {
        try {
          const sent = await this.host.notifyUser(message)
          notifyResult = { ok: true, ...sent }
        } catch (error) {
          notifyResult = { ok: false, error: errorMessage(error) }
          this.host.logger.warn(`任务 ${task.id} 通知用户失败：${errorMessage(error)}`)
        }
      }
    }
    let forwarded = false
    let forwardError: string | undefined
    if (status !== 'quiet' && summary) {
      const requestId = `arisu:task-report:${task.id}:${now}:${randomId()}`
      const content = `[Arisu 任务报告] ${task.title}（task=${task.id}, kind=${task.kind}, status=${status}）\n${summary}`
      try {
        await this.host.sessions.deliverToMain(content, requestId)
        forwarded = true
      } catch (error) {
        forwardError = errorMessage(error)
        this.host.logger.warn(`任务 ${task.id} 报告转发给主会话失败，稍后重试：${forwardError}`)
        this.host.sessions.queueToMain(content, requestId)
      }
    }
    return {
      ok: true,
      task_id: task.id,
      status,
      ...(notifyResult ? { notify: notifyResult } : {}),
      forwarded,
      ...(forwardError ? { forward_error: forwardError } : {}),
    }
  }

  async handleTurnEnd(turn: TurnInfo): Promise<void> {
    const task = this.getBySession(turn.sessionId)
    if (!task) return
    const now = Date.now()
    task.lastRunAt = now
    task.updatedAt = now
    const reasonKind = turn.reason?.kind
    if (!turn.reportedExplicitly) {
      if (reasonKind === 'error' || reasonKind === 'aborted') {
        const errorText = reasonKind === 'aborted'
          ? '任务回合被中止'
          : `任务执行出错：${errorMessage(turn.reason?.error ?? 'unknown error')}`
        task.error = errorText
        await this.handleTaskReport(task.id, {
          status: reasonKind === 'aborted' ? 'failed' : 'failed',
          summary: errorText,
        }).catch(error => this.host.logger.warn(`记录任务 ${task.id} 错误失败：${errorMessage(error)}`))
      } else if (turn.finalText.trim()) {
        await this.handleTaskReport(task.id, {
          status: 'completed',
          summary: truncate(turn.finalText, this.host.config.taskReportMaxChars),
        }).catch(error => this.host.logger.warn(`转发任务 ${task.id} 结果失败：${errorMessage(error)}`))
      } else if (task.kind === 'one-off' && (task.status === 'running' || task.status === 'starting')) {
        task.status = 'idle'
      }
    } else if (task.kind === 'one-off' && (task.status === 'running' || task.status === 'starting')) {
      task.status = 'idle'
    }
    await this.host.state.save().catch(() => {})
    this.host.logger.appendJsonl('turns.jsonl', {
      role: 'task',
      sessionId: turn.sessionId,
      taskId: task.id,
      turn: turn.turn,
      toolCalls: turn.toolCalls,
      durationMs: turn.endedAt - turn.startedAt,
      reported: turn.reportedExplicitly,
    })
  }

  async markAgentError(sessionId: string, error: unknown): Promise<void> {
    const task = this.getBySession(sessionId)
    if (!task) return
    task.error = errorMessage(error)
    task.updatedAt = Date.now()
    await this.host.state.save().catch(() => {})
  }

  formatTasksText(): string {
    const tasks = this.list().slice(0, 20)
    if (tasks.length === 0) return '当前没有 Arisu 托管的任务。'
    const lines = tasks.map(task => {
      const report = task.lastReport ? `；最近：${task.lastReport.status} ${truncate(task.lastReport.summary, 80)}` : ''
      const schedules = task.scheduleIds.length > 0 ? `；计划 ${task.scheduleIds.length}` : ''
      return `• ${task.title} (${task.id}) — ${task.kind}/${task.status}${schedules}${report}`
    })
    return `Arisu 托管任务（${tasks.length}）：\n${lines.join('\n')}`
  }
}

export { REPORT_STATUSES, shortTitle, buildImplicitReportPrompt }
