import type { OffloadAnchor, StateData } from './types.js'
import type { ParsedTurn } from './sessionLog.js'
import { appendOffloadAnchor } from './state.js'
import { randomId, truncate } from './util.js'

export interface OffloadAnchorInput {
  taskId: string
  sessionId: string
  sourceSessionId: string
  newMainSessionId?: string
  atSeq?: number
  turns: ParsedTurn[]
  kind?: OffloadAnchor['kind']
  now?: number
}

/**
 * Build the compact, message-level anchor stored for every offload. The
 * excerpts intentionally stay small: they are fed to the lightweight intake
 * router and quoted back to the target topic session as a continuation pointer.
 */
export function createOffloadAnchor(input: OffloadAnchorInput): OffloadAnchor {
  const userTexts = [...new Set(input.turns.flatMap(turn => turn.userTexts).map(text => text.trim()).filter(Boolean))]
  const assistantTexts = [...new Set(input.turns.flatMap(turn => turn.assistantTexts).map(text => text.trim()).filter(Boolean))]
  const userText = truncate(userTexts.join('\n').replace(/[ \t]+/g, ' '), 1200)
  const assistantText = truncate(assistantTexts.join('\n').replace(/[ \t]+/g, ' '), 1000)
  return {
    id: randomId('of-'),
    at: input.now ?? Date.now(),
    taskId: input.taskId,
    sessionId: input.sessionId,
    sourceSessionId: input.sourceSessionId,
    ...(input.newMainSessionId ? { newMainSessionId: input.newMainSessionId } : {}),
    ...(input.atSeq !== undefined ? { atSeq: input.atSeq } : {}),
    turns: [...new Set(input.turns.map(turn => turn.turn))].sort((a, b) => a - b),
    userText,
    ...(assistantText ? { assistantText } : {}),
    kind: input.kind ?? 'offload',
  }
}

export function recordOffloadAnchor(data: StateData, input: OffloadAnchorInput): OffloadAnchor {
  const anchor = createOffloadAnchor(input)
  appendOffloadAnchor(data, anchor)
  return anchor
}

export interface OffloadRouteTarget {
  taskId: string
  sessionId: string
  turns: Array<Pick<ParsedTurn, 'turn' | 'startTime' | 'endTime'>>
}

function inTurnSpan(at: number, turn: Pick<ParsedTurn, 'startTime' | 'endTime'>): boolean {
  if (turn.startTime === undefined) return false
  const end = turn.endTime ?? turn.startTime
  return at >= turn.startTime && at <= end
}

/**
 * After a main fork, replies to messages produced by the moved turns should go
 * to the topic session that now owns that content, not to the fresh main.
 * Prefer the exact turn number; fall back to the turn's event timestamps for
 * routes recorded before turn numbers were tracked.
 */
export function migrateReplyRoutesAfterOffload(
  data: StateData,
  oldMainSessionId: string,
  targets: OffloadRouteTarget[],
): number {
  let migrated = 0
  for (const route of Object.values(data.routing.recentRoutes)) {
    if (route.role !== 'main' || route.sessionId !== oldMainSessionId) continue
    let target: OffloadRouteTarget | undefined
    if (route.turn !== undefined) {
      target = targets.find(item => item.turns.some(turn => turn.turn === route.turn))
    } else {
      const matches = targets.filter(item => item.turns.some(turn => inTurnSpan(route.at, turn)))
      if (matches.length === 1) target = matches[0]
    }
    if (!target) continue
    route.sessionId = target.sessionId
    route.role = 'task'
    route.taskId = target.taskId
    migrated += 1
  }
  return migrated
}
