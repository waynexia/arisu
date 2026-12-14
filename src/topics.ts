import type { ArisuConfig, InboundMessage, TaskRecord } from './types.js'
import type { Logger } from './logger.js'
import type { StateStore } from './state.js'
import type { SessionManager } from './sessions.js'
import type { TaskManager } from './tasks.js'
import type { MainCompactor } from './compaction.js'
import type { MainTriage } from './triage.js'
import { addRecentRoute } from './state.js'
import { chooseRoute } from './routing.js'
import { buildOffloadContinuationPrompt, buildTopicReferencePrompt, looksLikeCorrection } from './prompts.js'
import { extractLastUserText } from './sessionLog.js'
import { errorMessage, randomId } from './util.js'

export interface TopicRouterHost {
  config: ArisuConfig
  state: StateStore
  logger: Logger
  sessions: SessionManager
  tasks: TaskManager
  compactor: MainCompactor
  /** Optional lightweight router that keeps follow-ups to offloaded content out of main. */
  triage?: MainTriage
}

export interface RouteOutcome {
  target: 'main' | 'task' | 'reference' | 'manual'
  taskId?: string
  sessionId?: string
  reason: string
  createdTaskId?: string
  /** Specific offload anchor this message was routed to continue, when applicable. */
  anchorId?: string
}

interface ToolTurnContext {
  callerSessionId: string
  chats: string[]
  lastUserText: string
}

interface DeliveryOptions {
  requestId: string
  chats: string[]
  originalText?: string
  correction?: boolean
  userId?: string
}

function toolCallerSessionId(exec: any): string {
  return String(exec?.agent?.id ?? exec?.agent?.session?.id ?? '')
}

export class TopicRouter {
  constructor(private readonly host: TopicRouterHost) {}

  private get config(): ArisuConfig {
    return this.host.config
  }

  private get state(): StateStore {
    return this.host.state
  }

  private logRoute(record: Record<string, unknown>): void {
    this.host.logger.appendJsonl('routing.jsonl', record)
  }

  async markMainActivity(at = Date.now()): Promise<void> {
    this.state.mutate(data => {
      data.lifecycle.mainActivityAt = at
    })
    await this.state.save().catch(() => {})
  }

  private async markTaskExpired(task: TaskRecord, now = Date.now()): Promise<void> {
    this.state.mutate(data => {
      const stored = data.tasks[task.id]
      if (!stored) return
      stored.status = 'archived'
      stored.archivedReason = 'expired'
      stored.archivedAt = now
      stored.updatedAt = now
    })
    await this.state.save().catch(() => {})
    this.host.logger.appendJsonl('tasks.jsonl', { type: 'expire', taskId: task.id, title: task.title })
  }

  private isExpired(task: TaskRecord, now = Date.now()): boolean {
    if (task.status === 'archived' && task.archivedReason === 'expired') return true
    if (task.kind === 'scheduled') return false
    if (task.status === 'archived' || task.status === 'cancelled') return false
    const base = task.lastUserMessageAt ?? task.lastActivityAt ?? task.updatedAt ?? task.createdAt
    return now - base > this.config.lifecycle.maxContinueDays * 86400_000
  }

  private async recordInboundRoute(
    message: InboundMessage,
    sessionId: string,
    role: 'main' | 'task',
    taskId?: string,
  ): Promise<void> {
    const key = `${message.chatId}:${message.messageId}`
    this.state.mutate(data => {
      addRecentRoute(data, key, {
        sessionId,
        ...(role === 'task' && taskId ? { taskId } : {}),
        role,
        at: Date.now(),
        requestId: message.requestId,
      })
    })
    await this.state.save().catch(() => {})
  }

  async deliverInboundToMain(message: InboundMessage, reason: string): Promise<RouteOutcome> {
    const mainId = await this.host.sessions.mainIdOrCreate(3)
    await this.markMainActivity()
    await this.host.sessions.deliverTelegramMessageTo(mainId, {
      chatId: message.chatId,
      userId: message.userId,
      username: message.username,
      messageId: message.messageId,
      requestId: message.requestId,
      text: message.text,
      correction: looksLikeCorrection(message.text),
    })
    await this.recordInboundRoute(message, mainId, 'main')
    this.logRoute({
      type: 'inbound',
      target: 'main',
      reason,
      sessionId: mainId,
      requestId: message.requestId,
      messageId: message.messageId,
    })
    return { target: 'main', sessionId: mainId, reason }
  }

