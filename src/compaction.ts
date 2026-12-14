import type { ArisuConfig } from './types.js'
import type { StateStore } from './state.js'
import type { Logger } from './logger.js'
import type { SessionManager } from './sessions.js'
import type { TaskManager } from './tasks.js'
import type { ReflectionManager } from './reflection.js'
import { buildTopicDirectorySection, buildTopicOffloadPrompt, buildHistoryImportPrompt } from './prompts.js'
import { computeForkPlan, findForkBoundaryBefore, formatTurnTranscript, parseTurnSelection, parseTurns, type ParsedTurn } from './sessionLog.js'
import { migrateReplyRoutesAfterOffload, recordOffloadAnchor } from './offloads.js'
import { errorMessage, randomId, truncate } from './util.js'

export interface MainCompactorHost {
  config: ArisuConfig
  state: StateStore
  logger: Logger
  sessions: SessionManager
  tasks: TaskManager
  reflection: ReflectionManager
  /** Optional avatar/workspace service for best-effort cleanup of failed topic sessions. */
  archiveSession?(sessionId: string): Promise<void>
}

export interface OffloadFromMainInput {
  title: string
  description?: string
  keywords?: unknown
  summary?: string
  continuation?: string
  dropTurns?: number
  assemble?: boolean
  deliverReply?: boolean
  telegramChats?: string[]
  callerSessionId?: string
  countAsUserMessage?: boolean
}

/** One archive target for `offloadMovesFromMain`: a set of main-session turns. */
export interface OffloadMoveInput {
  /** 1-based main-session turn numbers. Accepts [1,2], "3-8", "1,2,5-7" or mixed arrays. */
  turns?: unknown
  /** Existing topic/task id (or session id) to merge the turns into. */
  topicId?: string
  /** Snake-case alias accepted from tool arguments. */
  topic_id?: string
  /** New-topic metadata, used when `topicId` is omitted. */
  title?: string
  description?: string
  keywords?: unknown
  summary?: string
  continuation?: string
  /** Schedule ids created by these turns; normally inferred from the turn's time range. */
  scheduleIds?: unknown
  schedule_ids?: unknown
}

export interface OffloadMovesInput {
  moves: OffloadMoveInput[]
  assemble?: boolean
  callerSessionId?: string
  telegramChats?: string[]
}

interface ResolvedMove {
  turns: ParsedTurn[]
  turnNumbers: number[]
  topicId?: string
  title?: string
  description?: string
  keywords?: unknown
  summary?: string
  continuation?: string
  scheduleIds: string[]
  taskId?: string
  sessionId?: string
  created: boolean
  delivered: boolean
  requestId?: string
}

function parseScheduleIdList(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (Array.isArray(value)) return value.flatMap(parseScheduleIdList)
  if (typeof value === 'string') return value.split(/[,，\s]+/).map(item => item.trim()).filter(Boolean)
  return []
}

export class MainCompactor {
  constructor(private readonly host: MainCompactorHost) {}

  private async readEvents(sessionId: string) {
    const events = await this.host.sessions.readSessionEvents(sessionId)
    if (!events || events.length === 0) throw new Error(`无法读取主会话 ${sessionId} 的事件记录，不能执行 fork 回退`)
    return events
  }

  private setHandoff(summary: string, fromSessionId: string, toSessionId: string, topicIds: string[] = []): void {
    this.host.state.mutate(data => {
      data.lifecycle.handoff = {
        summary,
        updatedAt: Date.now(),
        fromSessionId,
        toSessionId,
        ...(topicIds.length > 0 ? { topicIds } : {}),
      }
    })
  }

