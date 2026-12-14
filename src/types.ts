export type ManagedRole = 'main' | 'task' | 'reflection' | 'curator' | 'assembler' | 'router'

export type PluginLogger = {
  info?: (...args: unknown[]) => void
  warn?: (...args: unknown[]) => void
  error?: (...args: unknown[]) => void
  debug?: (...args: unknown[]) => void
}

export interface PluginContext {
  on(event: string, listener: (...args: any[]) => any, options?: any): () => void
  effect(callback: () => any, label?: string): any
  logger?: PluginLogger
  agents: {
    get(id: string): any | undefined
    list(): any[]
  }
  sessionController: {
    resolveAgent(id: string): Promise<any>
    create(request: any): Promise<any>
    prompt(request: any, signal?: AbortSignal): Promise<any>
    rename(request: any): Promise<any>
    cancel?(request: any): any
  }
  sessionPersistence?: {
    flush(): Promise<void>
  }
  workspaceRegistry: {
    create(path: string, title?: string): Promise<any>
    archiveSession?(sessionId: string, options?: any): Promise<void>
  }
  permissionPresets?: {
    set(session: any, name: string): void
    current?(session: any): string
    resolve?(name: string): { sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'; approval: 'ask' | 'never' }
  }
  approval?: {
    setPolicy(agent: any, policy: 'ask' | 'never'): void
    overrideOf?(session: any): 'ask' | 'never' | undefined
  }
  sandboxPolicy?: {
    overrideOf?(session: any): string | undefined
  }
  schedule: {
    create(request: any, actorSessionId?: string, signal?: AbortSignal): Promise<any>
    edit(request: any, actorSessionId?: string, signal?: AbortSignal): Promise<any>
    list(request?: any): Promise<any>
    catalog?(): Promise<any[]>
  }
  skills?: {
    registerProvider(create: (control: SkillProviderControl) => SkillProvider): () => void
  }
  [key: string]: any
}

export interface SkillProviderControl {
  signal: AbortSignal
  invalidate(): void
}

export interface SkillCandidate {
  name: string
  description: string
  whenToUse?: string
  invocation: { modelInvocable: boolean; userInvocable: boolean }
  source: string
  provider: string
  rank: number
  path?: string
  locator?: unknown
  resourceBase?: { kind: 'directory'; path: string } | { kind: 'url'; url: string } | { kind: 'opaque'; description: string }
  metadata?: Record<string, unknown>
}

export interface SkillDefinition extends SkillCandidate {
  content: string
}

export interface SkillProvider {
  name: string
  list(options?: any): Promise<readonly SkillCandidate[]>
  get(candidate: SkillCandidate, options?: any): Promise<SkillDefinition | undefined>
}

export interface TelegramConfig {
  enabled: boolean
  token?: string
  tokenFile: string
  proxy: string
  apiBase: string
  allowedUsers: string[]
  allowedChats: string[]
  ownerChatId?: string
  ownerBinding: 'first-user' | 'closed'
  pollTimeoutSeconds: number
}

export interface ExperienceConfig {
  userMemoryMaxChars: number
  memoryMaxChars: number
  skillMaxChars: number
  reflect: boolean
  reflectAfterToolCalls: number
  reflectionCooldownMinutes: number
  maxReflectionsPerDay: number
  archiveReflectionSessions: boolean
  curatorEnabled: boolean
  curatorWeekdays: number[]
  curatorTime: string
}

export interface ArisuConfig {
  configFile: string
  cwd: string
  stateDir: string
  timeZone: string
  taskReportMaxChars: number
  telegram: TelegramConfig
  experience: ExperienceConfig
  routing: RoutingConfig
  lifecycle: LifecycleConfig
}

export interface RoutingConfig {
  autoRoute: boolean
  autoRouteThreshold: number
  autoRouteMargin: number
  /** Run the lightweight continuation check before a message enters the main session. */
  mainTriage: boolean
  /** Minimum classifier confidence (0-1) required to take a message out of main. */
  mainTriageMinConfidence: number
  /** Maximum time to wait for the router session before falling back to main. */
  mainTriageTimeoutSeconds: number
  /** Maximum number of offload anchors included in one router prompt. */
  mainTriageMaxAnchors: number
}

export interface LifecycleConfig {
  idleHours: number
  maxContinueDays: number
  sweepIntervalMinutes: number
  mainIdleMaintenance: boolean
  mainIdleReflection: boolean
  assemblerEnabled: boolean
  rewindAfterRoute: boolean
}

export type TaskKind = 'one-off' | 'scheduled' | 'topic'
export type TaskStatus =
  | 'starting'
  | 'running'
  | 'idle'
  | 'active'
  | 'waiting'
  | 'blocked'
  | 'failed'
  | 'completed'
  | 'scheduled'
  | 'cancelled'
  | 'archived'

export interface TaskReport {
  at: number
  status: string
  summary: string
}

export interface TaskRecord {
  id: string
  /** DSH native session id created for this task; absent until creation succeeds. */
  sessionId?: string
  title: string
  prompt: string
  kind: TaskKind
  status: TaskStatus
  createdAt: number
  updatedAt: number
  scheduleIds: string[]
  lastRunAt?: number
  lastReport?: TaskReport
  error?: string
  /** Routing metadata for topic/task sessions. */
  description?: string
  keywords?: string[]
  summary?: string
  lastUserMessageAt?: number
  lastAssistantMessageAt?: number
  lastActivityAt?: number
  idleHandledAt?: number
  archivedAt?: number
  archivedReason?: 'expired' | 'completed' | 'manual'
  referenceSessionIds?: string[]
  originSessionId?: string
}

export interface InternalSessionRecord {
  role: 'reflection' | 'curator' | 'assembler' | 'router'
  title: string
  createdAt: number
  parentSessionId?: string
}

/** Mapping from long-lived Arisu roles to their DSH native session ids. */
export interface RoleSessionMap {
  main?: string
  curator?: string
}

export interface StateData {
  version: 1
  createdAt: number
  telegram: {
    offset: number
    ownerUserId?: string
    ownerChatId?: string
    boundAt?: number
    botUsername?: string
    lastPollAt?: number
  }
  roleSessions: RoleSessionMap
  tasks: Record<string, TaskRecord>
  internalSessions: Record<string, InternalSessionRecord>
  reflection: {
    lastAtBySession: Record<string, number>
    dayKey?: string
    countToday: number
  }
  routing: {
    manualTopicId?: string
    manualSetAt?: number
    /** Latest Telegram message id per chat mapped back to a managed session (for reply-to routing). */
    recentRoutes: Record<string, TelegramMessageRoute>
    /**
     * Message-level anchors for content that left the main session. The main
     * intake router uses them to recognise follow-ups that should never enter
     * the main session.
     */
    offloads: OffloadAnchor[]
  }
  lifecycle: {
    lastSweepAt?: number
    mainActivityAt?: number
    mainIdleHandledAt?: number
    mainSummary?: string
    idleHandledAt: Record<string, number>
    handoff?: MainHandoff
  }
  mainHistory: Array<{ sessionId: string; replacedAt: number; reason: string; atSeq?: number }>
}

export interface TelegramMessageRoute {
  sessionId: string
  role: 'main' | 'task'
  taskId?: string
  at: number
  /** Main-session turn that produced this message, when known. */
  turn?: number
  /** Prompt request id for an inbound user message, used to stamp its turn. */
  requestId?: string
}

/**
 * A compact record of main-session turns moved into a topic/task session.
 * It is both a reply-routing anchor and the candidate list for the lightweight
 * main-intake classifier.
 */
export interface OffloadAnchor {
  id: string
  at: number
  /** Topic/task that now owns the offloaded content. */
  taskId: string
  sessionId: string
  /** Old main session from which the turns were moved. */
  sourceSessionId: string
  /** Main session that replaced the source after the fork, when known. */
  newMainSessionId?: string
  atSeq?: number
  /** 1-based main-session turn numbers covered by this anchor. */
  turns: number[]
  /** Compact excerpts of the offloaded user and assistant text. */
  userText: string
  assistantText?: string
  kind: 'offload' | 'offload_batch' | 'route'
}

export interface MainHandoff {
  summary: string
  updatedAt: number
  fromSessionId?: string
  toSessionId?: string
  topicIds?: string[]
}

export interface InboundMessage {
  chatId: string
  userId: string
  username?: string
  text: string
  messageId: number
  requestId: string
  replyToMessageId?: number
}

export interface TurnInfo {
  sessionId: string
  role: ManagedRole
  turn: number
  reason?: any
  finalText: string
  assistantTexts: string[]
  userTexts: string[]
  toolCalls: number
  toolNames: string[]
  reportedExplicitly: boolean
  telegramChats: string[]
  correctionDetected: boolean
  suppressReply: boolean
  /** True when this turn only imports archived history from the main session. */
  historyImport?: boolean
  startedAt: number
  endedAt: number
}

export interface ToolDefinitionLike {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: unknown, value: any) => Array<{ type: 'text'; text: string }>
  }
  host?: 'independent'
  execute: (args: any, exec: any) => Promise<any>
}