  /**
   * Last gate before main: ask the lightweight router whether this message is
   * actually continuing content that has already been offloaded. A confident
   * match bypasses main completely and continues the exact offload anchor.
   */
  private async deliverViaMainGate(
    message: InboundMessage,
    text: string,
    reason: string,
  ): Promise<RouteOutcome> {
    const triage = this.host.triage
    if (triage) {
      try {
        const routed = await triage.route(text)
        if (routed) {
          const promptText = buildOffloadContinuationPrompt({
            anchor: routed.anchor,
            task: routed.task,
            message: text,
          })
          try {
            return await this.deliverInboundToTask(routed.task, text, message, {
              manual: false,
              reason: `triage:${routed.anchor.id}:${routed.confidence.toFixed(2)}`,
              promptText,
              anchorId: routed.anchor.id,
            })
          } catch (error) {
            this.host.logger.warn(
              `续问路由命中 ${routed.anchor.id} 但投递失败，改由主会话处理：${errorMessage(error)}`,
            )
          }
        }
      } catch (error) {
        this.host.logger.warn(`主会话入口续问路由失败，改由主会话处理：${errorMessage(error)}`)
      }
    }
    return this.deliverInboundToMain(message, reason)
  }

  async routeInbound(message: InboundMessage): Promise<RouteOutcome> {
    const now = Date.now()
    const text = message.text.trim()
    const manualId = this.state.data.routing.manualTopicId
    if (manualId) {
      const task = this.host.tasks.findByReference(manualId)
      if (task) {
        try {
          const outcome = await this.deliverInboundToTask(task, text, message, { manual: true })
          return outcome
        } catch (error) {
          this.host.logger.warn(`手动路由到 ${manualId} 失败：${errorMessage(error)}`)
          await this.clearManualTopic()
        }
      } else {
        await this.clearManualTopic()
      }
    }
    if (typeof message.replyToMessageId === 'number') {
      const key = `${message.chatId}:${message.replyToMessageId}`
      const route = this.state.data.routing.recentRoutes[key]
      if (route) {
        if (route.role === 'main') {
          // An explicit reply to a still-main message is authoritative. Messages
          // from offloaded turns were already retargeted to their topic when the
          // main fork happened, so this route should go straight to main.
          return this.deliverInboundToMain(message, `reply-to:${key}`)
        }
        const task = route.taskId
          ? this.host.tasks.get(route.taskId)
          : Object.values(this.state.data.tasks).find(item => item.sessionId === route.sessionId)
        if (task) {
          try {
            return await this.deliverInboundToTask(task, text, message, { manual: false })
          } catch (error) {
            this.host.logger.warn(`按回复关系路由到 ${task.id} 失败：${errorMessage(error)}`)
          }
        }
      }
    }
    const active = this.host.tasks.activeRoutingCandidates(now)
    const reference = this.host.tasks.referenceRoutingCandidates(now)
    const decision = chooseRoute(text, active, reference, this.config)
    if (decision.task) {
      try {
        const outcome = await this.deliverInboundToTask(decision.task, text, message, {
          manual: false,
          reason: `auto:${decision.score.toFixed(2)}`,
        })
        return outcome
      } catch (error) {
        this.host.logger.warn(`自动路由到话题 ${decision.task.id} 失败，改由主会话处理：${errorMessage(error)}`)
      }
    } else if (decision.reference) {
      try {
        return await this.deliverInboundToReferenceTask(decision.reference, text, message, {
          manual: false,
          reason: `reference:${decision.referenceScore.toFixed(2)}`,
          updateManual: false,
        })
      } catch (error) {
        this.host.logger.warn(`参考旧会话 ${decision.reference.id} 创建新会话失败，改由主会话处理：${errorMessage(error)}`)
      }
    }
    return this.deliverViaMainGate(message, text, decision.reason)
  }