  private scheduleAssembler(input: {
    reason: string
    fromSessionId: string
    toSessionId: string
    transcript: string
    topicIds?: string[]
  }): void {
    if (!this.host.config.lifecycle.assemblerEnabled) return
    const topicsText = buildTopicDirectorySection(Object.values(this.host.state.data.tasks), { maxItems: 30 })
    void this.host.reflection.assembleMainContext({
      reason: input.reason,
      fromSessionId: input.fromSessionId,
      toSessionId: input.toSessionId,
      transcript: input.transcript,
      topicsText,
    }).then(async (assembled) => {
      const text = assembled.trim()
      if (!text) return
      const current = this.host.state.data.lifecycle.handoff
      if (current?.toSessionId && current.toSessionId !== input.toSessionId) {
        this.host.logger.info(`忽略过期的主会话交接拼装结果（当前主会话=${current.toSessionId}）`)
        return
      }
      this.host.state.mutate(data => {
        const previous = data.lifecycle.handoff
        data.lifecycle.handoff = {
          summary: text,
          updatedAt: Date.now(),
          fromSessionId: input.fromSessionId,
          toSessionId: input.toSessionId,
          ...(input.topicIds && input.topicIds.length > 0 ? { topicIds: input.topicIds } : previous?.topicIds ? { topicIds: previous.topicIds } : {}),
        }
      })
      await this.host.state.save().catch(() => {})
      this.host.logger.appendJsonl('compaction.jsonl', {
        type: 'assembler_done',
        fromSessionId: input.fromSessionId,
        toSessionId: input.toSessionId,
        reason: input.reason,
        summary: truncate(text, 800),
      })
      this.host.logger.info(`主会话交接拼装完成：${input.toSessionId}`)
    }).catch(error => {
      this.host.logger.warn(`主会话交接拼装失败（保留基础交接摘要）：${errorMessage(error)}`)
      this.host.logger.appendJsonl('compaction.jsonl', {
        type: 'assembler_error',
        fromSessionId: input.fromSessionId,
        toSessionId: input.toSessionId,
        error: errorMessage(error),
      })
    })
  }

