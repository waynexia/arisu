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

const CURATOR_SESSION_ID = 'arisu-curator'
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
      notifyUser: (text) => this.notifyUser(text),
    })
    this.toolsFactory = buildTools({
      config: this.config,
      logger: this.logger,
      tasks: this.tasks,
      memory: this.memory,
      skills: this.skills,
      notifyUser: (text) => this.notifyUser(text),
      scheduleList: (active) => this.tasks.listSchedules(active),
      scheduleCancel: (id) => this.tasks.cancelSchedule(id),
      remind: (args) => this.createReminder(args),
    })
    this.reflection = new ReflectionManager({
      ctx: this.ctx,
      config: this.config,
      state: this.state,
      logger: this.logger,
      sessions: this.sessions,
      lifetime: this.controller.signal,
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
      await this.sessions.ensureSession({
        sessionId: this.config.mainSessionId,
        preset: 'arisu-main',
        title: 'Arisu',
        retries: 10,
      })
      this.logger.info(`主会话就绪：${this.config.mainSessionId}`)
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
    this.logger.info('Arisu 已就绪')
    void this.state.save().catch(error => this.logger.warn(`保存状态失败：${errorMessage(error)}`))
  }

  private async ensureCurator(): Promise<void> {
    const existing = this.state.data.internalSessions[CURATOR_SESSION_ID]
    if (!existing) {
      this.state.mutate(data => {
        data.internalSessions[CURATOR_SESSION_ID] = {
          role: 'curator',
          title: 'Arisu · 经验库整理',
          createdAt: Date.now(),
        }
      })
      await this.state.save()
    }
    await this.sessions.ensureSession({
      sessionId: CURATOR_SESSION_ID,
      preset: 'arisu-task',
      title: 'Arisu · 经验库整理',
      retries: 5,
    })
    const listed = await this.ctx.schedule.list({ limit: 100 })
    const items: any[] = Array.isArray(listed?.items) ? listed.items : []
    const found = items.find(item =>
      item?.target?.kind === 'session' &&
      item.target.sessionId === CURATOR_SESSION_ID &&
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
        target: { kind: 'session', sessionId: CURATOR_SESSION_ID },
      },
      undefined,
    )
    this.logger.info(`已创建 Curator 每周整理计划：${entry?.id ?? '?'}（${this.config.experience.curatorTime} ${this.config.timeZone}，星期 ${this.config.experience.curatorWeekdays.join(',')}）`)
  }

  async createReminder(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const text = String(args.text ?? '').trim()
    if (!text) throw new Error('text 不能为空')
    const timing = buildTimingFromArgs(args, this.config)
    const existing = await this.sessions.resolveManagedAgent(this.config.mainSessionId)
    if (!existing) {
      await this.sessions.ensureSession({
        sessionId: this.config.mainSessionId,
        preset: 'arisu-main',
        title: 'Arisu',
        retries: 5,
      })
    }
    const entry = await this.ctx.schedule.create(
      {
        title: shortTitle(`提醒：${truncate(text.replace(/\s+/g, ' '), 50)}`),
        prompt: buildReminderSchedulePrompt(text),
        timing,
        target: { kind: 'session', sessionId: this.config.mainSessionId },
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

  async notifyUser(text: string): Promise<{ chatId: string; chunks: number }> {
    if (!this.gateway) throw new Error('Telegram 网关未启动或未配置 token')
    const result = await this.gateway.notifyOwner(text, this.controller.signal)
    this.logger.appendJsonl('notifications.jsonl', { chatId: result.chatId, chunks: result.chunks, text: truncate(text, 500) })
    return result
  }

  private async replyTelegram(chatId: string, text: string): Promise<void> {
    if (!this.gateway) throw new Error('Telegram 网关未启动')
    await this.gateway.sendMessage(chatId, text, this.controller.signal)
  }

  private helpText(): string {
    return [
      'Arisu 在这里。',
      '直接发消息即可聊天，我也可以：',
      '• 把耗时/一次性任务放到独立会话执行（不占我的主上下文）',
      '• 创建周期性任务，例如「盯着 2 月 14 日北京到东京的机票，每天 9 点查一次，便宜了告诉我」',
      '• 定时提醒，例如「每天晚上 10 点提醒我写日记」',
      '• 临时用子代理快速处理小问题',
      '• 记住你的长期偏好，并从经验中自动沉淀技能',
      '命令：/help 帮助，/tasks 查看任务，/status 状态。',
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
    return `Arisu 状态\n主会话：${this.config.mainSessionId}\nTelegram：${this.state.data.telegram.botUsername ? `@${this.state.data.telegram.botUsername}，` : ''}${tgBound}\n任务：${tasks.length}（${countsText}）\n经验复盘队列：${this.reflection.queueLength()}，运行中：${this.reflection.isRunning() ? '是' : '否'}\n工作目录：${this.config.cwd}`
  }

  async handleTelegramMessage(message: InboundMessage): Promise<void> {
    const text = message.text.trim()
    if (!text) return
    if (text.startsWith('/')) {
      const match = /^\/([a-zA-Z0-9_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text)
      const command = match?.[1]?.toLowerCase()
      if (command === 'start' || command === 'help') {
        await this.replyTelegram(message.chatId, this.helpText()).catch(error => this.logger.warn(`回复 /help 失败：${errorMessage(error)}`))
        return
      }
      if (command === 'tasks') {
        await this.replyTelegram(message.chatId, this.tasks.formatTasksText()).catch(error => this.logger.warn(`回复 /tasks 失败：${errorMessage(error)}`))
        return
      }
      if (command === 'status') {
        await this.replyTelegram(message.chatId, this.statusText()).catch(error => this.logger.warn(`回复 /status 失败：${errorMessage(error)}`))
        return
      }
      await this.replyTelegram(message.chatId, `未知命令 /${command ?? '?'}。可用：/start /help /tasks /status；直接发消息即可聊天。`).catch(() => {})
      return
    }
    try {
      await this.sessions.deliverTelegramMessage({
        chatId: message.chatId,
        userId: message.userId,
        username: message.username,
        messageId: message.messageId,
        requestId: message.requestId,
        text,
        correction: looksLikeCorrection(text),
      })
    } catch (error) {
      this.logger.error(`投递 Telegram 消息到主会话失败 ${message.requestId}`, error)
      await this.replyTelegram(message.chatId, `Arisu 暂时无法响应：${errorMessage(error)}`).catch(() => {})
    }
  }

  async handleTurnEnd(turn: TurnInfo): Promise<void> {
    if (turn.role === 'main') {
      if (turn.telegramChats.length > 0 && turn.finalText.trim() && this.gateway) {
        const chats = [...new Set(turn.telegramChats)]
        for (const chatId of chats) {
          this.gateway.sendMessage(chatId, turn.finalText, this.controller.signal)
            .catch(error => this.logger.warn(`发送主会话回复到 Telegram 失败 chat=${chatId}：${errorMessage(error)}`))
        }
      }
      try {
        this.reflection.maybeAfterMainTurn(turn)
      } catch (error) {
        this.logger.error('触发主会话复盘失败', error)
      }
    } else if (turn.role === 'task') {
      const task = this.tasks.getBySession(turn.sessionId)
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
    })
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    this.logger?.info('Arisu 正在停止')
    this.controller.abort(abortError('arisu stopping'))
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