  private async deliverInboundToTask(
    task: TaskRecord,
    text: string,
    message: InboundMessage,
    options: { manual: boolean; reason?: string; promptText?: string; anchorId?: string },
  ): Promise<RouteOutcome> {
    if (this.isExpired(task)) {
      return this.deliverInboundToReferenceTask(task, text, message, {
        manual: options.manual,
        reason: `${options.manual ? 'manual' : 'auto'}:expired-reference`,
        updateManual: options.manual,
      })
    }
    if (task.status === 'cancelled' || (task.status === 'archived' && task.archivedReason !== 'expired')) {
      throw new Error(`任务/话题 ${task.id} 当前状态为 ${task.status}，不能路由消息`)
    }
    const result = await this.host.tasks.sendToTask(task.id, options.promptText ?? text, {
      requestId: message.requestId,
      telegramChats: [message.chatId],
      correction: looksLikeCorrection(text),
      userId: message.userId,
      pendingText: text,
    })
    await this.recordInboundRoute(message, result.sessionId, 'task', result.task.id)
    const reason = options.reason ?? (options.manual ? 'manual-switch' : 'route')
    this.logRoute({
      type: 'inbound',
      target: 'task',
      reason,
      taskId: result.task.id,
      sessionId: result.sessionId,
      requestId: message.requestId,
      messageId: message.messageId,
      ...(options.anchorId ? { anchorId: options.anchorId } : {}),
    })
    return {
      target: options.manual ? 'manual' : 'task',
      taskId: result.task.id,
      sessionId: result.sessionId,
      reason,
      ...(options.anchorId ? { anchorId: options.anchorId } : {}),
    }
  }

  private async deliverInboundToReferenceTask(
    oldTask: TaskRecord,
    text: string,
    message: InboundMessage,
    options: { manual: boolean; reason: string; updateManual: boolean },
  ): Promise<RouteOutcome> {
    const created = await this.createReferenceTopic(oldTask, {
      requestId: message.requestId,
      chats: [message.chatId],
      originalText: text,
      correction: looksLikeCorrection(text),
      userId: message.userId,
      updateManual: options.updateManual ? oldTask.id : undefined,
    })
    await this.recordInboundRoute(message, created.sessionId, 'task', created.task.id)
    this.logRoute({
      type: 'inbound',
      target: 'reference',
      reason: options.reason,
      oldTaskId: oldTask.id,
      taskId: created.task.id,
      sessionId: created.sessionId,
      requestId: message.requestId,
      messageId: message.messageId,
    })
    return {
      target: options.manual ? 'manual' : 'reference',
      taskId: created.task.id,
      sessionId: created.sessionId,
      reason: options.reason,
      createdTaskId: created.task.id,
    }
  }

  private async createReferenceTopic(
    oldTask: TaskRecord,
    delivery: DeliveryOptions & { updateManual?: string; userId?: string },
  ): Promise<{ task: TaskRecord; sessionId: string }> {
    await this.markTaskExpired(oldTask)
    let transcript = ''
    if (oldTask.sessionId) {
      transcript = await this.host.sessions.readSessionTranscript(oldTask.sessionId, 2500).catch(() => '')
    }
    const referenceSessionIds = [
      ...(oldTask.referenceSessionIds ?? []),
      ...(oldTask.sessionId ? [oldTask.sessionId] : []),
    ]
    const created = await this.host.tasks.createTopic({
      title: oldTask.title,
      description: oldTask.description,
      prompt: oldTask.prompt,
      keywords: oldTask.keywords,
      summary: oldTask.summary,
      referenceSessionIds,
      originSessionId: oldTask.sessionId,
      countAsUserMessage: true,
    })
    const composed = buildTopicReferencePrompt({
      oldTask,
      transcript,
      userText: delivery.originalText ?? '',
    })
    await this.host.tasks.sendToTask(created.task.id, composed, {
      requestId: delivery.requestId,
      telegramChats: delivery.chats,
      correction: delivery.correction ?? false,
      userId: delivery.userId,
      pendingText: delivery.originalText ?? composed,
      countAsUserMessage: true,
    })
    if (delivery.updateManual) {
      this.state.mutate(data => { data.routing.manualTopicId = created.task.id })
      await this.state.save().catch(() => {})
    }
    return created
  }

  async routeManualTask(taskRef: string, text: string, incoming: InboundMessage): Promise<RouteOutcome> {
    const task = this.host.tasks.findByReference(taskRef)
    if (!task) throw new Error(`找不到话题/任务 ${taskRef}`)
    return this.deliverInboundToTask(task, text.trim(), incoming, { manual: true })
  }