  async offloadFromMain(input: OffloadFromMainInput): Promise<Record<string, unknown>> {
    const title = input.title.trim()
    if (!title) throw new Error('title 不能为空')
    const sourceSessionId = input.callerSessionId || await this.host.sessions.mainIdOrCreate(3)
    const currentMain = this.host.state.data.roleSessions.main
    if (currentMain && sourceSessionId !== currentMain) {
      throw new Error(`只能在当前主会话上 offload（当前主会话=${currentMain}，调用方=${sourceSessionId}）`)
    }
    const dropTurns = input.dropTurns ?? 1
    const events = await this.readEvents(sourceSessionId)
    const plan = computeForkPlan(events, dropTurns)
    const topicDraft = await this.host.tasks.createTopic({
      title,
      description: input.description,
      prompt: input.description || title,
      keywords: input.keywords,
      summary: input.summary ?? (plan.transcript ? `由主会话移交：${truncate(plan.transcript.replace(/\s+/g, ' '), 500)}` : undefined),
      originSessionId: sourceSessionId,
      countAsUserMessage: input.countAsUserMessage ?? false,
    })
    if (input.countAsUserMessage) {
      await this.host.tasks.markTaskActivity(topicDraft.task.id, Date.now(), { user: true })
    }
    let fork: { oldSessionId: string; newSessionId: string }
    try {
      fork = await this.host.sessions.forkMain({
        atSeq: plan.atSeq,
        reason: `offload-topic:${topicDraft.task.id}`,
      })
    } catch (error) {
      // Roll back the just-created topic record/session if the main fork fails.
      this.host.state.mutate(data => { delete data.tasks[topicDraft.task.id] })
      await this.host.state.save().catch(() => {})
      if (topicDraft.sessionId && this.host.archiveSession) {
        await this.host.archiveSession(topicDraft.sessionId).catch(() => {})
      }
      throw error
    }
    const deterministicHandoff = [
      `主会话刚刚完成一次话题 offload 与 fork 回退（移出 ${plan.droppedTurns.length} 个回合，回退到事件 seq=${plan.atSeq}）。`,
      `新话题「${topicDraft.task.title}」已移交独立会话：topic_id=${topicDraft.task.id}，session_id=${topicDraft.sessionId}。`,
      '请继续保持主会话聚焦；已有话题/任务都列在上方会话目录中。',
    ].join('\n')
    this.setHandoff(deterministicHandoff, fork.oldSessionId, fork.newSessionId, [topicDraft.task.id])
    let anchorId: string | undefined
    this.host.state.mutate(data => {
      anchorId = recordOffloadAnchor(data, {
        taskId: topicDraft.task.id,
        sessionId: topicDraft.sessionId!,
        sourceSessionId,
        newMainSessionId: fork.newSessionId,
        atSeq: plan.atSeq,
        turns: plan.droppedTurns,
        kind: 'offload',
      }).id
      migrateReplyRoutesAfterOffload(data, fork.oldSessionId, [{
        taskId: topicDraft.task.id,
        sessionId: topicDraft.sessionId!,
        turns: plan.droppedTurns,
      }])
    })
    await this.host.state.save().catch(() => {})

    const prompt = buildTopicOffloadPrompt({
      title: topicDraft.task.title,
      description: topicDraft.task.description,
      summary: input.summary,
      continuation: input.continuation,
      transcript: plan.transcript,
    })
    const requestId = `arisu:topic-offload:${topicDraft.task.id}:${randomId()}`
    let deliveryError: string | undefined
    try {
      const chats = input.telegramChats ?? []
      if (input.deliverReply && chats.length > 0) {
        await this.host.sessions.sendPromptWithTelegram(topicDraft.sessionId, requestId, prompt, chats, {
          text: plan.droppedTurns.flatMap(turn => turn.userTexts).join('\n') || topicDraft.task.title,
          correction: false,
        })
      } else {
        await this.host.sessions.sendPrompt(topicDraft.sessionId, requestId, prompt, 'queue')
      }
    } catch (error) {
      deliveryError = errorMessage(error)
      this.host.logger.warn(`话题 ${topicDraft.task.id} 移交提示发送失败：${deliveryError}`)
    }
    if (input.deliverReply && input.callerSessionId) {
      this.host.sessions.suppressCurrentTurnReply(input.callerSessionId)
    }
    this.host.logger.appendJsonl('compaction.jsonl', {
      type: 'offload',
      sourceSessionId,
      oldMainSessionId: fork.oldSessionId,
      newMainSessionId: fork.newSessionId,
      topicId: topicDraft.task.id,
      topicSessionId: topicDraft.sessionId,
      atSeq: plan.atSeq,
      droppedTurns: plan.droppedTurns.length,
      deliverReply: Boolean(input.deliverReply),
    })
    if (input.assemble !== false) {
      this.scheduleAssembler({
        reason: `offload topic ${topicDraft.task.id} (${topicDraft.task.title})`,
        fromSessionId: fork.oldSessionId,
        toSessionId: fork.newSessionId,
        transcript: plan.transcript,
        topicIds: [topicDraft.task.id],
      })
    }
    return {
      ok: true,
      topic: this.host.tasks.publicTask(topicDraft.task),
      topic_id: topicDraft.task.id,
      session_id: topicDraft.sessionId,
      old_main_session_id: fork.oldSessionId,
      new_main_session_id: fork.newSessionId,
      at_seq: plan.atSeq,
      dropped_turns: plan.droppedTurns.length,
      transcript_excerpt: truncate(plan.transcript, 1500),
      handoff: deterministicHandoff,
      offload_anchor_id: anchorId,
      ...(deliveryError ? { delivery_error: deliveryError } : {}),
    }
  }

