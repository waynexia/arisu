import type {
  ArisuConfig,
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
  buildAssemblerInstructions,
  buildMemorySection,
  buildTopicDirectorySection,
  buildMainTriageInstructions,
  looksLikeCorrection,
} from './prompts.js'
import { errorMessage, pickTextBlocks, sleep } from './util.js'
import { buildSessionTranscript, type SessionEventLike } from './sessionLog.js'
import { stampRecentRouteTurn } from './state.js'

type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
type ApprovalPolicy = 'ask' | 'never'

/**
 * Session-level permission state is folded from log-only events, so a fork
 * only inherits changes that happened before its cut. Capture the effective
 * state of the old main before forking so the new main can inherit it too.
 */
interface PermissionSnapshot {
  /** Effective preset reported by DSH (`custom` means the knob values below). */
  currentPreset?: string
  /** Last recorded preset event, used when the preset service is unavailable. */
  recordedPreset?: string
  sandbox?: SandboxMode
  approval?: ApprovalPolicy
}

interface ModelSelectionSnapshot {
  provider: string
  model: string
  reasoningEffort?: string
}

function asSandboxMode(value: unknown): SandboxMode | undefined {
  return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access'
    ? value
    : undefined
}

function asApprovalPolicy(value: unknown): ApprovalPolicy | undefined {
  return value === 'ask' || value === 'never' ? value : undefined
}

export type RoleDescriptor =
  | { role: 'main'; sessionId: string; preset: 'arisu-main'; title: string; retired?: boolean }
  | { role: 'task'; sessionId: string; preset: 'arisu-task'; task: TaskRecord }
  | { role: 'reflection'; sessionId: string; preset: 'arisu-task'; title: string }
  | { role: 'curator'; sessionId: string; preset: 'arisu-task'; title: string }
  | { role: 'assembler'; sessionId: string; preset: 'arisu-task'; title: string }
  | { role: 'router'; sessionId: string; preset: 'arisu-task'; title: string }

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
  suppressReply: boolean
  historyImport: boolean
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

export interface CurrentTurnContext {
  turn: number
  userTexts: string[]
  lastUserText: string
  telegramChats: string[]
  suppressReply: boolean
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

function emptyTurnState(turn: number): TurnStateInternal {
  return {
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
    suppressReply: false,
    historyImport: false,
  }
}

export class SessionManager {
  private readonly bindings = new Map<any, AgentBinding>()
  private readonly sessionBindings = new Map<string, AgentBinding>()
  private readonly turns = new Map<string, TurnStateInternal>()
  private readonly pendingTelegram = new Map<string, PendingTelegramMessage[]>()
  private readonly deliveryQueue: Promise<void>[] = []

  constructor(private readonly host: SessionManagerHost) {}

  get config(): ArisuConfig {
    return this.host.config
  }

  get ctx(): PluginContext {
    return this.host.ctx
  }

  get mainSessionId(): string | undefined {
    return this.host.state.data.roleSessions.main
  }

  private optionalService(name: string): any {
    const ctx: any = this.ctx
    try {
      if (typeof ctx.get === 'function') {
        const value = ctx.get(name)
        if (value !== undefined) return value
      }
    } catch {
      // ignore optional service lookup failures
    }
    return ctx[name]
  }

