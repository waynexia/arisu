export type ManagedRole = 'main' | 'task' | 'reflection' | 'curator'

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
  }
  approval?: {
    setPolicy(agent: any, policy: 'ask' | 'never'): void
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
  mainSessionId: string
  timeZone: string
  taskReportMaxChars: number
  telegram: TelegramConfig
  experience: ExperienceConfig
}

export type TaskKind = 'one-off' | 'scheduled'
export type TaskStatus =
  | 'starting'
  | 'running'
  | 'idle'
  | 'waiting'
  | 'blocked'
  | 'failed'
  | 'completed'
  | 'scheduled'
  | 'cancelled'

export interface TaskReport {
  at: number
  status: string
  summary: string
}

export interface TaskRecord {
  id: string
  sessionId: string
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
}

export interface InternalSessionRecord {
  role: 'reflection' | 'curator'
  title: string
  createdAt: number
  parentSessionId?: string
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
  tasks: Record<string, TaskRecord>
  internalSessions: Record<string, InternalSessionRecord>
  reflection: {
    lastAtBySession: Record<string, number>
    dayKey?: string
    countToday: number
  }
}

export interface InboundMessage {
  chatId: string
  userId: string
  username?: string
  text: string
  messageId: number
  requestId: string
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
