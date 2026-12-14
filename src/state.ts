import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { OffloadAnchor, RoleSessionMap, StateData, TelegramMessageRoute } from './types.js'
import type { Logger } from './logger.js'
import { SerialQueue, atomicWriteFile, ensureDirSync, parseJsonSafe } from './util.js'

export const MAX_RECENT_ROUTES = 300
export const MAX_OFFLOAD_ANCHORS = 80

function defaultState(): StateData {
  return {
    version: 1,
    createdAt: Date.now(),
    telegram: { offset: 0 },
    roleSessions: {},
    tasks: {},
    internalSessions: {},
    reflection: { lastAtBySession: {}, countToday: 0 },
    routing: { recentRoutes: {}, offloads: [] },
    lifecycle: { idleHandledAt: {} },
    mainHistory: [],
  }
}

function normalizeRoleSessions(raw: unknown): RoleSessionMap {
  const result: RoleSessionMap = {}
  if (!raw || typeof raw !== 'object') return result
  const obj = raw as Record<string, unknown>
  if (typeof obj.main === 'string' && obj.main) result.main = obj.main
  if (typeof obj.curator === 'string' && obj.curator) result.curator = obj.curator
  return result
}

function normalizeState(raw: unknown): StateData {
  const base = defaultState()
  if (!raw || typeof raw !== 'object') return base
  const obj = raw as Partial<StateData> & Record<string, unknown>
  const routingRaw = obj.routing && typeof obj.routing === 'object' ? obj.routing : {}
  const lifecycleRaw = obj.lifecycle && typeof obj.lifecycle === 'object' ? obj.lifecycle : {}
  return {
    ...base,
    ...obj,
    telegram: { ...base.telegram, ...(obj.telegram ?? {}) },
    roleSessions: normalizeRoleSessions(obj.roleSessions),
    tasks: { ...(obj.tasks ?? {}) },
    internalSessions: { ...(obj.internalSessions ?? {}) },
    reflection: {
      ...base.reflection,
      ...(obj.reflection ?? {}),
      lastAtBySession: { ...(obj.reflection?.lastAtBySession ?? {}) },
    },
    routing: {
      ...(typeof (routingRaw as any).manualTopicId === 'string' && (routingRaw as any).manualTopicId
        ? { manualTopicId: (routingRaw as any).manualTopicId }
        : {}),
      ...(typeof (routingRaw as any).manualSetAt === 'number' ? { manualSetAt: (routingRaw as any).manualSetAt } : {}),
      recentRoutes: normalizeRecentRoutes((routingRaw as any).recentRoutes),
      offloads: normalizeOffloadAnchors((routingRaw as any).offloads),
    },
    lifecycle: {
      ...(typeof (lifecycleRaw as any).lastSweepAt === 'number' ? { lastSweepAt: (lifecycleRaw as any).lastSweepAt } : {}),
      ...(typeof (lifecycleRaw as any).mainActivityAt === 'number' ? { mainActivityAt: (lifecycleRaw as any).mainActivityAt } : {}),
      ...(typeof (lifecycleRaw as any).mainIdleHandledAt === 'number' ? { mainIdleHandledAt: (lifecycleRaw as any).mainIdleHandledAt } : {}),
      ...(typeof (lifecycleRaw as any).mainSummary === 'string' ? { mainSummary: (lifecycleRaw as any).mainSummary } : {}),
      idleHandledAt: normalizeNumberMap((lifecycleRaw as any).idleHandledAt),
      ...(isHandoff((lifecycleRaw as any).handoff) ? { handoff: (lifecycleRaw as any).handoff } : {}),
    },
    mainHistory: Array.isArray(obj.mainHistory)
      ? obj.mainHistory.filter((item: any) => item && typeof item.sessionId === 'string').map((item: any) => ({
          sessionId: item.sessionId,
          replacedAt: Number(item.replacedAt) || Date.now(),
          reason: typeof item.reason === 'string' ? item.reason : 'unknown',
          ...(typeof item.atSeq === 'number' ? { atSeq: item.atSeq } : {}),
        }))
      : [],
  }
}

function normalizeNumberMap(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
  }
  return out
}

function normalizeRecentRoutes(raw: unknown): Record<string, any> {
  const out: Record<string, any> = {}
  if (!raw || typeof raw !== 'object') return out
  const entries = Object.entries(raw as Record<string, any>)
  for (const [key, value] of entries) {
    if (!value || typeof value !== 'object') continue
    if (typeof value.sessionId !== 'string' || !value.sessionId) continue
    if (value.role !== 'main' && value.role !== 'task') continue
    out[key] = {
      sessionId: value.sessionId,
      role: value.role,
      ...(typeof value.taskId === 'string' && value.taskId ? { taskId: value.taskId } : {}),
      at: typeof value.at === 'number' ? value.at : Date.now(),
      ...(Number.isInteger(value.turn) && value.turn >= 1 ? { turn: value.turn } : {}),
      ...(typeof value.requestId === 'string' && value.requestId ? { requestId: value.requestId } : {}),
    }
  }
  // Bound the reply-to route history to the newest 300 entries.
  const bounded = Object.entries(out).sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0)).slice(0, MAX_RECENT_ROUTES)
  return Object.fromEntries(bounded)
}

