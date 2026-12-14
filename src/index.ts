import type {
  ArisuConfig,
  InboundMessage,
  PluginContext,
  ToolDefinitionLike,
  TurnInfo,
} from './types.js'
import { loadConfig, resolveTelegramToken } from './config.js'
import { Logger } from './logger.js'
import { StateStore } from './state.js'
import { MemoryStore, SkillStore } from './experience.js'
import { SessionManager, type RoleDescriptor } from './sessions.js'
import { TaskManager, buildTimingFromArgs, shortTitle } from './tasks.js'
import { ReflectionManager } from './reflection.js'
import { TelegramApi, TelegramGateway } from './telegram.js'
import { buildTools } from './tools.js'
import { buildReminderSchedulePrompt, looksLikeCorrection } from './prompts.js'
import { MainCompactor } from './compaction.js'
import { TopicRouter } from './topics.js'
import { MainTriage } from './triage.js'
import { LifecycleManager } from './lifecycle.js'
import { addRecentRoute } from './state.js'
import { abortError, errorMessage, normalizeClockTime, truncate } from './util.js'

export const name = 'arisu'
export const inject = [
  'agents',
  'sessionController',
  'sessionPersistence',
  'workspaceRegistry',
  'permissionPresets',
  'approval',
  'tools',
  'systemPrompt',
  'skills',
  'schedule',
]

const CURATOR_SESSION_TITLE = 'Arisu · 经验库整理'
const CURATOR_TITLE = 'Arisu 经验库整理'

class ArisuApp {
  config!: ArisuConfig
  logger!: Logger
  state!: StateStore
  memory!: MemoryStore
  skills!: SkillStore
  sessions!: SessionManager
  tasks!: TaskManager
  reflection!: ReflectionManager
  compactor!: MainCompactor
  router!: TopicRouter
  triage!: MainTriage
  lifecycle!: LifecycleManager
  gateway?: TelegramGateway
  private api?: TelegramApi
  private toolsFactory!: (role: RoleDescriptor) => ToolDefinitionLike[]
  private readonly controller = new AbortController()
  private started = false
  private stopped = false

  constructor(private readonly ctx: PluginContext, private readonly pluginConfig: unknown) {}