  /**
   * Batch-archive arbitrary main-session turns into their own threads.
   *
   * Each move either merges its transcript into an existing topic/task session
   * (`topicId`) or creates a new topic (`title`, ...). All turns from the
   * earliest moved turn onward are cut from the main session with one DSH fork
   * (and the main role mapping is switched), so a maintenance pass can clean a
   * main session that accumulated several unrelated topics. The new main only
   * sees the topic directory and the handoff summary assembled from the moved
   * transcripts.
   */
  async offloadMovesFromMain(input: OffloadMovesInput): Promise<Record<string, unknown>> {
    const sourceSessionId = input.callerSessionId || await this.host.sessions.mainIdOrCreate(3)
    const currentMain = this.host.state.data.roleSessions.main
    if (currentMain && sourceSessionId !== currentMain) {
      throw new Error(`只能在当前主会话上 offload（当前主会话=${currentMain}，调用方=${sourceSessionId}）`)
    }
    const rawMoves = Array.isArray(input.moves) ? input.moves : []
    if (rawMoves.length === 0) throw new Error('moves 不能为空：至少给出一个要归档的话题回合段')

    const events = await this.readEvents(sourceSessionId)
    if (!events || events.length === 0) throw new Error(`无法读取主会话 ${sourceSessionId} 的事件记录，不能执行 fork 回退`)
    const parsedTurns = parseTurns(events)
    if (parsedTurns.length === 0) throw new Error('主会话还没有可归档的回合')
    const byNumber = new Map<number, ParsedTurn>()
    for (const turn of parsedTurns) {
      if (byNumber.has(turn.turn)) throw new Error(`主会话回合号重复：${turn.turn}`)
      byNumber.set(turn.turn, turn)
    }

    // Validate every move and every target before mutating anything.
    const seen = new Set<number>()
    const resolved: ResolvedMove[] = []
    for (const raw of rawMoves) {
      if (!raw || typeof raw !== 'object') throw new Error('moves 的每一项必须是对象')
      const turnNumbers = parseTurnSelection(raw.turns)
      for (const n of turnNumbers) {
        if (!byNumber.has(n)) throw new Error(`回合 ${n} 不存在（当前主会话共 ${parsedTurns.length} 个回合）`)
        if (seen.has(n)) throw new Error(`回合 ${n} 被多个 move 重复选中`)
        seen.add(n)
      }
      const rawTopicId = typeof raw.topicId === 'string' && raw.topicId.trim()
        ? raw.topicId.trim()
        : typeof raw.topic_id === 'string' && raw.topic_id.trim()
          ? raw.topic_id.trim()
          : undefined
      const topicId = rawTopicId
      const scheduleIds = [...new Set([...parseScheduleIdList(raw.scheduleIds), ...parseScheduleIdList(raw.schedule_ids)])]
      if (topicId) {
        const target = this.host.tasks.findByReference(topicId)
        if (!target) throw new Error(`找不到要并入的话题/任务：${topicId}`)
        if (target.status === 'cancelled' || (target.status === 'archived' && target.archivedReason !== 'expired')) {
          throw new Error(`话题/任务 ${target.id} 当前状态为 ${target.status}，不能并入历史`)
        }
        if (!target.sessionId) throw new Error(`话题/任务 ${target.id} 还没有会话，不能并入历史`)
        resolved.push({
          turns: [...turnNumbers].sort((a, b) => a - b).map(n => byNumber.get(n)!),
          turnNumbers: [...turnNumbers].sort((a, b) => a - b),
          topicId: target.id,
          taskId: target.id,
          sessionId: target.sessionId,
          scheduleIds,
          created: false,
          delivered: false,
        })
      } else {
        const title = typeof raw.title === 'string' ? raw.title.trim() : ''
        if (!title) throw new Error('每个 move 需要 topicId（并入已有话题/任务）或 title（新建话题）')
        resolved.push({
          turns: [...turnNumbers].sort((a, b) => a - b).map(n => byNumber.get(n)!),
          turnNumbers: [...turnNumbers].sort((a, b) => a - b),
          title,
          ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
          keywords: raw.keywords,
          ...(typeof raw.summary === 'string' ? { summary: raw.summary } : {}),
          ...(typeof raw.continuation === 'string' ? { continuation: raw.continuation } : {}),
          scheduleIds,
          created: false,
          delivered: false,
        })
      }
    }

    const allMoved = [...seen].sort((a, b) => a - b)
    if (allMoved.length === 0) throw new Error('没有选中任何回合')
    const earliest = allMoved[0]!
    const earliestTurn = byNumber.get(earliest)!
    // Never cut directly at turn.startSeq - 1: that event is usually the
    // agent/inbox/spliced insertion of the user message, which a DSH fork
    // would inherit as a pending message in the new main.
    const atSeq = findForkBoundaryBefore(events, earliestTurn.startSeq)
    if (atSeq < 0 || !events.some(event => event.seq === atSeq)) {
      throw new Error(`无法回退：回合 ${earliest} 之前没有可用的事件边界（seq=${atSeq}）`)
    }
    const droppedTurns = parsedTurns.filter(t => t.startSeq > atSeq)
    const droppedNumbers = droppedTurns.map(t => t.turn)
    const unassignedDropped = droppedNumbers.filter(n => !seen.has(n))
    const droppedTranscript = formatTurnTranscript(
      droppedTurns,
      8000,
    )

    // Create new topics first (so a failure leaves main untouched).
    const created: ResolvedMove[] = []
    const delivered: ResolvedMove[] = []
    let primaryError: unknown
    try {
      for (const move of resolved) {
        if (move.topicId) continue
        const createdTopic = await this.host.tasks.createTopic({
          title: move.title!,
          description: move.description,
          prompt: move.description || move.title!,
          keywords: move.keywords,
          summary: move.summary ?? `由主会话回合 ${move.turnNumbers.join(', ')} 归档而来`,
          originSessionId: sourceSessionId,
          countAsUserMessage: false,
        })
        move.taskId = createdTopic.task.id
        move.sessionId = createdTopic.sessionId
        move.created = true
        created.push(move)
      }
      for (const move of resolved) {
        const transcript = formatTurnTranscript(move.turns, 6000)
        if (move.created) {
          const requestId = `arisu:topic-offload:${move.taskId}:${randomId()}`
          move.requestId = requestId
          const prompt = buildTopicOffloadPrompt({
            title: move.title!,
            description: move.description,
            summary: move.summary,
            continuation: move.continuation,
            transcript,
          })
          await this.host.sessions.sendPrompt(move.sessionId!, requestId, prompt, 'queue')
        } else {
          const requestId = `arisu:history-import:${move.taskId}:${randomId()}`
          move.requestId = requestId
          const target = this.host.tasks.findByReference(move.taskId!)
          const prompt = buildHistoryImportPrompt({
            title: target?.title ?? move.topicId ?? '',
            transcript,
            fromSessionId: sourceSessionId,
          })
          await this.host.sessions.sendPrompt(move.sessionId!, requestId, prompt, 'queue')
        }
        move.delivered = true
        delivered.push(move)
      }
    } catch (error) {
      primaryError = error
      // Roll back topics created by this failed batch; main was never forked.
      for (const move of created) {
        this.host.state.mutate(data => { delete data.tasks[move.taskId!] })
        if (move.sessionId && this.host.archiveSession) {
          await this.host.archiveSession(move.sessionId).catch(() => {})
        }
      }
      await this.host.state.save().catch(() => {})
      throw primaryError
    }

    const topicIds = resolved.map(move => move.taskId!).filter(Boolean)

    // Schedules created while discussing a topic (e.g. "remind me to ...")
    // target the main session at creation time. Once the turns move to a topic,
    // the schedule must follow them; otherwise the reminder would fire into the
    // clean main and drag the archived topic back in. A schedule belongs to the
    // move whose turn time range contains its createdAt, or to an explicitly
    // listed schedule id for that move.
    const scheduleTargets: Record<string, string> = {}
    const transferredSchedules: Array<{ scheduleId: string; title?: string; topicId: string; sessionId: string }> = []
    const mainSchedules = typeof this.host.sessions.listTargetSchedules === 'function'
      ? await this.host.sessions.listTargetSchedules(sourceSessionId)
      : []
    const explicitOwner = new Map<string, ResolvedMove>()
    for (const move of resolved) {
      for (const scheduleId of move.scheduleIds) explicitOwner.set(scheduleId, move)
    }
    const knownScheduleIds = new Set(mainSchedules.map(item => String(item.id ?? item.record?.id ?? '')).filter(Boolean))
    for (const scheduleId of explicitOwner.keys()) {
      if (!knownScheduleIds.has(scheduleId)) {
        this.host.logger.warn(`归档时指定的定时计划 ${scheduleId} 未指向当前主会话，已忽略`)
      }
    }
    for (const item of mainSchedules) {
      const scheduleId = String(item.id ?? item.record?.id ?? '')
      if (!scheduleId) continue
      let owner = explicitOwner.get(scheduleId)
      if (!owner) {
        const rawCreatedAt = item.createdAt ?? item.record?.createdAt
        const createdAt = typeof rawCreatedAt === 'number' ? rawCreatedAt : Date.parse(String(rawCreatedAt ?? ''))
        if (Number.isFinite(createdAt)) {
          const matches = resolved.filter(move => move.turns.some(turn =>
            turn.startTime !== undefined
            && createdAt >= turn.startTime
            && createdAt <= (turn.endTime ?? turn.startTime),
          ))
          if (matches.length === 1) owner = matches[0]
          else if (matches.length > 1) {
            this.host.logger.warn(`定时计划 ${scheduleId} 同时落在多个待归档回合内，保留到新主会话`)
          }
        }
      }
      if (!owner?.sessionId) continue
      scheduleTargets[scheduleId] = owner.sessionId
      transferredSchedules.push({
        scheduleId,
        ...(typeof item.title === 'string' ? { title: item.title } : {}),
        topicId: owner.taskId!,
        sessionId: owner.sessionId,
      })
    }

    let fork: { oldSessionId: string; newSessionId: string }
    try {
      fork = await this.host.sessions.forkMain({
        atSeq,
        reason: `offload-topics:${topicIds.join(',')}`,
        scheduleTargets,
      })
    } catch (error) {
      for (const move of created) {
        this.host.state.mutate(data => { delete data.tasks[move.taskId!] })
        if (move.sessionId && this.host.archiveSession) {
          await this.host.archiveSession(move.sessionId).catch(() => {})
        }
      }
      await this.host.state.save().catch(() => {})
      throw error
    }

    const firstDropped = droppedTurns[0] ?? earliestTurn
    const deterministicLines = [
      `主会话刚完成一次话题归档：已把 ${resolved.length} 段对话（回合 ${allMoved.join(', ')}）分别移入对应的话题/任务会话，并把主会话 fork 回退到回合 ${firstDropped.turn} 之前。新主会话不再包含这些细节，只保留本摘要与上方话题目录。`,
    ]
    for (const move of resolved) {
      deterministicLines.push(
        `- 回合 ${move.turnNumbers.join(', ')} → ${move.created ? '新话题' : '并入已有话题'}「${this.host.tasks.findByReference(move.taskId!)?.title ?? move.title ?? move.topicId}」：topic_id=${move.taskId}，session_id=${move.sessionId}`,
      )
    }
    if (unassignedDropped.length > 0) {
      deterministicLines.push(`（回合 ${unassignedDropped.join(', ')} 未单独归档，随本次回退一起离开新主会话。）`)
    }
    for (const schedule of transferredSchedules) {
      deterministicLines.push(
        `- 定时计划 ${schedule.scheduleId}${schedule.title ? `「${schedule.title}」` : ''} 已随话题迁移到会话 ${schedule.sessionId}（topic_id=${schedule.topicId}）。`,
      )
    }
    const deterministicHandoff = deterministicLines.join('\n')
    this.setHandoff(deterministicHandoff, fork.oldSessionId, fork.newSessionId, topicIds)
    const anchorIds: string[] = []
    this.host.state.mutate(data => {
      for (const move of resolved) {
        if (!move.taskId || !move.sessionId) continue
        anchorIds.push(recordOffloadAnchor(data, {
          taskId: move.taskId,
          sessionId: move.sessionId,
          sourceSessionId,
          newMainSessionId: fork.newSessionId,
          atSeq,
          turns: move.turns,
          kind: 'offload_batch',
        }).id)
      }
      migrateReplyRoutesAfterOffload(
        data,
        fork.oldSessionId,
        resolved
          .filter(move => move.taskId && move.sessionId)
          .map(move => ({
            taskId: move.taskId!,
            sessionId: move.sessionId!,
            turns: move.turns,
          })),
      )
    })
    await this.host.state.save().catch(() => {})

    this.host.logger.appendJsonl('compaction.jsonl', {
      type: 'offload_topics',
      sourceSessionId,
      oldMainSessionId: fork.oldSessionId,
      newMainSessionId: fork.newSessionId,
      atSeq,
      movedTurns: allMoved,
      droppedTurns: droppedNumbers,
      unassignedDroppedTurns: unassignedDropped,
      moves: resolved.map(move => ({
        topicId: move.taskId,
        sessionId: move.sessionId,
        created: move.created,
        turns: move.turnNumbers,
      })),
      transferredSchedules,
    })

    if (input.assemble !== false) {
      const scheduleNote = transferredSchedules.length > 0
        ? '\n\n（本次归档同时迁移了提醒/定时计划：' + transferredSchedules
          .map(schedule => `${schedule.scheduleId}${schedule.title ? `「${schedule.title}」` : ''} → ${schedule.sessionId}`)
          .join('；') + '）'
        : ''
      this.scheduleAssembler({
        reason: `offload topics (${resolved.map(move => this.host.tasks.findByReference(move.taskId!)?.title ?? move.title ?? move.topicId).join(', ')})`,
        fromSessionId: fork.oldSessionId,
        toSessionId: fork.newSessionId,
        transcript: droppedTranscript + scheduleNote,
        topicIds,
      })
    }

    return {
      ok: true,
      moved_turns: allMoved,
      dropped_turns: droppedNumbers,
      unassigned_dropped_turns: unassignedDropped,
      old_main_session_id: fork.oldSessionId,
      new_main_session_id: fork.newSessionId,
      at_seq: atSeq,
      moves: resolved.map(move => ({
        topic_id: move.taskId,
        session_id: move.sessionId,
        title: this.host.tasks.findByReference(move.taskId!)?.title ?? move.title ?? move.topicId,
        turns: move.turnNumbers,
        created: move.created,
        delivered: move.delivered,
      })),
      transferred_schedules: transferredSchedules.map(schedule => ({
        schedule_id: schedule.scheduleId,
        topic_id: schedule.topicId,
        session_id: schedule.sessionId,
      })),
      offload_anchor_ids: anchorIds,
      handoff: deterministicHandoff,
    }
  }