function normalizeOffloadAnchors(raw: unknown): OffloadAnchor[] {
  if (!Array.isArray(raw)) return []
  const out: OffloadAnchor[] = []
  for (const value of raw) {
    if (!value || typeof value !== 'object') continue
    const item = value as any
    if (typeof item.id !== 'string' || !item.id) continue
    if (typeof item.taskId !== 'string' || !item.taskId) continue
    if (typeof item.sessionId !== 'string' || !item.sessionId) continue
    if (typeof item.sourceSessionId !== 'string' || !item.sourceSessionId) continue
    const kind = item.kind === 'offload_batch' || item.kind === 'route' ? item.kind : 'offload'
    out.push({
      id: item.id,
      at: typeof item.at === 'number' ? item.at : Date.now(),
      taskId: item.taskId,
      sessionId: item.sessionId,
      sourceSessionId: item.sourceSessionId,
      ...(typeof item.newMainSessionId === 'string' && item.newMainSessionId
        ? { newMainSessionId: item.newMainSessionId }
        : {}),
      ...(typeof item.atSeq === 'number' ? { atSeq: item.atSeq } : {}),
      turns: Array.isArray(item.turns)
        ? [...new Set<number>(
            item.turns
              .map((n: unknown) => Number(n))
              .filter((n: number) => Number.isInteger(n) && n >= 1),
          )].sort((a: number, b: number) => a - b)
        : [],
      userText: typeof item.userText === 'string' ? item.userText : '',
      ...(typeof item.assistantText === 'string' && item.assistantText ? { assistantText: item.assistantText } : {}),
      kind,
    })
  }
  out.sort((a, b) => a.at - b.at)
  return out.slice(-MAX_OFFLOAD_ANCHORS)
}

/** Insert/replace a reply-to route and keep the newest entries only. */
export function addRecentRoute(data: StateData, key: string, route: TelegramMessageRoute): void {
  data.routing.recentRoutes[key] = route
  const entries = Object.entries(data.routing.recentRoutes)
  if (entries.length <= MAX_RECENT_ROUTES) return
  entries
    .sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0))
    .slice(MAX_RECENT_ROUTES)
    .forEach(([staleKey]) => { delete data.routing.recentRoutes[staleKey] })
}

/**
 * Attach the turn number to the reply-to route belonging to an inbound prompt
 * once the DSH user/message event identifies that prompt. This lets a later
 * main fork migrate the message to its offloaded topic without guessing from
 * wall-clock time.
 */
export function stampRecentRouteTurn(data: StateData, requestId: string, turn: number): boolean {
  let changed = false
  for (const route of Object.values(data.routing.recentRoutes)) {
    if (route.requestId !== requestId) continue
    delete route.requestId
    if (route.turn === undefined && Number.isInteger(turn) && turn >= 1) {
      route.turn = turn
      changed = true
    }
  }
  return changed
}

export function appendOffloadAnchor(data: StateData, anchor: OffloadAnchor): void {
  data.routing.offloads = [
    ...data.routing.offloads.filter(item => item.id !== anchor.id),
    anchor,
  ]
    .sort((a, b) => a.at - b.at)
    .slice(-MAX_OFFLOAD_ANCHORS)
}

function isHandoff(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw && typeof raw === 'object' && typeof (raw as any).summary === 'string')
}

export class StateStore {
  readonly filePath: string
  private readonly queue = new SerialQueue()
  data: StateData

  private constructor(stateDir: string, data: StateData, private readonly logger: Logger) {
    this.filePath = path.join(stateDir, 'state.json')
    this.data = data
  }

  static async load(stateDir: string, logger: Logger): Promise<StateStore> {
    ensureDirSync(stateDir)
    const filePath = path.join(stateDir, 'state.json')
    try {
      const text = await fs.readFile(filePath, 'utf8')
      const parsed = parseJsonSafe<StateData>(text)
      if (!parsed) {
        const backup = `${filePath}.corrupt-${Date.now()}`
        await fs.rename(filePath, backup).catch(() => {})
        logger.warn(`状态文件损坏，已备份到 ${backup} 并重新初始化`)
        return new StateStore(stateDir, defaultState(), logger)
      }
      return new StateStore(stateDir, normalizeState(parsed), logger)
    } catch (error: any) {
      if (error?.code !== 'ENOENT') logger.warn(`读取状态文件失败：${error?.message ?? String(error)}`)
      const store = new StateStore(stateDir, defaultState(), logger)
      await store.save()
      return store
    }
  }

  mutate(fn: (data: StateData) => void): void {
    fn(this.data)
  }

  save(): Promise<void> {
    return this.queue.run(async () => {
      const text = `${JSON.stringify(this.data, null, 2)}\n`
      await atomicWriteFile(this.filePath, text, 0o600)
    })
  }

  async update(fn: (data: StateData) => void): Promise<void> {
    this.mutate(fn)
    await this.save()
  }

  flush(): Promise<void> {
    return this.queue.run(async () => {})
  }
}
