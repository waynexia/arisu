import type {
  ArisuConfig,
  PluginContext,
  TaskKind,
  TaskRecord,
  TaskStatus,
  TurnInfo,
} from './types.js'
import type { Logger } from './logger.js'
import type { StateStore } from './state.js'
import type { SessionManager } from './sessions.js'
import { buildTaskSchedulePrompt, buildImplicitReportPrompt } from './prompts.js'
import { errorMessage, normalizeClockTime, randomId, truncate } from './util.js'

const REPORT_STATUSES = ['completed', 'progress', 'waiting', 'blocked', 'failed', 'quiet'] as const
type ReportStatus = typeof REPORT_STATUSES[number]

const ACTIVE_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'starting', 'running', 'idle', 'active', 'waiting', 'blocked', 'scheduled',
])

export interface TaskManagerHost {
  ctx: PluginContext
  config: ArisuConfig
  state: StateStore
  logger: Logger
  sessions: SessionManager
  notifyUser(text: string, meta?: { sessionId?: string; taskId?: string; role?: 'main' | 'task' }): Promise<{ chatId: string; chunks: number }>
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
      return { kind: 'daily', daily: { time: normalizeClockTime(args.time, 'time'), time_zone: timeZone } }
    }
    case 'weekly': {
      const raw = Array.isArray(args.weekdays) ? args.weekdays.map(Number) : []
      const weekdays = [...new Set(raw.filter(d => Number.isInteger(d) && d >= 1 && d <= 7))].sort((a, b) => a - b)
      if (weekdays.length === 0) throw new Error('weekly 需要 weekdays 数组（1=周一 … 7=周日）')
      return {
        kind: 'weekly',
        weekly: { time: normalizeClockTime(args.time, 'time'), time_zone: timeZone, weekdays },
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

export function normalizeKeywords(value: unknown, max = 30): string[] {
  let items: unknown[]
  if (Array.isArray(value)) items = value
  else if (typeof value === 'string' && value.trim()) items = value.split(/[,，;；\n]/)
  else items = []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    const text = String(item ?? '').trim()
    if (!text || text.length > 80) continue
    const key = text.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(text)
    if (out.length >= max) break
  }
  return out
}

function activityTimestamp(task: TaskRecord): number {
  return task.lastUserMessageAt ?? task.lastActivityAt ?? task.updatedAt ?? task.createdAt
}

export class TaskManager {
  constructor(private readonly host: TaskManagerHost) {}

  publicTask(task: TaskRecord): Record<string, unknown> {
    return {
      task_id: task.id,
      ...(task.sessionId ? { session_id: task.sessionId } : {}),
      title: task.title,
      kind: task.kind,
      status: task.status,
      schedule_ids: [...task.scheduleIds],
      ...(task.description ? { description: task.description } : {}),
      ...(task.keywords && task.keywords.length > 0 ? { keywords: [...task.keywords] } : {}),
      ...(task.summary ? { summary: task.summary } : {}),
      ...(task.lastReport ? { last_report: task.lastReport } : {}),
      ...(task.lastRunAt ? { last_run_at: task.lastRunAt } : {}),
      ...(task.lastUserMessageAt ? { last_user_message_at: task.lastUserMessageAt } : {}),
      ...(task.archivedAt ? { archived_at: task.archivedAt } : {}),
      ...(task.archivedReason ? { archived_reason: task.archivedReason } : {}),
      ...(task.referenceSessionIds && task.referenceSessionIds.length > 0
        ? { reference_session_ids: [...task.referenceSessionIds] }
        : {}),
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

  findByReference(input: string): TaskRecord | undefined {
    const key = input.trim()
    if (!key) return undefined
    const direct = this.host.state.data.tasks[key]
    if (direct) return direct
    const tasks = Object.values(this.host.state.data.tasks)
    const bySession = tasks.find(task => task.sessionId === key)
    if (bySession) return bySession
    if (key.length >= 8) {
      const bySessionPrefix = tasks.filter(task => task.sessionId?.startsWith(key))
      if (bySessionPrefix.length === 1) return bySessionPrefix[0]
    }
    const byExactTitle = tasks.filter(task => task.title === key)
    if (byExactTitle.length === 1) return byExactTitle[0]
    return undefined
  }

  list(status?: string): TaskRecord[] {
    return Object.values(this.host.state.data.tasks)
      .filter(task => !status || task.status === status)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  listTopics(options: { includeArchived?: boolean; kind?: TaskKind; limit?: number } = {}): TaskRecord[] {
    return Object.values(this.host.state.data.tasks)
      .filter(task => !options.kind || task.kind === options.kind)
      .filter(task => options.includeArchived || (task.status !== 'archived' && task.status !== 'cancelled'))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, options.limit ?? 50)
  }

  private async ensureTaskSession(task: TaskRecord): Promise<string> {
    const ensured = await this.host.sessions.ensureSession({
      sessionId: task.sessionId,
      preset: 'arisu-task',
      title: `${task.kind === 'topic' ? 'Arisu 话题' : 'Arisu'} · ${shortTitle(task.title)}`,
      retries: 3,
      onCreated: async (sessionId) => {
        this.host.state.mutate(data => {
          const stored = data.tasks[task.id] ?? task
          stored.sessionId = sessionId
          stored.updatedAt = Date.now()
          data.tasks[stored.id] = stored
        })
        task.sessionId = sessionId
        task.updatedAt = Date.now()
        await this.host.state.save()
      },
    })
    task.sessionId = ensured.sessionId
    return ensured.sessionId
  }

  async startOneOff(title: string, prompt: string): Promise<Record<string, unknown>> {
    const cleanTitle = title.trim()
    const cleanPrompt = prompt.trim()
    if (!cleanTitle) throw new Error('title 不能为空')
    if (!cleanPrompt) throw new Error('prompt 不能为空')
    const taskId = randomId('t-')
    const now = Date.now()
    const task: TaskRecord = {
      id: taskId,
      title: shortTitle(cleanTitle),
      prompt: cleanPrompt,
      description: truncate(cleanPrompt, 600),
      keywords: normalizeKeywords([cleanTitle]),
      kind: 'one-off',
      status: 'starting',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      scheduleIds: [],
    }
    this.host.state.mutate(data => { data.tasks[task.id] = task })
    await this.host.state.save()
    try {
      const sessionId = await this.ensureTaskSession(task)
      await this.host.sessions.sendPrompt(sessionId, `arisu:task-start:${task.id}`, task.prompt, 'queue')
      this.host.state.mutate(() => {
        task.status = 'running'
        task.updatedAt = Date.now()
      })
      await this.host.state.save()
      this.host.logger.info(`启动一次性任务 ${task.id}（${task.title}）会话 ${sessionId}`)
      this.host.logger.appendJsonl('tasks.jsonl', { type: 'start', taskId: task.id, sessionId, title: task.title })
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

  async createTopic(input: {
    title: string
    description?: string
    prompt?: string
    keywords?: unknown
    summary?: string
    referenceSessionIds?: string[]
    originSessionId?: string
    /** True when the initial request came from the user (affects 5-day activity and idle timer). */
    countAsUserMessage?: boolean
  }): Promise<{ task: TaskRecord; sessionId: string }> {
    const title = input.title.trim()
    if (!title) throw new Error('title 不能为空')
    const now = Date.now()
    const taskId = randomId('t-')
    const description = input.description?.trim() || input.prompt?.trim() || undefined
    const task: TaskRecord = {
      id: taskId,
      title: shortTitle(title),
      prompt: input.prompt?.trim() || description || title,
      kind: 'topic',
      status: 'active',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      ...(input.countAsUserMessage === false ? {} : { lastUserMessageAt: now }),
      ...(description ? { description: truncate(description, 2000) } : {}),
      keywords: normalizeKeywords(input.keywords ?? [title]),
      ...(input.summary ? { summary: truncate(input.summary.trim(), 2000) } : {}),
      ...(input.referenceSessionIds && input.referenceSessionIds.length > 0
        ? { referenceSessionIds: [...input.referenceSessionIds].filter(Boolean) }
        : {}),
      ...(input.originSessionId ? { originSessionId: input.originSessionId } : {}),
      scheduleIds: [],
    }
    this.host.state.mutate(data => { data.tasks[task.id] = task })
    await this.host.state.save()
    let sessionId: string
    try {
      sessionId = await this.ensureTaskSession(task)
    } catch (error) {
      this.host.state.mutate(data => { delete data.tasks[task!.id] })
      await this.host.state.save().catch(() => {})
      throw error
    }
    this.host.logger.info(`创建话题会话 ${task.id}（${task.title}）↔ ${sessionId}`)
    this.host.logger.appendJsonl('tasks.jsonl', {
      type: 'topic_create',
      taskId: task.id,
      sessionId,
      title: task.title,
      keywords: task.keywords,
      referenceSessionIds: task.referenceSessionIds,
    })
    return { task, sessionId }
  }

  async updateTask(
    taskId: string,
    patch: {
      title?: string
      description?: string
      keywords?: unknown
      summary?: string
      status?: TaskStatus
      archivedReason?: TaskRecord['archivedReason']
    },
  ): Promise<TaskRecord> {
    const task = this.get(taskId)
    if (!task) throw new Error(`任务/话题 ${taskId} 不存在`)
    if (typeof patch.title === 'string' && patch.title.trim()) task.title = shortTitle(patch.title)
    if (typeof patch.description === 'string') task.description = truncate(patch.description.trim(), 2000) || undefined
    if (patch.keywords !== undefined) task.keywords = normalizeKeywords(patch.keywords)
    if (typeof patch.summary === 'string') task.summary = truncate(patch.summary.trim(), 2000) || undefined
    if (patch.status !== undefined) {
      const allowed: TaskStatus[] = [
        'active', 'running', 'idle', 'waiting', 'blocked', 'failed', 'completed',
        'scheduled', 'cancelled', 'archived', 'starting',
      ]
      if (!allowed.includes(patch.status)) throw new Error(`status 不合法：${patch.status}`)
      task.status = patch.status
      if (patch.status === 'archived') {
        task.archivedAt = Date.now()
        task.archivedReason = patch.archivedReason ?? 'manual'
      } else if (task.archivedAt) {
        delete task.archivedAt
        delete task.archivedReason
      }
    }
    task.updatedAt = Date.now()
    task.lastActivityAt = task.updatedAt
    await this.host.state.save()
    this.host.logger.appendJsonl('tasks.jsonl', { type: 'task_update', taskId: task.id, fields: Object.keys(patch) })
    return task
  }

  async sendToTask(
    taskId: string,
    text: string,
    options: {
      requestId: string
      mode?: 'queue' | 'steer'
      telegramChats?: string[]
      correction?: boolean
      userId?: string
      countAsUserMessage?: boolean
      /** Text used for correction detection when the actual prompt is a composed context wrapper. */
      pendingText?: string
    },
  ): Promise<{ task: TaskRecord; sessionId: string }> {
    const task = this.get(taskId)
    if (!task) throw new Error(`任务/话题 ${taskId} 不存在`)
    if (task.status === 'archived' || task.status === 'cancelled') {
      throw new Error(`任务/话题 ${task.id} 已归档或取消，不能继续发送消息`)
    }
    const clean = text.trim()
    if (!clean) throw new Error('message 不能为空')
    const sessionId = await this.ensureTaskSession(task)
    const now = Date.now()
    if (options.countAsUserMessage !== false) {
      task.lastUserMessageAt = now
      if (task.kind === 'topic' && (task.status === 'idle' || task.status === 'waiting' || task.status === 'blocked' || task.status === 'failed')) {
        task.status = 'active'
        delete task.error
      }
      else if (task.kind !== 'topic' && (task.status === 'completed' || task.status === 'idle')) task.status = 'running'
    }
    task.lastActivityAt = now
    task.updatedAt = now
    await this.host.state.save()
    const chats = options.telegramChats ?? []
    if (chats.length > 0) {
      await this.host.sessions.sendPromptWithTelegram(sessionId, options.requestId, clean, chats, {
        mode: options.mode ?? 'queue',
        text: options.pendingText ?? clean,
        correction: options.correction,
        userId: options.userId,
      })
    } else {
      await this.host.sessions.sendPrompt(sessionId, options.requestId, clean, options.mode ?? 'queue')
    }
    return { task, sessionId }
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
    let sessionId: string
    if (baseTaskId) {
      task = this.get(baseTaskId)
      if (!task) throw new Error(`任务 ${baseTaskId} 不存在`)
      sessionId = await this.ensureTaskSession(task)
    } else {
      const taskId = randomId('t-')
      const now = Date.now()
      task = {
        id: taskId,
        title: shortTitle(title),
        prompt,
        description: truncate(prompt, 600),
        keywords: normalizeKeywords([title]),
        kind: 'scheduled',
        status: 'scheduled',
        createdAt: now,
        updatedAt: now,
        lastActivityAt: now,
        scheduleIds: [],
      }
      createdTask = true
      this.host.state.mutate(data => { data.tasks[task!.id] = task! })
      await this.host.state.save()
      try {
        sessionId = await this.ensureTaskSession(task)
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
          target: { kind: 'session', sessionId },
        },
        undefined,
      )
    } catch (error) {
      if (createdTask) {
        this.host.state.mutate(data => { delete data.tasks[task!.id] })
        await this.host.state.save().catch(() => {})
        try {
          await this.host.ctx.workspaceRegistry.archiveSession?.(sessionId)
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
    this.host.logger.info(`创建定时计划 ${scheduleId}（${scheduleTitle}）→ 任务 ${task.id} 会话 ${sessionId}`)
    this.host.logger.appendJsonl('tasks.jsonl', {
      type: 'schedule_create',
      taskId: task.id,
      scheduleId,
      sessionId,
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
    const taskBySession = new Map(
      Object.values(this.host.state.data.tasks)
        .filter((task): task is TaskRecord & { sessionId: string } => Boolean(task.sessionId))
        .map(task => [task.sessionId, task]),
    )
    const out: Record<string, unknown>[] = []
    for (const item of items) {
      const targetSessionId = item?.target?.kind === 'session' ? item.target.sessionId : undefined
      if (!targetSessionId) continue
      const task = taskBySession.get(targetSessionId)
      const internal = this.host.state.data.internalSessions[targetSessionId]
      const isMain = targetSessionId === this.host.state.data.roleSessions.main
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
    if (task.sessionId) {
      try {
        const agent = this.host.ctx.agents.get(task.sessionId)
        if (agent?.cancel) agent.cancel({ kind: 'user' })
        else await this.host.ctx.sessionController.cancel?.({ sessionId: task.sessionId })
      } catch (error) {
        this.host.logger.warn(`中止任务 ${task.id} 的会话失败：${errorMessage(error)}`)
      }
    }
    task.scheduleIds = []
    task.status = 'cancelled'
    task.updatedAt = Date.now()
    await this.host.state.save()
    this.host.logger.appendJsonl('tasks.jsonl', { type: 'cancel', taskId: task.id })
    return { ok: true, task: this.publicTask(task) }
  }

  async messageTask(taskId: string, message: string): Promise<Record<string, unknown>> {
    const result = await this.sendToTask(taskId, message, {
      requestId: `arisu:task-msg:${taskId}:${randomId()}`,
      mode: 'queue',
    })
    return { ok: true, task: this.publicTask(result.task) }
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
    task.lastActivityAt = now
    task.updatedAt = now
    if (task.kind === 'topic') {
      if (status === 'blocked') task.status = 'blocked'
      else if (status === 'waiting') task.status = 'waiting'
      else if (status === 'failed') task.error = summary || '任务失败'
      else if (task.status === 'blocked' || task.status === 'waiting') task.status = 'active'
    } else if (task.kind === 'one-off') {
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
          const sent = await this.host.notifyUser(message, {
            sessionId: task.sessionId,
            taskId: task.id,
            role: 'task',
          })
          notifyResult = { ok: true, ...sent }
        } catch (error) {
          notifyResult = { ok: false, error: errorMessage(error) }
          this.host.logger.warn(`任务 ${task.id} 通知用户失败：${errorMessage(error)}`)
        }
      }
    }
    let forwarded = false
    let forwardError: string | undefined
    if (task.kind !== 'topic' && status !== 'quiet' && summary) {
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
    // History imports only carry archived context into the thread; they are not task runs.
    if (turn.historyImport) return
    const now = Date.now()
    task.lastRunAt = now
    task.lastActivityAt = now
    task.updatedAt = now
    if (turn.finalText.trim()) task.lastAssistantMessageAt = now
    const reasonKind = turn.reason?.kind
    if (task.kind === 'topic') {
      if (reasonKind === 'error' || reasonKind === 'aborted') {
        task.error = reasonKind === 'aborted'
          ? '话题回合被中止'
          : `话题执行出错：${errorMessage(turn.reason?.error ?? 'unknown error')}`
      }
      if (task.status === 'starting') task.status = 'active'
      if (task.status !== 'blocked' && task.status !== 'waiting' && task.status !== 'failed') {
        task.status = task.status === 'archived' ? 'archived' : 'active'
      }
      await this.host.state.save().catch(() => {})
      return
    }
    if (!turn.reportedExplicitly) {
      if (reasonKind === 'error' || reasonKind === 'aborted') {
        const errorText = reasonKind === 'aborted'
          ? '任务回合被中止'
          : `任务执行出错：${errorMessage(turn.reason?.error ?? 'unknown error')}`
        task.error = errorText
        await this.handleTaskReport(task.id, {
          status: 'failed',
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
  }

  async markAgentError(sessionId: string, error: unknown): Promise<void> {
    const task = this.getBySession(sessionId)
    if (!task) return
    task.error = errorMessage(error)
    task.updatedAt = Date.now()
    await this.host.state.save().catch(() => {})
  }

  activeRoutingCandidates(now = Date.now()): TaskRecord[] {
    const maxAgeMs = this.host.config.lifecycle.maxContinueDays * 86400_000
    return Object.values(this.host.state.data.tasks).filter(task => {
      if (!['topic', 'one-off', 'scheduled'].includes(task.kind)) return false
      if (!ACTIVE_STATUSES.has(task.status)) return false
      if (task.kind === 'scheduled') return true
      if (task.archivedReason === 'expired') return false
      const base = activityTimestamp(task)
      if (task.kind === 'topic') return now - base <= maxAgeMs
      // one-off tasks: only route while recently active
      return ['running', 'waiting', 'blocked', 'idle', 'active', 'starting'].includes(task.status) && now - base <= maxAgeMs
    })
  }

  referenceRoutingCandidates(now = Date.now()): TaskRecord[] {
    const maxAgeMs = this.host.config.lifecycle.maxContinueDays * 86400_000
    return Object.values(this.host.state.data.tasks).filter(task => {
      if (task.kind !== 'topic' && task.kind !== 'one-off') return false
      if (task.status === 'cancelled') return false
      if (task.status === 'archived' && task.archivedReason !== 'expired') return false
      const base = activityTimestamp(task)
      return task.archivedReason === 'expired' || now - base > maxAgeMs
    })
  }

  async archiveExpired(now = Date.now()): Promise<TaskRecord[]> {
    const maxAgeMs = this.host.config.lifecycle.maxContinueDays * 86400_000
    const changed: TaskRecord[] = []
    for (const task of Object.values(this.host.state.data.tasks)) {
      if (task.kind !== 'topic' && task.kind !== 'one-off') continue
      if (task.status === 'archived' || task.status === 'cancelled') continue
      const base = activityTimestamp(task)
      if (now - base <= maxAgeMs) continue
      task.status = 'archived'
      task.archivedReason = 'expired'
      task.archivedAt = now
      task.updatedAt = now
      changed.push(task)
    }
    if (changed.length > 0) {
      await this.host.state.save()
      for (const task of changed) {
        this.host.logger.appendJsonl('tasks.jsonl', {
          type: 'expire',
          taskId: task.id,
          sessionId: task.sessionId,
          title: task.title,
        })
      }
      this.host.logger.info(`已将 ${changed.length} 个超过 ${this.host.config.lifecycle.maxContinueDays} 天的会话标记为仅作参考`)
    }
    return changed
  }

  async markTaskActivity(taskId: string, at = Date.now(), options: { user?: boolean } = {}): Promise<void> {
    const task = this.get(taskId)
    if (!task) return
    task.lastActivityAt = at
    task.updatedAt = at
    if (options.user) {
      task.lastUserMessageAt = at
      if (task.kind === 'topic' && (task.status === 'idle' || task.status === 'waiting')) task.status = 'active'
    }
    await this.host.state.save().catch(() => {})
  }

  async markIdleHandled(taskId: string, at = Date.now()): Promise<void> {
    const task = this.get(taskId)
    if (!task) return
    task.idleHandledAt = at
    task.updatedAt = at
    await this.host.state.save().catch(() => {})
  }

  formatTasksText(): string {
    const tasks = this.list().slice(0, 30)
    if (tasks.length === 0) return '当前没有 Arisu 托管的任务或话题。'
    const lines = tasks.map(task => {
      const report = task.lastReport ? `；最近：${task.lastReport.status} ${truncate(task.lastReport.summary, 80)}` : ''
      const schedules = task.scheduleIds.length > 0 ? `；计划 ${task.scheduleIds.length}` : ''
      const summary = task.summary ? `；摘要：${truncate(task.summary.replace(/\s+/g, ' '), 60)}` : ''
      return `• ${task.title} (${task.id}) — ${task.kind}/${task.status}${schedules}${summary}${report}`
    })
    return `Arisu 托管任务/话题（${tasks.length}）：\n${lines.join('\n')}`
  }

  formatTopicsText(now = Date.now()): string {
    const tasks = Object.values(this.host.state.data.tasks)
      .filter(task => task.status !== 'cancelled')
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 30)
    if (tasks.length === 0) return '当前没有 Arisu 托管的话题/任务会话。'
    const age = (task: TaskRecord) => {
      const minutes = Math.max(0, Math.round((now - activityTimestamp(task)) / 60_000))
      if (minutes < 120) return `${minutes}分钟前`
      const hours = Math.round(minutes / 60)
      if (hours < 48) return `${hours}小时前`
      return `${Math.round(hours / 24)}天前`
    }
    const lines = tasks.map(task => {
      const kw = task.keywords && task.keywords.length > 0 ? `｜关键词：${task.keywords.slice(0, 5).join('、')}` : ''
      const summary = task.summary ? `\n   摘要：${truncate(task.summary.replace(/\s+/g, ' '), 100)}` : ''
      return `• [${task.id}] ${task.title}（${task.kind}/${task.status}，${age(task)}，session=${task.sessionId ?? '未建立'}）${kw}${summary}`
    })
    return `Arisu 话题/任务会话（${tasks.length}）：\n${lines.join('\n')}\n\n手动命令：/route <id> <文本>，/switch <id>，/auto，/new <标题> | <文本>`
  }
}

export { REPORT_STATUSES, shortTitle, buildImplicitReportPrompt }
