import type {
  ArisuConfig,
  ManagedRole,
  PluginContext,
  TaskRecord,
  ToolDefinitionLike,
  TurnInfo,
} from './types.js'
import type { Logger } from './logger.js'
import type { StateStore } from './state.js'
import type { MemoryStore, SkillStore } from './experience.js'
import {
  buildMainInstructions,
  buildTaskInstructions,
  buildReflectionInstructions,
  buildCuratorInstructions,
  buildMemorySection,
  looksLikeCorrection,
} from './prompts.js'
import { errorMessage, pickTextBlocks, sleep } from './util.js'

export type RoleDescriptor =
  | { role: 'main'; sessionId: string; preset: 'arisu-main'; title: string }
  | { role: 'task'; sessionId: string; preset: 'arisu-task'; task: TaskRecord }
  | { role: 'reflection'; sessionId: string; preset: 'arisu-task'; title: string }
  | { role: 'curator'; sessionId: string; preset: 'arisu-task'; title: string }

interface TurnStateInternal {
  turn: number
  startedAt: number
  assistantTexts: string[]
  finalText: string
  userTexts: string[]
  toolCalls: number
  toolNames: string[]
  reportedExplicitly: boolean
  telegramChats: Set<string>
  correctionDetected: boolean
}

interface AgentBinding {
  agent: any
  sessionId: string
  disposers: Array<() => void>
}

export interface PendingTelegramMessage {
  chatId: string
  userId: string
  username?: string
  messageId: number
  text: string
  requestId: string
  correction: boolean
}

export interface SessionManagerHost {
  ctx: PluginContext
  config: ArisuConfig
  state: StateStore
  logger: Logger
  memory: MemoryStore
  skills: SkillStore
  lifetime: AbortSignal
  toolsForRole(role: RoleDescriptor): ToolDefinitionLike[]
  onTurnEnd(turn: TurnInfo): Promise<void> | void
}

export class SessionManager {
  private readonly bindings = new Map<any, AgentBinding>()
  private readonly sessionBindings = new Map<string, AgentBinding>()
  private readonly turns = new Map<string, TurnStateInternal>()
  private readonly pendingTelegram = new Map<string, PendingTelegramMessage>()
  private readonly deliveryQueue: Promise<void>[] = []

  constructor(private readonly host: SessionManagerHost) {}

  get config(): ArisuConfig {
    return this.host.config
  }

  get ctx(): PluginContext {
    return this.host.ctx
  }

  resolveRole(sessionId: string): RoleDescriptor | undefined {
    if (sessionId === this.config.mainSessionId) {
      return { role: 'main', sessionId, preset: 'arisu-main', title: 'Arisu' }
    }
    const task = Object.values(this.host.state.data.tasks).find(item => item.sessionId === sessionId)
    if (task) return { role: 'task', sessionId, preset: 'arisu-task', task }
    const internal = this.host.state.data.internalSessions[sessionId]
    if (internal) {
      if (internal.role === 'curator') return { role: 'curator', sessionId, preset: 'arisu-task', title: internal.title }
      return { role: 'reflection', sessionId, preset: 'arisu-task', title: internal.title }
    }
    return undefined
  }

  private async resolveAgentRaw(sessionId: string): Promise<any | undefined> {
    try {
      const result = await this.ctx.sessionController.resolveAgent(sessionId)
      if (result && typeof result === 'object') {
        if ('error' in result && result.error) {
          const code = String(result.error.code ?? '')
          if (code === 'session/not-found' || /session\/not-found/i.test(String(result.error.message ?? ''))) return undefined
          throw new Error(`resolveAgent ${sessionId} 失败：${result.error.message ?? code}`)
        }
        if ('agent' in result && result.agent) return result.agent
      }
      return undefined
    } catch (error) {
      const message = errorMessage(error)
      if (/session\/not-found|not found/i.test(message)) return undefined
      throw error
    }
  }

  async resolveManagedAgent(sessionId: string): Promise<any | undefined> {
    const agent = await this.resolveAgentRaw(sessionId)
    if (agent) await this.decorateIfManaged(agent)
    return agent
  }