  async routeManualNewTopic(title: string, text: string | undefined, incoming: InboundMessage): Promise<RouteOutcome> {
    const created = await this.host.tasks.createTopic({
      title,
      description: text?.trim() || title,
      prompt: text?.trim() || title,
      keywords: [title],
      countAsUserMessage: Boolean(text?.trim()),
    })
    if (text?.trim()) {
      await this.host.tasks.sendToTask(created.task.id, text.trim(), {
        requestId: incoming.requestId,
        telegramChats: [incoming.chatId],
        correction: looksLikeCorrection(text),
        userId: incoming.userId,
        pendingText: text.trim(),
      })
      await this.recordInboundRoute(incoming, created.sessionId, 'task', created.task.id)
    }
    this.logRoute({
      type: 'command_new',
      target: 'task',
      taskId: created.task.id,
      sessionId: created.sessionId,
      requestId: incoming.requestId,
    })
    return { target: 'task', taskId: created.task.id, sessionId: created.sessionId, reason: 'command-new' }
  }

  async routeToMainText(text: string, incoming: InboundMessage): Promise<void> {
    const mainId = await this.host.sessions.mainIdOrCreate(3)
    await this.markMainActivity()
    await this.host.sessions.deliverTelegramMessageTo(mainId, {
      chatId: incoming.chatId,
      userId: incoming.userId,
      username: incoming.username,
      messageId: incoming.messageId,
      requestId: incoming.requestId,
      text,
      correction: looksLikeCorrection(text),
    })
    await this.recordInboundRoute(incoming, mainId, 'main')
    this.logRoute({
      type: 'inbound',
      target: 'main',
      reason: 'manual-main',
      sessionId: mainId,
      requestId: incoming.requestId,
      messageId: incoming.messageId,
    })
  }

  async switchManualTopic(taskRef: string): Promise<TaskRecord> {
    const task = this.host.tasks.findByReference(taskRef)
    if (!task) throw new Error(`找不到话题/任务 ${taskRef}`)
    this.state.mutate(data => {
      data.routing.manualTopicId = task.id
      data.routing.manualSetAt = Date.now()
    })
    await this.state.save()
    return task
  }

  async clearManualTopic(): Promise<void> {
    if (!this.state.data.routing.manualTopicId) return
    this.state.mutate(data => {
      delete data.routing.manualTopicId
      delete data.routing.manualSetAt
    })
    await this.state.save()
  }

  private async toolTurnContext(exec: any): Promise<ToolTurnContext> {
    const callerSessionId = toolCallerSessionId(exec)
    const current = callerSessionId ? this.host.sessions.getCurrentTurnContext(callerSessionId) : undefined
    let lastUserText = current?.lastUserText ?? ''
    if (!lastUserText && callerSessionId) {
      const events = await this.host.sessions.readSessionEvents(callerSessionId).catch(() => undefined)
      if (events) lastUserText = extractLastUserText(events) ?? ''
    }
    return {
      callerSessionId,
      chats: current?.telegramChats ?? [],
      lastUserText,
    }
  }

  async handleTopicCreateTool(args: Record<string, any>, exec: any): Promise<Record<string, unknown>> {
    const ctx = await this.toolTurnContext(exec)
    const title = String(args.title ?? '').trim()
    if (!title) throw new Error('title 不能为空')
    const initialMessage = typeof args.initial_message === 'string' ? args.initial_message.trim() : ''
    const deliverReply = args.deliver_reply !== false
    const created = await this.host.tasks.createTopic({
      title,
      description: typeof args.description === 'string' ? args.description : undefined,
      prompt: typeof args.initial_message === 'string' ? args.initial_message : undefined,
      keywords: args.keywords,
      summary: typeof args.summary === 'string' ? args.summary : undefined,
      countAsUserMessage: Boolean(initialMessage && ctx.chats.length > 0),
    })
    let delivered = false
    let rewind: Record<string, unknown> | undefined
    let rewindError: string | undefined
    if (initialMessage) {
      const requestId = `arisu:topic-init:${created.task.id}:${randomId()}`
      if (deliverReply && ctx.chats.length > 0) {
        await this.host.tasks.sendToTask(created.task.id, initialMessage, {
          requestId,
          telegramChats: ctx.chats,
          correction: looksLikeCorrection(initialMessage),
          pendingText: initialMessage,
        })
        this.host.sessions.suppressCurrentTurnReply(ctx.callerSessionId)
        delivered = true
        const wantRewind = args.rewind === undefined ? this.config.lifecycle.rewindAfterRoute : args.rewind === true
        if (wantRewind && ctx.callerSessionId) {
          try {
            rewind = await this.host.compactor.rewindMain({
              callerSessionId: ctx.callerSessionId,
              dropTurns: typeof args.drop_turns === 'number' && args.drop_turns >= 1 ? Math.floor(args.drop_turns) : 1,
              reason: `create topic ${created.task.id}`,
              assemble: false,
              suppressReply: true,
              topicIds: [created.task.id],
            })
          } catch (error) {
            rewindError = errorMessage(error)
            this.host.logger.warn(`创建话题后主会话 rewind 跳过：${rewindError}`)
          }
        }
      } else {
        await this.host.tasks.sendToTask(created.task.id, initialMessage, { requestId })
      }
    }
    this.logRoute({
      type: 'tool_topic_create',
      callerSessionId: ctx.callerSessionId,
      taskId: created.task.id,
      sessionId: created.sessionId,
      delivered,
    })
    return {
      ok: true,
      topic_id: created.task.id,
      session_id: created.sessionId,
      topic: this.host.tasks.publicTask(created.task),
      delivered_to_user: delivered,
      ...(rewind ? { rewind } : {}),
      ...(rewindError ? { rewind_error: rewindError } : {}),
    }
  }