  async init(): Promise<void> {
    const loaded = await loadConfig(this.pluginConfig)
    this.config = loaded.config
    this.logger = new Logger(this.config.stateDir, this.ctx.logger)
    for (const warning of loaded.warnings) this.logger.warn(warning)
    this.memory = new MemoryStore(this.config.stateDir, this.config, this.logger)
    this.skills = new SkillStore(this.config.stateDir, this.config, this.logger)
    await this.memory.init()
    await this.skills.init()
    this.state = await StateStore.load(this.config.stateDir, this.logger)

    if (this.ctx.skills) {
      try {
        this.ctx.effect(() => this.ctx.skills!.registerProvider(this.skills.createProviderRegistration()), 'arisu skill provider')
      } catch (error) {
        this.logger.error('注册技能 provider 失败', error)
      }
    }

    this.sessions = new SessionManager({
      ctx: this.ctx,
      config: this.config,
      state: this.state,
      logger: this.logger,
      memory: this.memory,
      skills: this.skills,
      lifetime: this.controller.signal,
      toolsForRole: (role) => this.toolsFactory(role),
      onTurnEnd: (turn) => this.handleTurnEnd(turn),
    })
    this.tasks = new TaskManager({
      ctx: this.ctx,
      config: this.config,
      state: this.state,
      logger: this.logger,
      sessions: this.sessions,
      notifyUser: (text, meta) => this.notifyUser(text, meta),
    })
    this.reflection = new ReflectionManager({
      ctx: this.ctx,
      config: this.config,
      state: this.state,
      logger: this.logger,
      sessions: this.sessions,
      lifetime: this.controller.signal,
    })
    this.compactor = new MainCompactor({
      config: this.config,
      state: this.state,
      logger: this.logger,
      sessions: this.sessions,
      tasks: this.tasks,
      reflection: this.reflection,
      archiveSession: async (sessionId) => {
        await this.ctx.workspaceRegistry.archiveSession?.(sessionId)
      },
    })
    this.triage = new MainTriage({
      config: this.config,
      state: this.state,
      logger: this.logger,
      sessions: this.sessions,
      tasks: this.tasks,
      archiveSession: async (sessionId) => {
        await this.ctx.workspaceRegistry.archiveSession?.(sessionId)
      },
      cancelSession: async (sessionId) => {
        await this.ctx.sessionController.cancel?.({ sessionId })
      },
    })
    this.router = new TopicRouter({
      config: this.config,
      state: this.state,
      logger: this.logger,
      sessions: this.sessions,
      tasks: this.tasks,
      compactor: this.compactor,
      triage: this.triage,
    })
    this.lifecycle = new LifecycleManager({
      config: this.config,
      state: this.state,
      logger: this.logger,
      sessions: this.sessions,
      tasks: this.tasks,
      reflection: this.reflection,
      lifetime: this.controller.signal,
    })
    this.toolsFactory = buildTools({
      config: this.config,
      logger: this.logger,
      tasks: this.tasks,
      memory: this.memory,
      skills: this.skills,
      notifyUser: (text, meta) => this.notifyUser(text, meta),
      scheduleList: (active) => this.tasks.listSchedules(active),
      scheduleCancel: (id) => this.tasks.cancelSchedule(id),
      remind: (args) => this.createReminder(args),
      topics: {
        createTopic: (args, exec) => this.router.handleTopicCreateTool(args, exec),
        sendToTopic: (args, exec) => this.router.handleTopicSendTool(args, exec),
        updateTopic: (args, exec) => this.router.handleTopicUpdateTool(args, exec),
        listTopics: (args, exec) => this.router.handleTopicListTool(args, exec),
        offloadTopic: (args, exec) => this.router.handleOffloadTopicTool(args, exec),
        offloadTopics: (args, exec) => this.router.handleOffloadTopicsTool(args, exec),
        rewindMain: (args, exec) => this.router.handleRewindMainTool(args, exec),
      },
    })

    this.ctx.on('agent/created', async (payload: any) => {
      try {
        await this.sessions.decorateIfManaged(payload?.agent)
      } catch (error) {
        this.logger.error(`装饰新 agent 失败 ${payload?.agent?.id ?? '?'}`, error)
      }
      return undefined
    })
    this.ctx.on('agent/disposed', (payload: any) => {
      try {
        this.sessions.cleanupAgent(payload?.agent)
      } catch (error) {
        this.logger.warn(`清理 agent 注册失败：${errorMessage(error)}`)
      }
    })
    this.ctx.on('session/event', (session: any, event: any) => {
      try {
        this.sessions.handleSessionEvent(session, event)
      } catch (error) {
        this.logger.error('处理 session/event 失败', error)
      }
    })
    this.ctx.on('agent/error', (payload: any) => {
      const sessionId = String(payload?.agent?.id ?? '')
      if (!sessionId) return
      this.logger.warn(`Agent ${sessionId} 出错：${errorMessage(payload?.error)}`)
      void this.tasks.markAgentError(sessionId, payload?.error).catch(() => {})
      this.logger.appendJsonl('errors.jsonl', {
        sessionId,
        turn: payload?.turn,
        step: payload?.step,
        error: errorMessage(payload?.error),
      })
    })

    if (this.config.telegram.enabled) {
      const token = await resolveTelegramToken(this.config)
      if (!token) {
        this.logger.error(`未找到 Telegram token（tokenFile=${this.config.telegram.tokenFile}），Telegram 网关不会启动`)
      } else {
        this.api = new TelegramApi(token, this.config.telegram.apiBase, this.config.telegram.proxy || undefined, this.logger)
        const api = this.api
        this.gateway = new TelegramGateway({
          host: {
            transport: api,
            proxy: this.config.telegram.proxy,
            apiBase: this.config.telegram.apiBase,
            allowedUsers: this.config.telegram.allowedUsers,
            allowedChats: this.config.telegram.allowedChats,
            ownerBinding: this.config.telegram.ownerBinding,
            configuredOwnerChatId: this.config.telegram.ownerChatId,
            pollTimeoutSeconds: this.config.telegram.pollTimeoutSeconds,
          },
          state: this.state,
          logger: this.logger,
          onMessage: (message) => this.handleTelegramMessage(message),
          onBound: (message) => {
            this.logger.info(`Telegram 首次绑定：chat=${message.chatId} user=${message.userId}`)
          },
          onSent: async ({ chatId, messageId, meta }) => {
            if (!meta?.sessionId) return
            const key = `${chatId}:${messageId}`
            const turn = meta.turn ?? this.sessions.getCurrentTurnContext(meta.sessionId)?.turn
            this.state.mutate(data => {
              addRecentRoute(data, key, {
                sessionId: meta.sessionId!,
                role: meta.role ?? 'task',
                ...(meta.taskId ? { taskId: meta.taskId } : {}),
                at: Date.now(),
                ...(turn !== undefined ? { turn } : {}),
              })
            })
            await this.state.save().catch(() => {})
          },
        })
      }
    } else {
      this.logger.info('Telegram 网关已禁用（config.telegram.enabled=false）')
    }
  }