  private async applyPermission(agent: any): Promise<void> {
    try {
      this.ctx.permissionPresets?.set(agent.session, 'danger-full-access')
    } catch (error) {
      this.host.logger.warn(`设置 danger-full-access 权限失败：${errorMessage(error)}，尝试 approval=never`)
      try {
        this.ctx.approval?.setPolicy(agent, 'never')
      } catch (nested) {
        this.host.logger.warn(`设置 approval=never 也失败：${errorMessage(nested)}`)
      }
    }
  }

  async ensureSession(options: {
    sessionId: string
    preset: 'arisu-main' | 'arisu-task'
    title: string
    retries?: number
  }): Promise<{ agent: any; created: boolean }> {
    const { sessionId, preset, title } = options
    const existing = await this.resolveAgentRaw(sessionId)
    if (existing) {
      await this.decorateIfManaged(existing)
      await this.applyPermission(existing)
      return { agent: existing, created: false }
    }
    const retries = Math.max(1, options.retries ?? 1)
    let lastError: unknown
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        let workspaceId: string | undefined
        try {
          const workspace = await this.ctx.workspaceRegistry.create(this.config.cwd)
          workspaceId = workspace?.id ?? workspace?.workspaceId
        } catch (error) {
          this.host.logger.warn(`注册工作区 ${this.config.cwd} 失败，将仅用 cwd 创建会话：${errorMessage(error)}`)
        }
        const request = workspaceId
          ? { workspaceId, sessionId, agentPreset: preset }
          : { cwd: this.config.cwd, sessionId, agentPreset: preset }
        const created = await this.ctx.sessionController.create(request)
        const actualSessionId = String(created?.sessionId ?? sessionId)
        if (actualSessionId !== sessionId) {
          this.host.logger.warn(`创建会话 ${sessionId} 返回了不同 id：${actualSessionId}`)
        }
        let agent = await this.resolveAgentRaw(actualSessionId)
        if (!agent) agent = await this.resolveManagedAgent(actualSessionId)
        if (!agent) throw new Error(`创建会话 ${sessionId} 后未能解析出 Agent`)
        await this.decorateIfManaged(agent)
        try {
          await this.ctx.sessionController.rename({ sessionId: actualSessionId, title: title.slice(0, 80) })
        } catch (error) {
          this.host.logger.warn(`重命名会话 ${actualSessionId} 失败：${errorMessage(error)}`)
        }
        await this.applyPermission(agent)
        try {
          await this.ctx.sessionPersistence?.flush()
        } catch {
          // best effort
        }
        this.host.logger.info(`已创建并初始化会话 ${actualSessionId}（preset=${preset}, title=${title}）`)
        return { agent, created: true }
      } catch (error) {
        lastError = error
        if (attempt < retries) await sleep(500)
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  async sendPrompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' = 'queue'): Promise<void> {
    if (!text || !text.trim()) throw new Error('提示内容不能为空')
    const agent = await this.resolveAgentRaw(sessionId)
    if (!agent) throw new Error(`会话 ${sessionId} 不存在或无法恢复`)
    await this.decorateIfManaged(agent)
    const controller = new AbortController()
    const onAbort = () => controller.abort(this.host.lifetime.reason)
    if (this.host.lifetime.aborted) controller.abort(this.host.lifetime.reason)
    else this.host.lifetime.addEventListener('abort', onAbort, { once: true })
    try {
      await this.ctx.sessionController.prompt(
        {
          requestId,
          sessionId,
          mode,
          content: [{ type: 'text', text }],
        },
        controller.signal,
      )
    } finally {
      this.host.lifetime.removeEventListener('abort', onAbort)
    }
  }

  async deliverToMain(text: string, requestId: string): Promise<void> {
    const mainId = this.config.mainSessionId
    const existing = await this.resolveAgentRaw(mainId)
    if (!existing) {
      await this.ensureSession({ sessionId: mainId, preset: 'arisu-main', title: 'Arisu', retries: 3 })
    }
    await this.sendPrompt(mainId, requestId, text, 'queue')
  }