  async handleTopicSendTool(args: Record<string, any>, exec: any): Promise<Record<string, unknown>> {
    const ctx = await this.toolTurnContext(exec)
    const topicRef = String(args.topic_id ?? args.task_id ?? '').trim()
    if (!topicRef) throw new Error('topic_id 不能为空')
    const task = this.host.tasks.findByReference(topicRef)
    if (!task) throw new Error(`找不到话题/任务 ${topicRef}`)
    const message = typeof args.message === 'string' && args.message.trim() ? args.message.trim() : ctx.lastUserText
    if (!message) throw new Error('message 不能为空，且当前回合没有可复用的用户消息')
    const deliverReply = args.deliver_reply !== false
    const chats = deliverReply && ctx.chats.length > 0 ? ctx.chats : []
    const requestId = `arisu:topic-send:${task.id}:${randomId()}`
    let targetTaskId = task.id
    let targetSessionId: string | undefined = task.sessionId
    if (this.isExpired(task)) {
      const created = await this.createReferenceTopic(task, {
        requestId,
        chats,
        originalText: message,
        correction: looksLikeCorrection(message),
        updateManual: this.state.data.routing.manualTopicId === task.id ? task.id : undefined,
      })
      targetTaskId = created.task.id
      targetSessionId = created.sessionId
    } else if (task.status === 'cancelled' || (task.status === 'archived' && task.archivedReason !== 'expired')) {
      throw new Error(`任务/话题 ${task.id} 当前状态为 ${task.status}，不能发送消息`)
    } else {
      const result = await this.host.tasks.sendToTask(task.id, message, {
        requestId,
        telegramChats: chats,
        correction: looksLikeCorrection(message),
        userId: '',
        pendingText: message,
      })
      targetTaskId = result.task.id
      targetSessionId = result.sessionId
    }
    let rewind: Record<string, unknown> | undefined
    let rewindError: string | undefined
    if (chats.length > 0 && ctx.callerSessionId) {
      this.host.sessions.suppressCurrentTurnReply(ctx.callerSessionId)
      const wantRewind = args.rewind === undefined ? this.config.lifecycle.rewindAfterRoute : args.rewind === true
      if (wantRewind) {
        try {
          rewind = await this.host.compactor.rewindMain({
            callerSessionId: ctx.callerSessionId,
            dropTurns: typeof args.drop_turns === 'number' && args.drop_turns >= 1 ? Math.floor(args.drop_turns) : 1,
            reason: `route to topic ${targetTaskId}`,
            assemble: false,
            suppressReply: true,
            topicIds: [targetTaskId],
          })
        } catch (error) {
          rewindError = errorMessage(error)
          this.host.logger.warn(`路由到话题后主会话 rewind 跳过：${rewindError}`)
        }
      }
    }
    this.logRoute({
      type: 'tool_topic_send',
      callerSessionId: ctx.callerSessionId,
      requestedTaskId: task.id,
      taskId: targetTaskId,
      sessionId: targetSessionId,
      deliveredToUser: chats.length > 0,
      rewound: Boolean(rewind),
    })
    return {
      ok: true,
      topic_id: targetTaskId,
      session_id: targetSessionId ?? '',
      delivered_to_user: chats.length > 0,
      ...(rewind ? { rewind } : {}),
      ...(rewindError ? { rewind_error: rewindError } : {}),
    }
  }

