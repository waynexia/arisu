import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { StateData } from './types.js'
import type { Logger } from './logger.js'
import { SerialQueue, atomicWriteFile, ensureDirSync, parseJsonSafe } from './util.js'

function defaultState(): StateData {
  return {
    version: 1,
    createdAt: Date.now(),
    telegram: { offset: 0 },
    tasks: {},
    internalSessions: {},
    reflection: { lastAtBySession: {}, countToday: 0 },
  }
}

function normalizeState(raw: unknown): StateData {
  const base = defaultState()
  if (!raw || typeof raw !== 'object') return base
  const obj = raw as Partial<StateData>
  return {
    ...base,
    ...obj,
    telegram: { ...base.telegram, ...(obj.telegram ?? {}) },
    tasks: { ...(obj.tasks ?? {}) },
    internalSessions: { ...(obj.internalSessions ?? {}) },
    reflection: {
      ...base.reflection,
      ...(obj.reflection ?? {}),
      lastAtBySession: { ...(obj.reflection?.lastAtBySession ?? {}) },
    },
  }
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