  async rewindMain(input: {
    callerSessionId?: string
    dropTurns?: number
    reason: string
    assemble?: boolean
    suppressReply?: boolean
    topicIds?: string[]
  }): Promise<Record<string, unknown>> {
    const sourceSessionId = input.callerSessionId || await this.host.sessions.mainIdOrCreate(3)
    const currentMain = this.host.state.data.roleSessions.main
    if (currentMain && sourceSessionId !== currentMain) {
      throw new Error(`只能在当前主会话上 rewind（当前主会话=${currentMain}，调用方=${sourceSessionId}）`)
    }
    const dropTurns = input.dropTurns ?? 1
    const events = await this.readEvents(sourceSessionId)
    const plan = computeForkPlan(events, dropTurns)
    const fork = await this.host.sessions.forkMain({ atSeq: plan.atSeq, reason: input.reason })
    const summary = [
      `主会话已 fork 回退 ${plan.droppedTurns.length} 个回合（到事件 seq=${plan.atSeq}），原因：${input.reason}。`,
      ...(input.topicIds && input.topicIds.length > 0 ? [`相关话题/任务：${input.topicIds.join(', ')}。`] : []),
      '已有话题/任务都列在上方会话目录中。',
    ].join('\n')
    this.setHandoff(summary, fork.oldSessionId, fork.newSessionId, input.topicIds ?? [])
    let anchorId: string | undefined
    if (plan.droppedTurns.length > 0 && input.topicIds?.length === 1) {
      const target = this.host.tasks.findByReference(input.topicIds[0]!)
      if (target?.sessionId) {
        this.host.state.mutate(data => {
          anchorId = recordOffloadAnchor(data, {
            taskId: target.id,
            sessionId: target.sessionId!,
            sourceSessionId,
            newMainSessionId: fork.newSessionId,
            atSeq: plan.atSeq,
            turns: plan.droppedTurns,
            kind: 'route',
          }).id
          migrateReplyRoutesAfterOffload(data, fork.oldSessionId, [{
            taskId: target.id,
            sessionId: target.sessionId!,
            turns: plan.droppedTurns,
          }])
        })
      }
    }
    await this.host.state.save().catch(() => {})
    if (input.suppressReply !== false && input.callerSessionId) {
      this.host.sessions.suppressCurrentTurnReply(input.callerSessionId)
    }
    this.host.logger.appendJsonl('compaction.jsonl', {
      type: 'rewind',
      oldMainSessionId: fork.oldSessionId,
      newMainSessionId: fork.newSessionId,
      atSeq: plan.atSeq,
      droppedTurns: plan.droppedTurns.length,
      reason: input.reason,
    })
    if (input.assemble) {
      this.scheduleAssembler({
        reason: input.reason,
        fromSessionId: fork.oldSessionId,
        toSessionId: fork.newSessionId,
        transcript: plan.transcript,
        topicIds: input.topicIds,
      })
    }
    return {
      ok: true,
      old_main_session_id: fork.oldSessionId,
      new_main_session_id: fork.newSessionId,
      at_seq: plan.atSeq,
      dropped_turns: plan.droppedTurns.length,
      transcript_excerpt: truncate(plan.transcript, 1500),
      ...(anchorId ? { offload_anchor_id: anchorId } : {}),
      handoff: summary,
    }
  }
}