  resolveRole(sessionId: string): RoleDescriptor | undefined {
    if (sessionId && sessionId === this.host.state.data.roleSessions.main) {
      return { role: 'main', sessionId, preset: 'arisu-main', title: 'Arisu' }
    }
    if (sessionId && (this.host.state.data.mainHistory ?? []).some(item => item.sessionId === sessionId)) {
      return { role: 'main', sessionId, preset: 'arisu-main', title: 'Arisu · 旧主会话', retired: true }
    }
    const task = Object.values(this.host.state.data.tasks).find(item => item.sessionId === sessionId)
    if (task) return { role: 'task', sessionId, preset: 'arisu-task', task }
    const internal = this.host.state.data.internalSessions[sessionId]
    if (internal) {
      if (internal.role === 'curator') return { role: 'curator', sessionId, preset: 'arisu-task', title: internal.title }
      if (internal.role === 'assembler') return { role: 'assembler', sessionId, preset: 'arisu-task', title: internal.title }
      if (internal.role === 'router') return { role: 'router', sessionId, preset: 'arisu-task', title: internal.title }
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

  /**
   * Give a brand-new managed session the unattended default. Existing and
   * forked sessions have their own recorded permission state and must not be
   * overwritten here: the user may have chosen a different permission preset.
   */
  private async applyDefaultPermission(agent: any): Promise<void> {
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

  /** Read the old main's effective permission state before forking it. */
  private async capturePermissionSnapshot(session: any, sessionId: string): Promise<PermissionSnapshot | undefined> {
    const snapshot: PermissionSnapshot = {}
    if (session && typeof this.ctx.permissionPresets?.current === 'function') {
      try {
        const current = this.ctx.permissionPresets.current(session)
        if (typeof current === 'string' && current) snapshot.currentPreset = current
      } catch (error) {
        this.host.logger.warn(`读取旧主会话的权限预设失败：${errorMessage(error)}`)
      }
    }

    let events: SessionEventLike[] | undefined
    try {
      events = await this.readSessionEvents(sessionId)
    } catch (error) {
      this.host.logger.warn(`读取旧主会话的权限事件失败：${errorMessage(error)}`)
    }
    for (const event of events ?? []) {
      const data = (event as any).data ?? {}
      if (event.type === 'permission/preset' && typeof data.preset === 'string') {
        snapshot.recordedPreset = data.preset
      } else if (event.type === 'sandbox/mode') {
        const mode = asSandboxMode(data.mode)
        if (mode) snapshot.sandbox = mode
      } else if (event.type === 'approval/policy') {
        const policy = asApprovalPolicy(data.policy)
        if (policy) snapshot.approval = policy
      }
    }

    // Fall back to the services when no readable event snapshot is available.
    if (session && !snapshot.sandbox) {
      try {
        const mode = asSandboxMode(this.ctx.sandboxPolicy?.overrideOf?.(session))
        if (mode) snapshot.sandbox = mode
      } catch (error) {
        this.host.logger.warn(`读取旧主会话的沙箱模式失败：${errorMessage(error)}`)
      }
    }
    if (session && !snapshot.approval) {
      try {
        const policy = asApprovalPolicy(this.ctx.approval?.overrideOf?.(session))
        if (policy) snapshot.approval = policy
      } catch (error) {
        this.host.logger.warn(`读取旧主会话的审批策略失败：${errorMessage(error)}`)
      }
    }
    return snapshot.currentPreset || snapshot.recordedPreset || snapshot.sandbox || snapshot.approval
      ? snapshot
      : undefined
  }

  /**
   * Copy the captured permission state into the forked main without injecting
   * a user-visible "policy changed" message. For named presets the DSH preset
   * service keeps the preset identity (including shared bundles) correct via
   * its canonical setters; `custom` states are restored as raw knob events.
   */
  private async inheritPermission(agent: any, snapshot: PermissionSnapshot | undefined): Promise<void> {
    const session = agent?.session
    if (!snapshot || !session) return
    // Without an authoritative `current()` read, copying the recorded preset
    // could override knob changes made after that preset was selected. Prefer
    // the explicit sandbox/approval events in that case.
    const preset = snapshot.currentPreset
      ?? (snapshot.sandbox === undefined && snapshot.approval === undefined ? snapshot.recordedPreset : undefined)
    if (preset && preset !== 'custom' && typeof this.ctx.permissionPresets?.set === 'function') {
      try {
        this.ctx.permissionPresets.set(session, preset)
        // DSH's `auto` preset treats `approval=never` as a valid stored
        // identity, while `set('auto')` writes the canonical `ask` policy.
        // Restore the captured knobs when the preset bundle does not match.
        const spec = this.ctx.permissionPresets.resolve?.(preset)
        if (spec && typeof session.append === 'function') {
          if (snapshot.sandbox !== undefined && spec.sandbox !== snapshot.sandbox) {
            session.append('sandbox/mode', { mode: snapshot.sandbox })
          }
          if (snapshot.approval !== undefined && spec.approval !== snapshot.approval) {
            session.append('approval/policy', { policy: snapshot.approval })
          }
        }
        this.host.logger.info(`新主会话已继承旧主会话的权限预设：${preset}`)
        return
      } catch (error) {
        this.host.logger.warn(`新主会话继承权限预设 ${preset} 失败，改用沙箱与审批事件：${errorMessage(error)}`)
      }
    }
    if (typeof session.append !== 'function') return
    try {
      if (snapshot.sandbox) session.append('sandbox/mode', { mode: snapshot.sandbox })
      if (snapshot.approval) session.append('approval/policy', { policy: snapshot.approval })
      if (snapshot.sandbox || snapshot.approval) {
        this.host.logger.info(
          `新主会话已继承旧主会话权限：sandbox=${snapshot.sandbox ?? '默认'}，approval=${snapshot.approval ?? '默认'}`,
        )
      }
    } catch (error) {
      this.host.logger.warn(`新主会话写入继承的权限事件失败：${errorMessage(error)}`)
    }
  }

  /** Capture the model choice the old main will use on its next step. */
  private captureModelSelection(agent: any): ModelSelectionSnapshot | undefined {
    try {
      const current = agent?.model?.current?.()
      if (current && typeof current.provider === 'string' && typeof current.model === 'string') {
        return {
          provider: current.provider,
          model: current.model,
          ...(typeof current.reasoningEffort === 'string' ? { reasoningEffort: current.reasoningEffort } : {}),
        }
      }
    } catch (error) {
      this.host.logger.warn(`读取旧主会话的模型选择失败：${errorMessage(error)}`)
    }
    return undefined
  }

  /** Fallback for model selection when the old Agent handle cannot be resolved. */
  private async captureModelSelectionFromEvents(sessionId: string): Promise<ModelSelectionSnapshot | undefined> {
    let events: SessionEventLike[] | undefined
    try {
      events = await this.readSessionEvents(sessionId)
    } catch (error) {
      this.host.logger.warn(`读取旧主会话的模型选择事件失败：${errorMessage(error)}`)
    }
    let found: ModelSelectionSnapshot | undefined
    for (const event of events ?? []) {
      if (event.type !== 'model/selection') continue
      const data = (event as any).data ?? {}
      if (typeof data.provider !== 'string' || typeof data.model !== 'string') continue
      found = {
        provider: data.provider,
        model: data.model,
        ...(typeof data.reasoningEffort === 'string' ? { reasoningEffort: data.reasoningEffort } : {}),
      }
    }
    return found
  }

  /** Keep a user-selected model on the forked main instead of reverting to the deployment default. */
  private inheritModelSelection(agent: any, selection: ModelSelectionSnapshot | undefined): void {
    if (!selection || typeof agent?.model?.select !== 'function') return
    try {
      agent.model.select(selection)
      this.host.logger.info(`新主会话已继承旧主会话的模型选择：${selection.provider}/${selection.model}`)
    } catch (error) {
      this.host.logger.warn(`新主会话继承模型选择失败：${errorMessage(error)}`)
    }
  }

  private async createNativeSessionId(preset: 'arisu-main' | 'arisu-task', retries: number): Promise<string> {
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
        // Omit sessionId so DSH mints its native session id (session-<uuid>) and registers it normally.
        const request = workspaceId
          ? { workspaceId, agentPreset: preset }
          : { cwd: this.config.cwd, agentPreset: preset }
        const created = await this.ctx.sessionController.create(request)
        const sessionId = String(created?.sessionId ?? '')
        if (!sessionId) throw new Error('创建会话未返回 DSH session id')
        return sessionId
      } catch (error) {
        lastError = error
        if (attempt < retries) await sleep(500)
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  async ensureSession(options: {
    sessionId?: string
    preset: 'arisu-main' | 'arisu-task'
    title: string
    retries?: number
    onCreated: (sessionId: string) => Promise<void> | void
  }): Promise<{ agent: any; sessionId: string; created: boolean }> {
    const { preset, title } = options
    const mappedId = options.sessionId?.trim() || undefined
    if (mappedId) {
      const existing = await this.resolveAgentRaw(mappedId)
      if (existing) {
        await this.decorateIfManaged(existing)
        return { agent: existing, sessionId: mappedId, created: false }
      }
      this.host.logger.warn(`映射的会话 ${mappedId} 不存在，将创建新的 DSH 原生会话（preset=${preset}）`)
    }
    const retries = Math.max(1, options.retries ?? 1)
    const sessionId = await this.createNativeSessionId(preset, retries)
    await options.onCreated(sessionId)
    let agent: any
    let lastError: unknown
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        agent = await this.resolveAgentRaw(sessionId)
        if (agent) break
      } catch (error) {
        lastError = error
      }
      if (!agent && attempt < 3) await sleep(100)
    }
    if (!agent) {
      throw lastError instanceof Error ? lastError : new Error(`创建会话 ${sessionId} 后未能解析出 Agent`)
    }
    await this.decorateIfManaged(agent)
    try {
      await this.ctx.sessionController.rename({ sessionId, title: title.slice(0, 80) })
    } catch (error) {
      this.host.logger.warn(`重命名会话 ${sessionId} 失败：${errorMessage(error)}`)
    }
    await this.applyDefaultPermission(agent)
    try {
      await this.ctx.sessionPersistence?.flush()
    } catch {
      // best effort
    }
    this.host.logger.info(`已创建并初始化会话 ${sessionId}（preset=${preset}, title=${title}）`)
    return { agent, sessionId, created: true }
  }

  async ensureMainSession(retries = 10): Promise<{ agent: any; sessionId: string; created: boolean }> {
    return this.ensureSession({
      sessionId: this.mainSessionId,
      preset: 'arisu-main',
      title: 'Arisu',
      retries,
      onCreated: async (sessionId) => {
        this.host.state.mutate(data => { data.roleSessions.main = sessionId })
        await this.host.state.save()
      },
    })
  }

  async mainIdOrCreate(retries = 3): Promise<string> {
    const mapped = this.mainSessionId
    if (mapped) {
      const existing = await this.resolveAgentRaw(mapped)
      if (existing) {
        await this.decorateIfManaged(existing)
        return mapped
      }
    }
    const ensured = await this.ensureMainSession(retries)
    return ensured.sessionId
  }

  /**
   * Fork the current main session at an inclusive event boundary and switch the
   * main role mapping to the forked child. The child is decorated immediately so
   * protected prompt sections and tools are present before its next turn.
   */
  async forkMain(options: {
    atSeq: number
    reason: string
    /** Main-targeted schedules that belong to an offloaded topic: schedule id -> destination session id. */
    scheduleTargets?: Record<string, string>
  }): Promise<{ oldSessionId: string; newSessionId: string }> {
    const oldSessionId = await this.mainIdOrCreate(3)
    const sc = this.ctx.sessionController as any
    if (typeof sc.fork !== 'function') throw new Error('当前 DSH 版本不支持 sessionController.fork')
    const oldAgent = await this.resolveAgentRaw(oldSessionId)
    let permissionSnapshot: PermissionSnapshot | undefined
    try {
      permissionSnapshot = await this.capturePermissionSnapshot(oldAgent?.session, oldSessionId)
    } catch (error) {
      this.host.logger.warn(`读取旧主会话权限状态失败，新主会话将沿用 DSH 初始权限：${errorMessage(error)}`)
    }
    const modelSelection = this.captureModelSelection(oldAgent) ?? await this.captureModelSelectionFromEvents(oldSessionId)
    const forkResult = await sc.fork({ sessionId: oldSessionId, atSeq: options.atSeq })
    const newSessionId = String(forkResult?.sessionId ?? '')
    if (!newSessionId) throw new Error('fork 主会话未返回新的 session id')
    const now = Date.now()
    this.host.state.mutate(data => {
      data.roleSessions.main = newSessionId
      data.mainHistory = [
        { sessionId: oldSessionId, replacedAt: now, reason: options.reason, atSeq: options.atSeq },
        ...(data.mainHistory ?? []).filter(item => item.sessionId !== oldSessionId),
      ].slice(0, 50)
    })
    await this.host.state.save()
    const agent = await this.resolveAgentRaw(newSessionId)
    if (agent) {
      await this.decorateIfManaged(agent)
      await this.inheritPermission(agent, permissionSnapshot)
      this.inheritModelSelection(agent, modelSelection)
      try {
        await this.ctx.sessionController.rename({ sessionId: newSessionId, title: 'Arisu' })
      } catch (error) {
        this.host.logger.warn(`重命名 fork 主会话 ${newSessionId} 失败：${errorMessage(error)}`)
      }
    } else {
      this.host.logger.warn(`fork 主会话 ${newSessionId} 暂时无法解析 Agent`)
    }
    try {
      await this.ctx.sessionController.rename({ sessionId: oldSessionId, title: 'Arisu · 旧主会话' })
    } catch {
      // best effort; cold sessions may not be renameable at this moment
    }
    try {
      await this.ctx.sessionPersistence?.flush()
    } catch {
      // best effort
    }
    await this.migrateMainSchedules(oldSessionId, newSessionId, options.scheduleTargets ?? {})
    this.host.logger.info(`主会话已 fork 切换：${oldSessionId} -> ${newSessionId}（atSeq=${options.atSeq}，原因：${options.reason}）`)
    return { oldSessionId, newSessionId }
  }

  /** Read the whole schedule catalog without missing rows beyond the first page. */
  private async listAllSchedules(): Promise<any[]> {
    const scheduleService: any = this.ctx.schedule
    if (!scheduleService) return []
    if (typeof scheduleService.catalog === 'function') {
      try {
        const all = await scheduleService.catalog()
        if (Array.isArray(all)) return all
      } catch (error) {
        this.host.logger.warn(`读取全部定时计划失败，回退到分页读取：${errorMessage(error)}`)
      }
    }
    if (typeof scheduleService.list !== 'function') return []
    const pageSize = 200
    const all: any[] = []
    const seen = new Set<string>()
    let offset = 0
    for (let page = 0; page < 500; page++) {
      const listed = await scheduleService.list({ limit: pageSize, offset })
      const items: any[] = Array.isArray(listed?.items) ? listed.items : []
      if (items.length === 0) break
      let added = 0
      for (const item of items) {
        const id = String(item?.id ?? item?.record?.id ?? '')
        if (id && seen.has(id)) continue
        if (id) seen.add(id)
        all.push(item)
        added += 1
      }
      offset += items.length
      const total = typeof listed?.total === 'number' ? listed.total : undefined
      if (total !== undefined && Number.isFinite(total) && offset >= total) break
      if (items.length < pageSize || added === 0) break
    }
    return all
  }

  /** Read the schedules whose delivery target is exactly this session. */
  async listTargetSchedules(sessionId: string): Promise<any[]> {
    try {
      const items = await this.listAllSchedules()
      return items.filter(item => item?.target?.kind === 'session' && item.target.sessionId === sessionId)
    } catch (error) {
      this.host.logger.warn(`读取会话 ${sessionId} 的定时计划失败：${errorMessage(error)}`)
      return []
    }
  }

  /**
   * Keep reminders and other schedules aimed at the main role following a
   * main-session fork. Schedules created by an offloaded topic are redirected
   * to that topic's session via `scheduleTargets` instead of being left in the
   * new main (where they would re-introduce the archived topic on delivery).
   */
  private async migrateMainSchedules(
    oldSessionId: string,
    newSessionId: string,
    scheduleTargets: Record<string, string> = {},
  ): Promise<void> {
    const scheduleService: any = this.ctx.schedule
    if (!scheduleService || typeof scheduleService.edit !== 'function') return
    try {
      const items = await this.listAllSchedules()
      for (const item of items) {
        if (item?.target?.kind !== 'session' || item.target.sessionId !== oldSessionId) continue
        const scheduleId = String(item.id ?? item.record?.id ?? '')
        if (!scheduleId) continue
        const desiredSessionId = scheduleTargets[scheduleId] ?? newSessionId
        if (desiredSessionId === oldSessionId) continue
        try {
          const edited = await scheduleService.edit(
            {
              id: scheduleId,
              action: 'update',
              patch: { target: { kind: 'session', sessionId: desiredSessionId } },
            },
            // Treat the destination as the actor so the schedule service's
            // change notice is not injected into the freshly forked main.
            desiredSessionId,
          )
          if (edited?.code === 'schedule_not_found' || edited?.code === 'schedule_conflict') {
            this.host.logger.warn(`迁移定时计划 ${scheduleId} 未成功：${edited.code}`)
            continue
          }
          this.host.logger.info(`已将定时计划 ${scheduleId} 的目标从旧主会话 ${oldSessionId} 迁移到 ${desiredSessionId}`)
          if (desiredSessionId !== newSessionId) {
            let attached = false
            this.host.state.mutate(data => {
              const owner = Object.values(data.tasks).find(task => task.sessionId === desiredSessionId)
              if (owner && !owner.scheduleIds.includes(scheduleId)) {
                owner.scheduleIds.push(scheduleId)
                owner.updatedAt = Date.now()
                attached = true
              }
            })
            if (attached) await this.host.state.save().catch(error => {
              this.host.logger.warn(`记录话题会话的定时计划归属失败：${errorMessage(error)}`)
            })
          }
        } catch (error) {
          this.host.logger.warn(`迁移定时计划 ${scheduleId} 到 ${desiredSessionId} 失败：${errorMessage(error)}`)
        }
      }
    } catch (error) {
      this.host.logger.warn(`读取定时计划以迁移主会话目标失败：${errorMessage(error)}`)
    }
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
    const mainId = await this.mainIdOrCreate(3)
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

  private addPending(requestId: string, message: PendingTelegramMessage): void {
    const list = this.pendingTelegram.get(requestId) ?? []
    list.push(message)
    this.pendingTelegram.set(requestId, list)
  }

  private removePending(requestId: string): void {
    this.pendingTelegram.delete(requestId)
  }

  async deliverTelegramMessage(message: PendingTelegramMessage): Promise<void> {
    const mainId = await this.mainIdOrCreate(3)
    await this.deliverTelegramMessageTo(mainId, message)
  }

  async deliverTelegramMessageTo(sessionId: string, message: PendingTelegramMessage): Promise<void> {
    this.addPending(message.requestId, { ...message })
    try {
      await this.sendPrompt(sessionId, message.requestId, message.text, 'queue')
    } catch (error) {
      this.removePending(message.requestId)
      throw error
    }
  }

  /** Send a prompt to any session, associating its final reply with the given Telegram chats. */
  async sendPromptWithTelegram(
    sessionId: string,
    requestId: string,
    text: string,
    chats: string[],
    options: { mode?: 'queue' | 'steer'; text?: string; correction?: boolean; userId?: string } = {},
  ): Promise<void> {
    for (const chatId of [...new Set(chats.filter(Boolean))]) {
      this.addPending(requestId, {
        chatId,
        userId: options.userId ?? '',
        messageId: 0,
        text: options.text ?? text,
        requestId,
        correction: options.correction ?? false,
      })
    }
    try {
      await this.sendPrompt(sessionId, requestId, text, options.mode ?? 'queue')
    } catch (error) {
      this.removePending(requestId)
      throw error
    }
  }

  async readSessionEvents(sessionId: string): Promise<SessionEventLike[] | undefined> {
    const sessionQuery = this.optionalService('sessionQuery')
    if (sessionQuery && typeof sessionQuery.readSession === 'function') {
      try {
        const snapshot = await sessionQuery.readSession(sessionId)
        if (snapshot && Array.isArray(snapshot.events)) return snapshot.events
      } catch (error) {
        this.host.logger.warn(`读取会话 ${sessionId} 事件失败：${errorMessage(error)}`)
      }
    }
    const sessionsService = this.optionalService('sessions')
    let session = sessionsService && typeof sessionsService.get === 'function' ? sessionsService.get(sessionId) : undefined
    if (!session) {
      try {
        const agent = await this.resolveAgentRaw(sessionId)
        session = agent?.session
      } catch {
        // ignore
      }
    }
    if (session && typeof session.snapshotEvents === 'function') {
      try {
        return session.snapshotEvents()
      } catch {
        // ignore
      }
    }
    return undefined
  }

  async readSessionTranscript(sessionId: string, maxChars = 4000): Promise<string> {
    const events = await this.readSessionEvents(sessionId)
    if (!events) return ''
    return buildSessionTranscript(events, maxChars)
  }

  async decorateIfManaged(agent: any): Promise<void> {
    if (!agent || typeof agent !== 'object') return
    const sessionId = String(agent.id ?? agent.session?.id ?? '')
    if (!sessionId) return
    const role = this.resolveRole(sessionId)
    if (!role) return
    if (role.role === 'main' && role.retired) return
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
          if (currentRole.role === 'assembler') return buildAssemblerInstructions()
          if (currentRole.role === 'router') return buildMainTriageInstructions()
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
    if (role.role === 'main') {
      register(
        () => agentCtx.systemPrompt.section({
          name: 'arisu:topics',
          order: 9020,
          interpolate: false,
          text: () => buildTopicDirectorySection(
            Object.values(this.host.state.data.tasks),
            {
              manualTopicId: this.host.state.data.routing.manualTopicId,
              mainHandoff: this.host.state.data.lifecycle.handoff,
            },
          ),
        }),
        'topic directory prompt section',
      )
    }
    let tools: ToolDefinitionLike[] = []
    try {
      tools = this.host.toolsForRole(role)
    } catch (error) {
      this.host.logger.error(`构建会话 ${sessionId} 的工具失败`, error)
    }
    for (const tool of tools) {
      register(() => agentCtx.tools.register(tool), `tool ${tool.name}`)
    }
    if (role.role === 'reflection' || role.role === 'curator' || role.role === 'assembler') {
      register(
        () => agentCtx.tools.restrict({ allow: ['read', 'glob', 'grep', 'skill'] }),
        'tool restriction',
      )
    }
    if (role.role === 'router') {
      register(
        () => agentCtx.tools.restrict({ allow: [] }),
        'tool restriction',
      )
    }
    this.host.logger.info(`已装饰托管会话 ${sessionId}（role=${role.role}${role.role === 'task' ? `, kind=${role.task.kind}` : ''}）`)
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
      // Preserve suppression/Telegram chat facts when the same turn is continued.
      const previous = state && state.turn === turn ? state : undefined
      state = emptyTurnState(turn)
      if (previous) {
        state = previous
      }
      this.turns.set(sessionId, state)
    }
    return state
  }

  getCurrentTurnContext(sessionId: string): CurrentTurnContext | undefined {
    const state = this.turns.get(sessionId)
    if (!state) return undefined
    return {
      turn: state.turn,
      userTexts: [...state.userTexts],
      lastUserText: state.userTexts.at(-1) ?? '',
      telegramChats: [...state.telegramChats],
      suppressReply: state.suppressReply,
    }
  }

  suppressCurrentTurnReply(sessionId: string): void {
    const state = this.turns.get(sessionId)
    if (state) state.suppressReply = true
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
      if (typeof rpcId === 'string' && rpcId.startsWith('arisu:history-import:')) {
        state.historyImport = true
      }
      if (typeof rpcId === 'string' && this.pendingTelegram.has(rpcId)) {
        const pendingList = this.pendingTelegram.get(rpcId)!
        this.pendingTelegram.delete(rpcId)
        for (const pending of pendingList) {
          state.telegramChats.add(pending.chatId)
          const correction = pending.correction || looksLikeCorrection(pending.text || text)
          if (correction) state.correctionDetected = true
        }
        let stamped = false
        this.host.state.mutate(data => {
          stamped = stampRecentRouteTurn(data, rpcId, turnNumber)
        })
        if (stamped) {
          void this.host.state.save().catch(() => {})
        }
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
        : { ...emptyTurnState(turnNumber), telegramChats: new Set<string>() }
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
        suppressReply: current.suppressReply,
        historyImport: current.historyImport,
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