  queueToMain(text: string, requestId: string): void {
    const run = async () => {
      let lastError: unknown
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await this.deliverToMain(text, requestId)
          return
        } catch (error) {
          lastError = error
          if (attempt < 3) await sleep(1000 * attempt).catch(() => {})
        }
      }
      this.host.logger.error(`向主会话投递消息失败 (${requestId})`, lastError)
    }
    const promise = run().finally(() => {
      const idx = this.deliveryQueue.indexOf(promise)
      if (idx >= 0) this.deliveryQueue.splice(idx, 1)
    })
    this.deliveryQueue.push(promise)
  }

  async deliverTelegramMessage(message: PendingTelegramMessage): Promise<void> {
    this.pendingTelegram.set(message.requestId, { ...message })
    try {
      await this.sendPrompt(this.config.mainSessionId, message.requestId, message.text, 'queue')
    } catch (error) {
      this.pendingTelegram.delete(message.requestId)
      throw error
    }
  }

  async decorateIfManaged(agent: any): Promise<void> {
    if (!agent || typeof agent !== 'object') return
    const sessionId = String(agent.id ?? agent.session?.id ?? '')
    if (!sessionId) return
    const role = this.resolveRole(sessionId)
    if (!role) return
    const existing = this.bindings.get(agent)
    if (existing) return
    const previous = this.sessionBindings.get(sessionId)
    if (previous && previous.agent !== agent) {
      this.disposeBinding(previous)
    }
    const binding: AgentBinding = { agent, sessionId, disposers: [] }
    this.bindings.set(agent, binding)
    this.sessionBindings.set(sessionId, binding)

    const agentCtx = agent.ctx
    const register = (fn: () => any, label: string) => {
      try {
        const disposer = fn()
        if (typeof disposer === 'function') binding.disposers.push(disposer)
      } catch (error) {
        this.host.logger.error(`为会话 ${sessionId} 注册 ${label} 失败`, error)
      }
    }
    register(
      () => agentCtx.systemPrompt.section({
        name: 'arisu:instructions',
        order: 9000,
        interpolate: false,
        text: () => {
          const currentRole = this.resolveRole(sessionId)
          if (!currentRole) return ''
          if (currentRole.role === 'main') return buildMainInstructions(this.config)
          if (currentRole.role === 'task') {
            const freshTask = this.host.state.data.tasks[currentRole.task.id] ?? currentRole.task
            return buildTaskInstructions(this.config, freshTask)
          }
          if (currentRole.role === 'curator') return buildCuratorInstructions(this.host.skills)
          return buildReflectionInstructions()
        },
      }),
      'instructions prompt section',
    )
    register(
      () => agentCtx.systemPrompt.section({
        name: 'arisu:memory',
        order: 9010,
        interpolate: false,
        text: () => buildMemorySection(this.host.memory, this.host.skills),
      }),
      'memory prompt section',
    )
    let tools: ToolDefinitionLike[] = []
    try {
      tools = this.host.toolsForRole(role)
    } catch (error) {
      this.host.logger.error(`构建会话 ${sessionId} 的工具失败`, error)
    }
    for (const tool of tools) {
      register(() => agentCtx.tools.register(tool), `tool ${tool.name}`)
    }
    if (role.role === 'reflection' || role.role === 'curator') {
      register(
        () => agentCtx.tools.restrict({ allow: ['read', 'glob', 'grep', 'skill'] }),
        'tool restriction',
      )
    }
    this.host.logger.info(`已装饰托管会话 ${sessionId}（role=${role.role}）`)
  }

  async decorateAllLive(): Promise<void> {
    for (const agent of this.ctx.agents.list()) {
      await this.decorateIfManaged(agent)
    }
  }

  private disposeBinding(binding: AgentBinding): void {
    this.bindings.delete(binding.agent)
    if (this.sessionBindings.get(binding.sessionId) === binding) {
      this.sessionBindings.delete(binding.sessionId)
    }
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try {
        dispose()
      } catch {
        // ignore disposal failures
      }
    }
  }

  cleanupAgent(agent: any): void {
    const binding = this.bindings.get(agent)
    if (binding) this.disposeBinding(binding)
  }

  disposeAll(): void {
    for (const binding of [...this.bindings.values()]) this.disposeBinding(binding)
  }

  private ensureTurn(sessionId: string, turn: number): TurnStateInternal {
    let state = this.turns.get(sessionId)
    if (!state || state.turn !== turn) {
      state = {
        turn,
        startedAt: Date.now(),
        assistantTexts: [],
        finalText: '',
        userTexts: [],
        toolCalls: 0,
        toolNames: [],
        reportedExplicitly: false,
        telegramChats: new Set(),
        correctionDetected: false,
      }
      this.turns.set(sessionId, state)
    }
    return state
  }

  handleSessionEvent(session: any, event: any): void {
    if (!session || !event || typeof event.type !== 'string') return
    const sessionId = String(session.id ?? '')
    if (!sessionId) return
    const role = this.resolveRole(sessionId)
    if (!role) return
    if (event.type === 'turn/start') {
      this.ensureTurn(sessionId, Number(event.data?.turn ?? 0))
      return
    }
    if (event.type === 'user/message') {
      const data = event.data ?? {}
      const turnNumber = Number(data.turn ?? this.turns.get(sessionId)?.turn ?? 0)
      const state = this.ensureTurn(sessionId, turnNumber)
      const text = pickTextBlocks(data.content)
      if (text) state.userTexts.push(text)
      const rpcId = data.source?.rpcId
      if (typeof rpcId === 'string' && this.pendingTelegram.has(rpcId)) {
        const pending = this.pendingTelegram.get(rpcId)!
        this.pendingTelegram.delete(rpcId)
        state.telegramChats.add(pending.chatId)
        const correction = pending.correction || looksLikeCorrection(pending.text || text)
        if (correction) state.correctionDetected = true
      }
      return
    }
    if (event.type === 'assistant/message') {
      const data = event.data ?? {}
      const turnNumber = Number(data.turn ?? this.turns.get(sessionId)?.turn ?? 0)
      const state = this.ensureTurn(sessionId, turnNumber)
      const text = pickTextBlocks(data.message?.content)
      if (text) {
        state.assistantTexts.push(text)
        state.finalText = text
      }
      return
    }
    if (event.type === 'tool/call') {
      const data = event.data ?? {}
      const turnNumber = Number(data.turn ?? this.turns.get(sessionId)?.turn ?? 0)
      const state = this.ensureTurn(sessionId, turnNumber)
      state.toolCalls += 1
      const name = String(data.name ?? 'unknown')
      state.toolNames.push(name)
      if (name === 'arisu_report') state.reportedExplicitly = true
      return
    }
    if (event.type === 'turn/end') {
      const data = event.data ?? {}
      const turnNumber = Number(data.turn ?? this.turns.get(sessionId)?.turn ?? 0)
      const state = this.turns.get(sessionId)
      const current = state && state.turn === turnNumber
        ? state
        : {
            turn: turnNumber,
            startedAt: Date.now(),
            assistantTexts: [],
            finalText: '',
            userTexts: [],
            toolCalls: 0,
            toolNames: [],
            reportedExplicitly: false,
            telegramChats: new Set<string>(),
            correctionDetected: false,
          }
      this.turns.delete(sessionId)
      const info: TurnInfo = {
        sessionId,
        role: role.role,
        turn: turnNumber,
        reason: data.reason,
        finalText: current.finalText,
        assistantTexts: [...current.assistantTexts],
        userTexts: [...current.userTexts],
        toolCalls: current.toolCalls,
        toolNames: [...current.toolNames],
        reportedExplicitly: current.reportedExplicitly,
        telegramChats: [...current.telegramChats],
        correctionDetected: current.correctionDetected,
        startedAt: current.startedAt,
        endedAt: Date.now(),
      }
      void Promise.resolve()
        .then(() => this.host.onTurnEnd(info))
        .catch(error => this.host.logger.error(`处理 turn/end 失败 (${sessionId})`, error))
    }
  }

  getRoleForTool(sessionId: string): RoleDescriptor | undefined {
    return this.resolveRole(sessionId)
  }
}
