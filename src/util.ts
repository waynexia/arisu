import { promises as fs } from 'node:fs'
import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomBytes } from 'node:crypto'

export function expandHome(input: string): string {
  if (!input) return input
  if (input === '~') return os.homedir()
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2))
  return input
}

export function randomId(prefix = ''): string {
  return prefix + randomBytes(6).toString('hex')
}

export function nowIso(): string {
  return new Date().toISOString()
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function deepMerge<T>(base: T, override: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return (override === undefined ? base : override) as T
  }
  const result: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue
    if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = deepMerge(result[key], value)
    } else {
      result[key] = value
    }
  }
  return result as T
}

export function ensureDirSync(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
}

export async function readJsonFile<T = unknown>(filePath: string): Promise<T | undefined> {
  try {
    const text = await fs.readFile(filePath, 'utf8')
    return JSON.parse(text) as T
  } catch (error: any) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

export function readJsonFileSync<T = unknown>(filePath: string): T | undefined {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return undefined
  }
}

export async function atomicWriteFile(filePath: string, data: string, mode = 0o600): Promise<void> {
  const dir = path.dirname(filePath)
  ensureDirSync(dir)
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
  await fs.writeFile(tmp, data, { encoding: 'utf8', mode })
  try {
    await fs.rename(tmp, filePath)
  } catch (error) {
    await fs.unlink(tmp).catch(() => {})
    throw error
  }
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 1) return text.slice(0, max)
  return `${text.slice(0, max - 1)}…`
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Split a long Telegram message into chunks under `limit` characters, preferring
 * paragraph and line boundaries while keeping every chunk non-empty.
 */
export function splitText(text: string, limit = 3900): string[] {
  const cleanLimit = Math.max(100, Math.floor(limit))
  const chunks: string[] = []
  let rest = text
  while (rest.length > cleanLimit) {
    let cut = -1
    const window = rest.slice(0, cleanLimit + 1)
    cut = window.lastIndexOf('\n\n')
    if (cut < cleanLimit * 0.45) {
      const lineCut = window.lastIndexOf('\n')
      if (lineCut >= cleanLimit * 0.35) cut = lineCut
    }
    if (cut <= 0) cut = cleanLimit
    let chunk = rest.slice(0, cut)
    rest = rest.slice(cut)
    if (chunk.endsWith('\n\n')) chunk = chunk.replace(/\n+$/, '')
    rest = rest.replace(/^\n+/, '')
    if (chunk.trim().length > 0) chunks.push(chunk)
    else rest = rest.slice(0, rest.length)
  }
  if (rest.length > 0) chunks.push(rest)
  return chunks.length > 0 ? chunks : ['']
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function abortError(message = 'aborted'): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve()

  run<T>(task: () => Promise<T> | T): Promise<T> {
    const next = this.tail.then(task, task)
    this.tail = next.catch(() => {})
    return next
  }
}

export function parseJsonSafe<T = unknown>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T
  } catch {
    return undefined
  }
}

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.floor(value)))
}

export function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

export function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map(item => String(item)).map(item => item.trim()).filter(Boolean)
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** Normalize HH:MM or HH:MM:SS into the HH:MM:SS form DSH Schedule expects. */
export function normalizeClockTime(value: unknown, label = 'time'): string {
  const text = String(value ?? '').trim()
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text)
  if (!match) throw new Error(`${label} 必须形如 HH:MM 或 HH:MM:SS`)
  const hour = Number(match[1])
  const minute = Number(match[2])
  const second = match[3] === undefined ? 0 : Number(match[3])
  if (hour > 23 || minute > 59 || second > 59) throw new Error(`${label} 不是有效时间`)
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`
}

export function pickTextBlocks(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const texts: string[] = []
  for (const block of content) {
    if (block && typeof block === 'object' && (block as any).type === 'text' && typeof (block as any).text === 'string') {
      texts.push((block as any).text)
    }
  }
  return texts.join('\n').trim()
}