  async handleTopicUpdateTool(args: Record<string, any>, exec: any): Promise<Record<string, unknown>> {
    const callerSessionId = toolCallerSessionId(exec)
    const callerRole = callerSessionId ? this.host.sessions.resolveRole(callerSessionId) : undefined
    const ownTask = callerRole?.role === 'task' ? this.host.tasks.get(callerRole.task.id) : undefined
    const requestedId = typeof args.topic_id === 'string' && args.topic_id.trim() ? args.topic_id.trim() : undefined
    const taskRef = requestedId ?? ownTask?.id
    if (!taskRef) throw new Error('topic_id 不能为空')
    const target = this.host.tasks.findByReference(taskRef)
    if (!target) throw new Error(`找不到话题/任务 ${taskRef}`)
    if (ownTask && target.id !== ownTask.id) throw new Error('话题会话只能更新自己的元数据')
    const patch: Record<string, any> = {}
    if (typeof args.title === 'string') patch.title = args.title
    if (typeof args.description === 'string') patch.description = args.description
    if (args.keywords !== undefined) patch.keywords = args.keywords
    if (typeof args.summary === 'string') patch.summary = args.summary
    if (typeof args.status === 'string') {
      if (ownTask) throw new Error('话题会话不能自行修改状态')
      patch.status = args.status
    }
    const updated = await this.host.tasks.updateTask(target.id, patch)
    return { ok: true, topic_id: updated.id, topic: this.host.tasks.publicTask(updated) }
  }

  async handleTopicListTool(args: Record<string, any>, _exec?: any): Promise<Record<string, unknown>> {
    const topics = this.host.tasks.listTopics({
      includeArchived: args.include_archived === true,
      kind: args.kind === 'topic' || args.kind === 'one-off' || args.kind === 'scheduled' ? args.kind : undefined,
      limit: typeof args.limit === 'number' ? Math.floor(args.limit) : 50,
    })
    return {
      ok: true,
      main_session_id: this.state.data.roleSessions.main ?? null,
      manual_topic_id: this.state.data.routing.manualTopicId ?? null,
      topics: topics.map(task => this.host.tasks.publicTask(task)),
    }
  }

  async handleOffloadTopicTool(args: Record<string, any>, exec: any): Promise<Record<string, unknown>> {
    const ctx = await this.toolTurnContext(exec)
    const result = await this.host.compactor.offloadFromMain({
      title: String(args.title ?? ''),
      description: typeof args.description === 'string' ? args.description : undefined,
      keywords: args.keywords,
      summary: typeof args.summary === 'string' ? args.summary : undefined,
      continuation: typeof args.continuation === 'string' ? args.continuation : undefined,
      dropTurns: typeof args.drop_turns === 'number' ? Math.floor(args.drop_turns) : 1,
      assemble: args.assemble !== false,
      deliverReply: args.deliver_reply === true,
      telegramChats: ctx.chats,
      callerSessionId: ctx.callerSessionId,
      countAsUserMessage: ctx.chats.length > 0,
    })
    this.logRoute({
      type: 'tool_offload_topic',
      callerSessionId: ctx.callerSessionId,
      topicId: result.topic_id,
      newMainSessionId: result.new_main_session_id,
    })
    return result
  }

  async handleOffloadTopicsTool(args: Record<string, any>, exec: any): Promise<Record<string, unknown>> {
    const ctx = await this.toolTurnContext(exec)
    const result = await this.host.compactor.offloadMovesFromMain({
      moves: Array.isArray(args.moves) ? args.moves : [],
      assemble: args.assemble !== false,
      callerSessionId: ctx.callerSessionId,
      telegramChats: ctx.chats,
    })
    this.logRoute({
      type: 'tool_offload_topics',
      callerSessionId: ctx.callerSessionId,
      movedTurns: result.moved_turns,
      newMainSessionId: result.new_main_session_id,
      moves: result.moves,
    })
    return result
  }

  async handleRewindMainTool(args: Record<string, any>, exec: any): Promise<Record<string, unknown>> {
    const ctx = await this.toolTurnContext(exec)
    return this.host.compactor.rewindMain({
      callerSessionId: ctx.callerSessionId,
      dropTurns: typeof args.drop_turns === 'number' ? Math.floor(args.drop_turns) : 1,
      reason: typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'manual main rewind',
      assemble: args.assemble === true,
      suppressReply: args.suppress_reply !== false,
      topicIds: Array.isArray(args.topic_ids) ? args.topic_ids.map(String) : undefined,
    })
  }
}