  async start(): Promise<void> {
    if (this.started || this.stopped) return
    this.started = true
    this.logger.info(
      `Arisu 启动：cwd=${this.config.cwd} stateDir=${this.config.stateDir} timeZone=${this.config.timeZone} proxy=${this.config.telegram.proxy ? 'configured' : 'none'}`,
    )
    try {
      await this.sessions.decorateAllLive()
    } catch (error) {
      this.logger.warn(`装饰已有托管会话失败：${errorMessage(error)}`)
    }
    try {
      const main = await this.sessions.ensureMainSession(10)
      this.logger.info(`主会话就绪：${main.sessionId}`)
    } catch (error) {
      this.logger.error('创建/恢复主会话来失败', error)
    }
    if (this.config.experience.curatorEnabled) {
      try {
        await this.ensureCurator()
      } catch (error) {
        this.logger.error('初始化经验库整理（Curator）失败', error)
      }
    }
    if (this.gateway) {
      this.gateway.start()
      this.logger.info('Telegram 轮询网关已启动')
    }
    this.lifecycle.start()
    this.logger.info('Arisu 已就绪')
    void this.state.save().catch(error => this.logger.warn(`保存状态失败：${errorMessage(error)}`))
  }

  private async ensureCurator(): Promise<void> {
    let sessionId = this.state.data.roleSessions.curator
    if (!sessionId) {
      // Migrate a legacy curator mapping stored only in internalSessions.
      sessionId = Object.entries(this.state.data.internalSessions)
        .find(([, record]) => record.role === 'curator')?.[0]
    }
    if (sessionId) {
      let changed = false
      const curatorId = sessionId
      this.state.mutate(data => {
        if (data.roleSessions.curator !== curatorId) {
          data.roleSessions.curator = curatorId
          changed = true
        }
        if (!data.internalSessions[curatorId]) {
          data.internalSessions[curatorId] = {
            role: 'curator',
            title: CURATOR_SESSION_TITLE,
            createdAt: Date.now(),
          }
          changed = true
        }
      })
      if (changed) await this.state.save()
    }
    const ensured = await this.sessions.ensureSession({
      sessionId,
      preset: 'arisu-task',
      title: CURATOR_SESSION_TITLE,
      retries: 5,
      onCreated: async (createdSessionId) => {
        this.state.mutate(data => {
          data.roleSessions.curator = createdSessionId
          for (const [existingId, record] of Object.entries(data.internalSessions)) {
            if (record.role === 'curator' && existingId !== createdSessionId) {
              delete data.internalSessions[existingId]
            }
          }
          data.internalSessions[createdSessionId] = {
            role: 'curator',
            title: CURATOR_SESSION_TITLE,
            createdAt: Date.now(),
          }
        })
        await this.state.save()
      },
    })
    const curatorSessionId = ensured.sessionId
    const listed = await this.ctx.schedule.list({ limit: 100 })
    const items: any[] = Array.isArray(listed?.items) ? listed.items : []
    const found = items.find(item =>
      item?.target?.kind === 'session' &&
      item.target.sessionId === curatorSessionId &&
      item?.title === CURATOR_TITLE &&
      item?.status === 'active')
    if (found) {
      this.logger.info(`Curator 定时计划已存在：${found.id}`)
      return
    }
    const timing = {
      kind: 'weekly',
      weekly: {
        time: normalizeClockTime(this.config.experience.curatorTime, 'curatorTime'),
        time_zone: this.config.timeZone,
        weekdays: this.config.experience.curatorWeekdays,
      },
    }
    const entry = await this.ctx.schedule.create(
      {
        title: CURATOR_TITLE,
        prompt: '执行 Arisu 经验库定期整理：检查记忆与技能库，合并重复、修正过时内容、归档无效技能。完成后简短汇报改动。',
        timing,
        target: { kind: 'session', sessionId: curatorSessionId },
      },
      undefined,
    )
    this.logger.info(`已创建 Curator 每周整理计划：${entry?.id ?? '?'}（${this.config.experience.curatorTime} ${this.config.timeZone}，星期 ${this.config.experience.curatorWeekdays.join(',')}）`)
  }

