import type { ArisuConfig, TaskRecord } from './types.js'

export interface RankedTask {
  task: TaskRecord
  score: number
}

export interface RouteDecision {
  /** Best active task when confidently matched. */
  task?: TaskRecord
  score: number
  secondScore: number
  /** Best expired/archived task that should only be used as reference. */
  reference?: TaskRecord
  referenceScore: number
  /** Human-readable reason for logs and debugging. */
  reason: string
}

export function tokenize(text: string): string[] {
  const normalized = String(text ?? '')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .trim()
  if (!normalized) return []
  const tokens = new Set<string>()
  for (const part of normalized.split(/\s+/)) {
    if (!part) continue
    const matches = part.match(/[a-z0-9][a-z0-9._-]*|[\u4e00-\u9fff]+/g) ?? []
    for (const match of matches) {
      if (/^[a-z0-9]/.test(match)) {
        if (match.length >= 2) tokens.add(match)
        continue
      }
      const chars = [...match]
      if (chars.length === 1) {
        tokens.add(chars[0]!)
        continue
      }
      for (let i = 0; i < chars.length - 1; i++) tokens.add(chars[i]! + chars[i + 1]!)
      if (chars.length <= 4) tokens.add(match)
    }
  }
  return [...tokens]
}

function tokenSet(text: string | undefined): Set<string> {
  return new Set(tokenize(text ?? ''))
}

export function scoreTaskForMessage(message: string, task: TaskRecord): number {
  const raw = String(message ?? '').toLowerCase()
  const messageTokens = tokenize(message)
  if (messageTokens.length === 0) return 0
  const titleLower = (task.title ?? '').toLowerCase().trim()
  const titleTokens = tokenSet(task.title)
  const keywordTokens = tokenSet((task.keywords ?? []).join(' '))
  const descriptionTokens = tokenSet(task.description ?? task.prompt ?? '')
  const summaryTokens = tokenSet(task.summary ?? '')
  let weighted = 0
  let decisive = 0
  for (const token of messageTokens) {
    let weight = 0
    if (titleTokens.has(token)) weight = 1
    else if (keywordTokens.has(token)) weight = 0.9
    else if (descriptionTokens.has(token)) weight = 0.5
    else if (summaryTokens.has(token)) weight = 0.3
    if (weight > 0) {
      weighted += weight
      if (weight >= 0.9) decisive += 1
    }
  }
  const denom = Math.max(1, Math.min(messageTokens.length, 10))
  const coverage = Math.min(1, weighted / denom)
  let score = coverage * 0.75

  let phraseHits = 0
  for (const keyword of task.keywords ?? []) {
    const norm = String(keyword ?? '').toLowerCase().trim()
    if (norm.length < 2) continue
    if (raw.includes(norm)) {
      phraseHits += norm.length >= 4 ? 1 : 0.6
    }
  }
  score += Math.min(0.5, phraseHits * 0.25)

  if (titleLower.length >= 4 && (raw.includes(titleLower) || (raw.length >= 4 && titleLower.includes(raw)))) {
    score += 0.2
  }
  if (decisive >= 2) score += Math.min(0.25, (decisive - 1) * 0.1)
  return Math.round(Math.min(1, score) * 10000) / 10000
}

export function rankTasksForMessage(message: string, tasks: readonly TaskRecord[]): RankedTask[] {
  return tasks
    .map(task => ({ task, score: scoreTaskForMessage(message, task) }))
    .sort((a, b) => b.score - a.score)
}

export function chooseRoute(
  message: string,
  activeTasks: readonly TaskRecord[],
  referenceTasks: readonly TaskRecord[],
  config: Pick<ArisuConfig, 'routing'>,
): RouteDecision {
  const activeRanked = rankTasksForMessage(message, activeTasks)
  const referenceRanked = rankTasksForMessage(message, referenceTasks)
  const bestActive = activeRanked[0]
  const secondActive = activeRanked[1]
  const bestReference = referenceRanked[0]
  const threshold = config.routing.autoRouteThreshold
  const margin = config.routing.autoRouteMargin
  const activeQualifies = Boolean(
    config.routing.autoRoute &&
    bestActive &&
    bestActive.score >= threshold &&
    bestActive.score - (secondActive?.score ?? 0) >= margin,
  )
  if (activeQualifies) {
    return {
      task: bestActive!.task,
      score: bestActive!.score,
      secondScore: secondActive?.score ?? 0,
      reference: bestReference?.task,
      referenceScore: bestReference?.score ?? 0,
      reason: 'active-match',
    }
  }
  const referenceQualifies = Boolean(
    bestReference &&
    bestReference.score >= threshold &&
    bestReference.score - (referenceRanked[1]?.score ?? 0) >= margin,
  )
  if (referenceQualifies) {
    return {
      score: bestActive?.score ?? 0,
      secondScore: secondActive?.score ?? 0,
      reference: bestReference!.task,
      referenceScore: bestReference!.score,
      reason: 'reference-match',
    }
  }
  return {
    score: bestActive?.score ?? 0,
    secondScore: secondActive?.score ?? 0,
    reference: bestReference?.task,
    referenceScore: bestReference?.score ?? 0,
    reason: config.routing.autoRoute ? 'unmatched-or-ambiguous' : 'auto-route-disabled',
  }
}
