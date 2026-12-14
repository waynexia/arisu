import { pickTextBlocks, truncate } from './util.js'

export interface SessionEventLike {
  type: string
  seq: number
  time?: number
  data?: any
  surfaceOp?: any
}

export interface ParsedTurn {
  turn: number
  startSeq: number
  endSeq?: number
  /** Wall-clock time of the turn/start event, used to match schedule ownership. */
  startTime?: number
  /** Wall-clock time of the turn/end event (or the latest event seen in the turn). */
  endTime?: number
  userTexts: string[]
  assistantTexts: string[]
  toolNames: string[]
}

export interface ForkPlan {
  atSeq: number
  keptTurnCount: number
  droppedTurns: ParsedTurn[]
  transcript: string
  turns: ParsedTurn[]
}

function eventText(data: any, kind: 'user' | 'assistant'): string {
  if (!data) return ''
  if (kind === 'assistant') {
    return pickTextBlocks(data.message?.content) || pickTextBlocks(data.content)
  }
  return pickTextBlocks(data.content) || pickTextBlocks(data.message?.content)
}

/** Split a DSH session event log into user turns by turn/start and turn/end markers. */
export function parseTurns(events: readonly SessionEventLike[]): ParsedTurn[] {
  const turns: ParsedTurn[] = []
  let current: ParsedTurn | undefined
  const sorted = [...events].sort((a, b) => a.seq - b.seq)
  for (const event of sorted) {
    if (!event || typeof event.type !== 'string') continue
    const data = event.data ?? {}
    if (event.type === 'turn/start') {
      current = {
        turn: Number(data.turn ?? turns.length + 1),
        startSeq: event.seq,
        ...(typeof event.time === 'number' ? { startTime: event.time, endTime: event.time } : {}),
        userTexts: [],
        assistantTexts: [],
        toolNames: [],
      }
      turns.push(current)
      continue
    }
    if (event.type === 'turn/end') {
      if (current) {
        current.endSeq = event.seq
        if (typeof event.time === 'number') current.endTime = event.time
        current = undefined
      }
      continue
    }
    if (!current && (event.type === 'user/message' || event.type === 'assistant/message')) {
      current = {
        turn: turns.length + 1,
        startSeq: event.seq,
        ...(typeof event.time === 'number' ? { startTime: event.time, endTime: event.time } : {}),
        userTexts: [],
        assistantTexts: [],
        toolNames: [],
      }
      turns.push(current)
    }
    if (!current) continue
    if (typeof event.time === 'number') {
      if (current.startTime === undefined) current.startTime = event.time
      current.endTime = event.time
    }
    if (event.type === 'user/message') {
      if (event.surfaceOp === undefined || event.surfaceOp === 'append') {
        const text = eventText(data, 'user')
        if (text) current.userTexts.push(text)
      }
    } else if (event.type === 'assistant/message') {
      const text = eventText(data, 'assistant')
      if (text) current.assistantTexts.push(text)
    } else if (event.type === 'tool/call') {
      const name = typeof data.name === 'string' ? data.name : 'unknown'
      current.toolNames.push(name)
    }
  }
  return turns
}

export function formatTurnTranscript(turns: readonly ParsedTurn[], maxChars = 6000): string {
  const chunks: string[] = []
  for (const turn of turns) {
    const lines: string[] = [`—— 回合 ${turn.turn} ——`]
    for (const text of turn.userTexts) lines.push(`用户：${text}`)
    if (turn.toolNames.length > 0) {
      const unique = [...new Set(turn.toolNames)]
      lines.push(`（工具：${unique.join(', ')}）`)
    }
    for (const text of turn.assistantTexts) lines.push(`Arisu：${text}`)
    if (lines.length > 1) chunks.push(lines.join('\n'))
  }
  return truncate(chunks.join('\n\n'), maxChars)
}

interface InboxQueues {
  'next-turn': unknown[]
  'next-step': unknown[]
}

/**
 * Find the newest safe inclusive fork boundary strictly before `startSeq`.
 *
 * A DSH fork inherits every event up to and including the boundary, including
 * pending inbox messages. The event immediately before a turn/start is usually
 * an `agent/inbox/spliced` insertion carrying that turn's user message: cutting
 * there would leak the archived request into the new main as a pending message.
 * Walk the log like the inbox projection and only accept a boundary where no
 * turn is open and both inbox queues are empty.
 */
export function findForkBoundaryBefore(events: readonly SessionEventLike[], startSeq: number): number {
  const sorted = [...events].sort((a, b) => a.seq - b.seq)
  const queues: InboxQueues = { 'next-turn': [], 'next-step': [] }
  let insideTurn = false
  let boundary = -1
  for (const event of sorted) {
    if (!event || event.seq >= startSeq) break
    const data = event.data ?? {}
    if (event.type === 'turn/start') {
      insideTurn = true
    } else if (event.type === 'turn/end') {
      insideTurn = false
    } else if (event.type === 'agent/inbox/spliced') {
      const target: keyof InboxQueues = data.target === 'next-step' ? 'next-step' : 'next-turn'
      const queue = queues[target]
      const start = Number.isInteger(data.start) ? data.start : 0
      const removed = Number.isInteger(data.removedCount) ? data.removedCount : 0
      const inserted = Array.isArray(data.inserted) ? data.inserted : []
      if (start >= 0 && start <= queue.length && removed >= 0 && start + removed <= queue.length) {
        queue.splice(start, removed, ...inserted)
      }
    }
    if (!insideTurn && queues['next-turn'].length === 0 && queues['next-step'].length === 0) {
      boundary = event.seq
    }
  }
  return boundary
}