  async createReminder(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const text = String(args.text ?? '').trim()
    if (!text) throw new Error('text 不能为空')
    const timing = buildTimingFromArgs(args, this.config)
    const main = await this.sessions.ensureMainSession(5)
    const entry = await this.ctx.schedule.create(
      {
        title: shortTitle(`提醒：${truncate(text.replace(/\s+/g, ' '), 50)}`),
        prompt: buildReminderSchedulePrompt(text),
        timing,
        target: { kind: 'session', sessionId: main.sessionId },
      },
      undefined,
    )
    this.logger.appendJsonl('tasks.jsonl', {
      type: 'reminder_create',
      scheduleId: entry?.id,
      text: truncate(text, 300),
      timing,
    })
    return {
      ok: true,
      schedule: {
        schedule_id: entry?.id,
        title: entry?.title ?? entry?.record?.title,
        scheduled_at: entry?.scheduledAt ?? entry?.record?.scheduledAt,
        status: entry?.status,
      },
    }
  }

  async notifyUser(
    text: string,
    meta?: { sessionId?: string; taskId?: string; role?: 'main' | 'task'; turn?: number },
  ): Promise<{ chatId: string; chunks: number }> {
    if (!this.gateway) throw new Error('Telegram 网关未启动或未配置 token')
    const result = await this.gateway.notifyOwner(text, this.controller.signal, meta)
    this.logger.appendJsonl('notifications.jsonl', { chatId: result.chatId, chunks: result.chunks, text: truncate(text, 500) })
    return result
  }

  private async replyTelegram(chatId: string, text: string): Promise<void> {
    if (!this.gateway) throw new Error('Telegram 网关未启动')
    await this.gateway.sendMessage(chatId, text, this.controller.signal)
  }

  private helpText(): string {
    return [
      'Arisu 在这里。直接发消息即可，我会自动把不同话题路由到各自独立的会话。',
      '',
      '能力：',
      '• 每个具体话题/任务使用独立 DSH 会话（临时、周期或持续话题）',
      '• 话题明晰时会自动 offload 并 fork 回退主会话，让主会话从一开始就保持聚焦',
      '• 超过 6 小时无新消息的会话会自动复盘总结；超过 5 天的旧会话只作参考，新内容开新会话',
      '• 记住你的长期偏好，自动沉淀技能',
      '',
      '命令：',
      '/topics — 查看所有话题/任务会话（含 id 与 session）',
      '/route <id> <文本> — 手动把一条消息路由到指定会话',
      '/switch <id> — 手动锁定后续消息到指定会话，直到 /auto',
      '/auto — 恢复自动路由',
      '/main [文本] — 交给主会话处理并解除手动锁定',
      '/new <标题> | <文本> — 手动创建新话题会话（省略文本时创建并锁定）',
      '/archive <id> — 手动归档会话',
      '/tasks、/status、/help',
    ].join('\n')
  }

  private statusText(): string {
    const tasks = this.tasks.list()
    const counts = new Map<string, number>()
    for (const task of tasks) counts.set(task.status, (counts.get(task.status) ?? 0) + 1)
    const tgBound = this.state.data.telegram.ownerChatId
      ? `已绑定（chat=${this.state.data.telegram.ownerChatId}，user=${this.state.data.telegram.ownerUserId}）`
      : '等待首次绑定（给 bot 发消息即可）'
    const countsText = counts.size > 0 ? [...counts.entries()].map(([status, n]) => `${status}:${n}`).join(', ') : '无'
    const manual = this.state.data.routing.manualTopicId
      ? `手动锁定 → ${this.state.data.routing.manualTopicId}（/auto 解除）`
      : '自动'
    const handoff = this.state.data.lifecycle.handoff
      ? `有（更新于 ${new Date(this.state.data.lifecycle.handoff.updatedAt).toLocaleString('zh-CN', { timeZone: this.config.timeZone })}）`
      : '无'
    return [
      'Arisu 状态',
      `主会话：${this.sessions.mainSessionId ?? '未建立'}（历史主会话 ${this.state.data.mainHistory?.length ?? 0} 个）`,
      `路由：${manual}`,
      `Telegram：${this.state.data.telegram.botUsername ? `@${this.state.data.telegram.botUsername}，` : ''}${tgBound}`,
      `话题/任务：${tasks.length}（${countsText}）`,
      `主会话交接：${handoff}`,
      `经验复盘队列：${this.reflection.queueLength()}，运行中：${this.reflection.isRunning() ? '是' : '否'}`,
      `工作目录：${this.config.cwd}`,
    ].join('\n')
  }

  private async handleCommand(message: InboundMessage, command: string, rawArgs: string): Promise<boolean> {
    const rest = rawArgs.trim()
    const reply = (text: string) => this.replyTelegram(message.chatId, text)
      .catch(error => this.logger.warn(`回复命令 /${command} 失败：${errorMessage(error)}`))
    if (command === 'start' || command === 'help') {
      await reply(this.helpText())
      return true
    }
    if (command === 'tasks') {
      await reply(this.tasks.formatTasksText())
      return true
    }
    if (command === 'topics' || command === 'sessions') {
      const prefix = this.state.data.routing.manualTopicId
        ? `当前手动锁定：${this.state.data.routing.manualTopicId}（/auto 恢复自动）\n\n`
        : ''
      await reply(prefix + this.tasks.formatTopicsText())
      return true
    }
    if (command === 'status') {
      await reply(this.statusText())
      return true
    }
    if (command === 'auto') {
      await this.router.clearManualTopic()
      await reply('已恢复自动路由。')
      return true
    }
    if (command === 'switch') {
      if (!rest) {
        await reply('用法：/switch <topic_id 或 session_id>')
        return true
      }
      try {
        const task = await this.router.switchManualTopic(rest)
        await reply(`已手动锁定到 [${task.id}] ${task.title}（${task.status}）。后续消息会进入该会话，/auto 解除。`)
      } catch (error) {
        await reply(`切换失败：${errorMessage(error)}`)
      }
      return true
    }
    if (command === 'route') {
      const match = /^(\S+)\s+([\s\S]+)$/.exec(rest)
      if (!match) {
        await reply('用法：/route <topic_id 或 session_id> <消息内容>')
        return true
      }
      try {
        await this.router.routeManualTask(match[1]!, match[2]!, message)
      } catch (error) {
        await reply(`路由失败：${errorMessage(error)}`)
      }
      return true
    }
    if (command === 'main') {
      await this.router.clearManualTopic()
      if (!rest) {
        await reply('已解除手动锁定；下一条消息将按自动规则路由。若要直接把内容发给主会话，请用 /main <文本>。')
        return true
      }
      try {
        await this.router.routeToMainText(rest, message)
      } catch (error) {
        await reply(`发送到主会话失败：${errorMessage(error)}`)
      }
      return true
    }
    if (command === 'new') {
      if (!rest) {
        await reply('用法：/new <标题> | <首条消息>（也可用换行分隔；省略首条消息则创建并锁定）')
        return true
      }
      let title = rest
      let body: string | undefined
      const newlineIdx = rest.indexOf('\n')
      const pipeMatch = /^([^|｜]+)[|｜]([\s\S]+)$/.exec(rest)
      if (newlineIdx >= 0) {
        title = rest.slice(0, newlineIdx).trim()
        body = rest.slice(newlineIdx + 1).trim() || undefined
      } else if (pipeMatch) {
        title = pipeMatch[1]!.trim()
        body = pipeMatch[2]!.trim() || undefined
      }
      if (!title) {
        await reply('话题标题不能为空。')
        return true
      }
      try {
        const outcome = await this.router.routeManualNewTopic(title, body, message)
        if (!body && outcome.taskId) {
          await this.router.switchManualTopic(outcome.taskId)
          await reply(`已创建话题 [${outcome.taskId}] ${title} 并锁定；下一条消息会进入该话题，/auto 解除。`)
        }
      } catch (error) {
        await reply(`创建话题失败：${errorMessage(error)}`)
      }
      return true
    }
    if (command === 'archive') {
      if (!rest) {
        await reply('用法：/archive <topic_id 或 session_id>')
        return true
      }
      try {
        const task = this.tasks.findByReference(rest)
        if (!task) throw new Error(`找不到话题/任务 ${rest}`)
        await this.tasks.updateTask(task.id, { status: 'archived', archivedReason: 'manual' })
        if (this.state.data.routing.manualTopicId === task.id) await this.router.clearManualTopic()
        await reply(`已归档 [${task.id}] ${task.title}。`)
      } catch (error) {
        await reply(`归档失败：${errorMessage(error)}`)
      }
      return true
    }
    await reply(`未知命令 /${command}。可用：/help /topics /route /switch /auto /main /new /archive /tasks /status`)
    return true
  }