/**
 * Compute the inclusive fork boundary that drops the last `dropTurns` turns from
 * the main session suffix, along with the transcript being moved out.
 */
export function computeForkPlan(events: readonly SessionEventLike[], dropTurns: number, transcriptMaxChars = 6000): ForkPlan {
  const count = Math.floor(Number(dropTurns))
  if (!Number.isFinite(count) || count < 1) throw new Error('drop_turns 必须是正整数')
  const turns = parseTurns(events)
  if (turns.length === 0) throw new Error('主会话还没有可回退的回合')
  const dropIndex = turns.length - count
  if (dropIndex < 0) {
    throw new Error(`无法回退 ${count} 个回合：当前主会话只有 ${turns.length} 个回合`)
  }
  const firstDropped = turns[dropIndex]!
  const atSeq = findForkBoundaryBefore(events, firstDropped.startSeq)
  if (atSeq < 0) throw new Error('无法回退：主会话在回合开始前没有可保留的事件边界')
  // A pending message queued earlier may force the boundary before an extra
  // turn. Report every turn that actually leaves the new main.
  const actualDropIndex = turns.findIndex(turn => turn.startSeq > atSeq)
  const droppedTurns = actualDropIndex >= 0 ? turns.slice(actualDropIndex) : []
  if (droppedTurns.length < count) throw new Error(`无法回退：事件边界 seq=${atSeq} 不足以移出 ${count} 个回合`)
  return {
    atSeq,
    keptTurnCount: actualDropIndex >= 0 ? actualDropIndex : turns.length,
    droppedTurns,
    transcript: formatTurnTranscript(droppedTurns, transcriptMaxChars),
    turns,
  }
}

/**
 * Parse a turn selector into sorted, unique 1-based turn numbers. Accepts a
 * single number, an array of numbers, range strings ("3-8"), comma lists
 * ("1,2,5-7") and arrays mixing those forms.
 */
export function parseTurnSelection(spec: unknown): number[] {
  const parts: unknown[] = []
  const collect = (value: unknown): void => {
    if (value === undefined || value === null) return
    if (Array.isArray(value)) {
      for (const item of value) collect(item)
      return
    }
    if (typeof value === 'number') {
      parts.push(value)
      return
    }
    if (typeof value === 'string') {
      for (const piece of value.split(/[,，;；\s]+/)) {
        if (piece) parts.push(piece)
      }
      return
    }
    throw new Error(`无效的回合选择：${String(value)}`)
  }
  collect(spec)
  if (parts.length === 0) throw new Error('turns 不能为空')
  const numbers = new Set<number>()
  for (const part of parts) {
    if (typeof part === 'number') {
      if (!Number.isInteger(part) || part < 1) throw new Error(`无效的回合号：${String(part)}`)
      numbers.add(part)
      continue
    }
    const text = String(part).trim()
    const range = /^(\d+)\s*[-~～]\s*(\d+)$/.exec(text)
    if (range) {
      const from = Number(range[1])
      const to = Number(range[2])
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) {
        throw new Error(`无效的回合范围：${text}`)
      }
      if (to - from > 500) throw new Error(`回合范围过大：${text}`)
      for (let n = from; n <= to; n++) numbers.add(n)
      continue
    }
    if (/^\d+$/.test(text)) {
      const n = Number(text)
      if (!Number.isInteger(n) || n < 1) throw new Error(`无效的回合号：${text}`)
      numbers.add(n)
      continue
    }
    throw new Error(`无效的回合选择：${text}`)
  }
  if (numbers.size === 0) throw new Error('turns 不能为空')
  return [...numbers].sort((a, b) => a - b)
}

/** Render recent human/assistant conversation from a session log, bounded in size. */
export function buildSessionTranscript(events: readonly SessionEventLike[], maxChars = 4000): string {
  const turns = parseTurns(events)
  if (turns.length > 0) return formatTurnTranscript(turns.slice(-40), maxChars)
  const lines: string[] = []
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    if (event.type === 'user/message') {
      const text = eventText(event.data, 'user')
      if (text) lines.push(`用户：${text}`)
    } else if (event.type === 'assistant/message') {
      const text = eventText(event.data, 'assistant')
      if (text) lines.push(`Arisu：${text}`)
    }
  }
  return truncate(lines.join('\n'), maxChars)
}

/** Find the most recent user text in an event log. */
export function extractLastUserText(events: readonly SessionEventLike[]): string | undefined {
  const sorted = [...events].sort((a, b) => b.seq - a.seq)
  for (const event of sorted) {
    if (event.type !== 'user/message') continue
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue
    const text = eventText(event.data, 'user')
    if (text) return text
  }
  return undefined
}