  async handleTelegramMessage(message: InboundMessage): Promise<void> {
    const text = message.text.trim()
    if (!text) return
    if (text.startsWith('/')) {
      const match = /^\/([a-zA-Z0-9_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text)
      const command = match?.[1]?.toLowerCase() ?? ''
      const handled = await this.handleCommand(message, command, match?.[2] ?? '')
      if (handled) return
    }
    try {
      const outcome = await this.router.routeInbound({ ...message, text })
      this.logger.info(`Telegram 消息路由 ${message.requestId} -> ${outcome.target}${outcome.taskId ? `（话题 ${outcome.taskId}）` : ''}：${outcome.reason}`)
    } catch (error) {
      this.logger.error(`处理 Telegram 消息失败 ${message.requestId}`, error)
      await this.replyTelegram(message.chatId, `Arisu 处理消息时出错：${errorMessage(error)}`).catch(() => {})
    }
  }

  async handleTurnEnd(turn: TurnInfo): Promise<void> {
    const task = turn.role === 'task' ? this.tasks.getBySession(turn.sessionId) : undefined
    if (turn.telegramChats.length > 0 && turn.finalText.trim() && !turn.suppressReply && this.gateway) {
      const chats = [...new Set(turn.telegramChats)]
      const meta = {
        sessionId: turn.sessionId,
        role: (turn.role === 'main' ? 'main' : 'task') as 'main' | 'task',
        ...(task ? { taskId: task.id } : {}),
        turn: turn.turn,
      }
      for (const chatId of chats) {
        this.gateway.sendMessage(chatId, turn.finalText, this.controller.signal, meta)
          .catch(error => this.logger.warn(`发送会话回复到 Telegram 失败 chat=${chatId}：${errorMessage(error)}`))
      }
    }
    if (turn.role === 'main') {
      try {
        this.reflection.maybeAfterMainTurn(turn)
      } catch (error) {
        this.logger.error('触发主会话复盘失败', error)
      }
    } else if (turn.role === 'task') {
      if (!turn.historyImport) {
        try {
          await this.tasks.handleTurnEnd(turn)
        } catch (error) {
          this.logger.error(`处理任务回合结束失败 ${turn.sessionId}`, error)
        }
        if (task) {
          try {
            this.reflection.maybeAfterTaskTurn(task, turn)
          } catch (error) {
            this.logger.error('触发任务复盘失败', error)
          }
        }
      }
    } else if (turn.role === 'router') {
      this.triage.handleTurnEnd(turn)
    } else {
      this.reflection.handleInternalTurnEnd(turn.role, turn)
    }
    this.logger.appendJsonl('turns.jsonl', {
      role: turn.role,
      sessionId: turn.sessionId,
      turn: turn.turn,
      toolCalls: turn.toolCalls,
      durationMs: turn.endedAt - turn.startedAt,
      telegramReplies: turn.telegramChats.length,
      correction: turn.correctionDetected,
      suppressReply: turn.suppressReply,
    })
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    this.logger?.info('Arisu 正在停止')
    this.controller.abort(abortError('arisu stopping'))
    try {
      await this.lifecycle?.stop()
    } catch {
      // ignore
    }
    try {
      await this.gateway?.stop()
    } catch {
      // ignore
    }
    try {
      await this.reflection?.stop()
    } catch {
      // ignore
    }
    try {
      await this.triage?.stop()
    } catch {
      // ignore
    }
    try {
      this.sessions?.disposeAll()
    } catch {
      // ignore
    }
    try {
      await this.state?.save()
    } catch {
      // ignore
    }
    try {
      await this.logger?.flush()
    } catch {
      // ignore
    }
  }
}

export async function apply(ctx: any, config?: unknown): Promise<void> {
  const app = new ArisuApp(ctx as PluginContext, config)
  await app.init()
  ctx.effect(() => () => app.stop(), 'arisu lifecycle')
  void app.start().catch(error => {
    try {
      app.logger?.error('Arisu 启动失败', error)
    } catch {
      // ignore
    }
  })
}
