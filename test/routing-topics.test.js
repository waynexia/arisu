import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Logger } from '../lib/logger.js'
import { StateStore } from '../lib/state.js'
import { defaultConfig } from '../lib/config.js'
import { TaskManager } from '../lib/tasks.js'
import { TopicRouter } from '../lib/topics.js'
import { chooseRoute, scoreTaskForMessage } from '../lib/routing.js'
import { computeForkPlan, findForkBoundaryBefore, parseTurnSelection, parseTurns } from '../lib/sessionLog.js'

async function setup(triage) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arisu-routing-'))
  const config = defaultConfig()
  config.stateDir = dir
  config.cwd = dir
  const logger = new Logger(dir)
  const state = await StateStore.load(dir, logger)
  await state.update(data => { data.roleSessions.main = 'session-main-test' })
  let counter = 0
  const taskPrompts = []
  const mainPrompts = []
  const suppressed = []
  const transcripts = new Map()
  const currentTurns = new Map()
  const sessions = {
    ensureSession: async (options) => {
      if (options.sessionId) return { agent: {}, sessionId: options.sessionId, created: false }
      const sessionId = `session-task-test-${++counter}`
      await options.onCreated?.(sessionId)
      return { agent: {}, sessionId, created: true }
    },
    sendPrompt: async (sessionId, requestId, text) => {
      taskPrompts.push({ sessionId, requestId, text, chats: [] })
    },
    sendPromptWithTelegram: async (sessionId, requestId, text, chats, options) => {
      taskPrompts.push({ sessionId, requestId, text, chats, options })
    },
    deliverToMain: async (text, requestId) => {
      mainPrompts.push({ sessionId: state.data.roleSessions.main, requestId, text })
    },
    queueToMain: (text, requestId) => {
      mainPrompts.push({ sessionId: state.data.roleSessions.main, requestId, text })
    },
    mainIdOrCreate: async () => state.data.roleSessions.main,
    deliverTelegramMessageTo: async (sessionId, message) => {
      mainPrompts.push({ sessionId, ...message })
    },
    getCurrentTurnContext: (sessionId) => currentTurns.get(sessionId),
    suppressCurrentTurnReply: (sessionId) => { suppressed.push(sessionId) },
    readSessionTranscript: async (sessionId) => transcripts.get(sessionId) ?? '',
    readSessionEvents: async (sessionId) => {
      const turn = currentTurns.get(sessionId)
      if (!turn?.lastUserText) return []
      return [{ type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: turn.lastUserText }] }, surfaceOp: 'append' }]
    },
    resolveRole: (sessionId) => {
      if (sessionId === state.data.roleSessions.main) return { role: 'main', sessionId, preset: 'arisu-main', title: 'Arisu' }
      const task = Object.values(state.data.tasks).find(item => item.sessionId === sessionId)
      if (task) return { role: 'task', sessionId, preset: 'arisu-task', task }
      return undefined
    },
  }
  const ctx = {
    agents: { get: () => undefined, list: () => [] },
    sessionController: { cancel: async () => ({ accepted: true }) },
    workspaceRegistry: { archiveSession: async () => {} },
    schedule: {
      create: async () => ({ id: 'sched-1', status: 'active' }),
      edit: async () => ({ id: 'sched-1', deleted: true }),
      list: async () => ({ items: [] }),
    },
  }
  const tasks = new TaskManager({
    ctx,
    config,
    state,
    logger,
    sessions,
    notifyUser: async () => ({ chatId: '1', chunks: 1 }),
  })
  const rewindCalls = []
  const offloadCalls = []
  const offloadMovesCalls = []
  const compactor = {
    rewindMain: async (opts) => {
      rewindCalls.push(opts)
      return { ok: true, old_main_session_id: 'session-main-test', new_main_session_id: 'session-main-new' }
    },
    offloadFromMain: async (opts) => {
      offloadCalls.push(opts)
      return { ok: true, topic_id: 't-off', session_id: 's-off', new_main_session_id: 'session-main-new' }
    },
    offloadMovesFromMain: async (opts) => {
      offloadMovesCalls.push(opts)
      return { ok: true, moved_turns: [1, 2], new_main_session_id: 'session-main-new' }
    },
  }
  const router = new TopicRouter({ config, state, logger, sessions, tasks, compactor, ...(triage ? { triage } : {}) })
  return {
    dir, config, state, logger, sessions, tasks, router, compactor,
    taskPrompts, mainPrompts, suppressed, transcripts, currentTurns, rewindCalls, offloadCalls, offloadMovesCalls,
  }
}

test('routing scores clear topic matches and rejects ambiguous ones', () => {
  const task = {
    id: 't1',
    title: '北京到东京机票价格监控',
    prompt: '',
    kind: 'topic',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    scheduleIds: [],
    keywords: ['北京到东京', '东京机票', '机票价格'],
    description: '每天检查北京飞东京的机票价格',
  }
  assert.ok(scoreTaskForMessage('北京到东京的机票现在多少钱了？', task) >= 0.55)
  assert.ok(scoreTaskForMessage('北京明天天气怎么样', task) < 0.55)
  const config = { routing: { autoRoute: true, autoRouteThreshold: 0.55, autoRouteMargin: 0.15 } }
  const routed = chooseRoute('东京机票价格继续盯一下', [task], [], config)
  assert.equal(routed.task?.id, 't1')
  assert.equal(routed.reason, 'active-match')
  const fallback = chooseRoute('北京明天天气怎么样', [task], [], config)
  assert.equal(fallback.task, undefined)
  assert.equal(fallback.reason, 'unmatched-or-ambiguous')
})

test('sessionLog parses turns and computes fork boundaries dropping tail turns', () => {
  const events = [
    { type: 'title', seq: 0, data: {} },
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: '你好' }] }, surfaceOp: 'append' },
    { type: 'assistant/message', seq: 3, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '你好呀' }] } } },
    { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 5, data: { turn: 2 } },
    { type: 'user/message', seq: 6, data: { content: [{ type: 'text', text: '帮我查快递' }] }, surfaceOp: 'append' },
    { type: 'assistant/message', seq: 7, data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: '查到了' }] } } },
    { type: 'turn/end', seq: 8, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const turns = parseTurns(events)
  assert.equal(turns.length, 2)
  assert.equal(turns[1].userTexts[0], '帮我查快递')
  const plan = computeForkPlan(events, 1)
  assert.equal(plan.atSeq, 4)
  assert.equal(plan.droppedTurns.length, 1)
  assert.match(plan.transcript, /帮我查快递/)
  const full = computeForkPlan(events, 2)
  assert.equal(full.atSeq, 0)
  assert.equal(full.keptTurnCount, 0)
  assert.equal(full.droppedTurns.length, 2)
  assert.throws(() => computeForkPlan(events, 3), /只有 2 个回合/)
})

test('fork boundaries skip pending inbox insertions, including a follow-up queued inside a turn', () => {
  const events = [
    { type: 'approval/policy', seq: 0, data: {} },
    { type: 'approval/policy', seq: 1, data: {} },
    // Turn 1's user message is inserted into the inbox before turn/start.
    { type: 'agent/inbox/spliced', seq: 2, data: { target: 'next-turn', start: 0, inserted: [{ id: 'm1' }] } },
    { type: 'turn/start', seq: 3, time: 1000, data: { turn: 1 } },
    { type: 'agent/inbox/spliced', seq: 4, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { type: 'user/message', seq: 5, time: 1001, data: { content: [{ type: 'text', text: '第一件事' }] }, surfaceOp: 'append' },
    { type: 'assistant/message', seq: 6, time: 1002, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '好' }] } } },
    { type: 'turn/end', seq: 7, time: 1003, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'agent/inbox/spliced', seq: 8, data: { target: 'next-turn', start: 0, inserted: [{ id: 'm2' }] } },
    { type: 'turn/start', seq: 9, time: 2000, data: { turn: 2 } },
    { type: 'agent/inbox/spliced', seq: 10, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { type: 'user/message', seq: 11, time: 2001, data: { content: [{ type: 'text', text: '第二件事' }] }, surfaceOp: 'append' },
    { type: 'assistant/message', seq: 12, time: 2002, data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: '好' }] } } },
    // Another user message is queued while turn 2 is still running.
    { type: 'agent/inbox/spliced', seq: 13, data: { target: 'next-turn', start: 0, inserted: [{ id: 'm3' }] } },
    { type: 'turn/end', seq: 14, time: 2003, data: { turn: 2, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 15, time: 3000, data: { turn: 3 } },
    { type: 'agent/inbox/spliced', seq: 16, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { type: 'user/message', seq: 17, time: 3001, data: { content: [{ type: 'text', text: '第三件事' }] }, surfaceOp: 'append' },
    { type: 'assistant/message', seq: 18, time: 3002, data: { turn: 3, step: 1, message: { content: [{ type: 'text', text: '好' }] } } },
    { type: 'turn/end', seq: 19, time: 3003, data: { turn: 3, reason: { kind: 'completed' } } },
  ]
  // A full rewind must stop before the first pending inbox insertion, not at turn.startSeq - 1.
  const full = computeForkPlan(events, 3)
  assert.equal(full.atSeq, 1)
  assert.equal(full.keptTurnCount, 0)
  assert.equal(full.droppedTurns.length, 3)
  assert.equal(findForkBoundaryBefore(events, 3), 1)
  // Dropping only turn 3 still has m3 pending after turn 2, so the safe cut is before turn 2.
  const queued = computeForkPlan(events, 1)
  assert.equal(queued.atSeq, 7)
  assert.deepEqual(queued.droppedTurns.map(turn => turn.turn), [2, 3])
  assert.equal(queued.keptTurnCount, 1)
  // A partial cut with an empty queue right after turn 1 uses turn/end directly.
  assert.equal(findForkBoundaryBefore(events.slice(0, 8), 9), 7)
})

test('TopicRouter auto-routes clear messages, sends ambiguous ones to main, and honors manual/reply-to', async () => {
  const {
    state, tasks, router, taskPrompts, mainPrompts,
  } = await setup()
  const created = await tasks.createTopic({
    title: '北京到东京机票价格监控',
    description: '每天检查北京飞东京机票价格',
    keywords: ['北京到东京', '东京机票', '机票价格'],
    countAsUserMessage: true,
  })
  const routed = await router.routeInbound({
    chatId: '100', userId: 'u', text: '北京到东京的机票现在多少钱了？', messageId: 1, requestId: 'telegram:100:1',
  })
  assert.equal(routed.target, 'task')
  assert.equal(routed.taskId, created.task.id)
  assert.ok(taskPrompts.some(p => p.sessionId === created.sessionId && p.requestId === 'telegram:100:1'))

  const fallback = await router.routeInbound({
    chatId: '100', userId: 'u', text: '今天天气怎么样', messageId: 2, requestId: 'telegram:100:2',
  })
  assert.equal(fallback.target, 'main')
  assert.ok(mainPrompts.some(p => p.requestId === 'telegram:100:2'))
  assert.equal(typeof state.data.lifecycle.mainActivityAt, 'number')

  await router.switchManualTopic(created.task.id)
  const manual = await router.routeInbound({
    chatId: '100', userId: 'u', text: '完全不相关的话', messageId: 3, requestId: 'telegram:100:3',
  })
  assert.equal(manual.target, 'manual')
  assert.equal(manual.taskId, created.task.id)
  await router.clearManualTopic()

  state.mutate(data => {
    data.routing.recentRoutes['100:55'] = {
      sessionId: created.sessionId, taskId: created.task.id, role: 'task', at: Date.now(),
    }
  })
  const replyRoute = await router.routeInbound({
    chatId: '100', userId: 'u', text: '继续', messageId: 4, requestId: 'telegram:100:4', replyToMessageId: 55,
  })
  assert.equal(replyRoute.target, 'task')
  assert.equal(replyRoute.taskId, created.task.id)
})

test('TopicRouter turns expired topic arrivals into a new session referencing the old one', async () => {
  const {
    state, tasks, router, taskPrompts, transcripts,
  } = await setup()
  const old = await tasks.createTopic({
    title: '北京到东京机票价格监控',
    description: '每天检查北京飞东京机票价格',
    keywords: ['北京到东京', '东京机票', '机票价格'],
    summary: '之前查到的价格是 1800 元',
  })
  const oldRow = state.data.tasks[old.task.id]
  oldRow.lastUserMessageAt = Date.now() - 6 * 86400_000
  oldRow.lastActivityAt = oldRow.lastUserMessageAt
  oldRow.createdAt = oldRow.lastUserMessageAt
  await state.save()
  transcripts.set(old.task.sessionId, '用户：机票多少？\\nArisu：1800 元')

  const outcome = await router.routeInbound({
    chatId: '100', userId: 'u', text: '北京到东京的机票价格再帮我看看', messageId: 9, requestId: 'telegram:100:9',
  })
  assert.equal(outcome.target, 'reference')
  assert.ok(outcome.createdTaskId)
  assert.notEqual(outcome.createdTaskId, old.task.id)
  const archived = state.data.tasks[old.task.id]
  assert.equal(archived.status, 'archived')
  assert.equal(archived.archivedReason, 'expired')
  const fresh = state.data.tasks[outcome.createdTaskId]
  assert.equal(fresh.kind, 'topic')
  assert.ok(fresh.referenceSessionIds.includes(old.task.sessionId))
  const sent = taskPrompts.find(p => p.sessionId === fresh.sessionId)
  assert.ok(sent)
  assert.match(sent.text, /参考上下文/)
  assert.match(sent.text, /之前查到的价格/)
  assert.match(sent.text, /机票价格再帮我看看/)
})

test('Topic tools route to user chat, suppress+rewind main, and allow topic self update', async () => {
  const {
    state, tasks, router, taskPrompts, suppressed, currentTurns, rewindCalls, offloadCalls,
  } = await setup()
  const created = await tasks.createTopic({
    title: '快递查询',
    description: '跟进快递状态',
    keywords: ['快递'],
  })
  currentTurns.set('session-main-test', { telegramChats: ['100'], lastUserText: '快递到哪了', turn: 1 })
  const sent = await router.handleTopicSendTool({ topic_id: created.task.id }, { agent: { id: 'session-main-test' } })
  assert.equal(sent.ok, true)
  assert.equal(sent.delivered_to_user, true)
  assert.ok(taskPrompts.some(p => p.sessionId === created.sessionId && p.chats.includes('100') && p.text.includes('快递到哪了')))
  assert.deepEqual(suppressed, ['session-main-test'])
  assert.equal(rewindCalls.length, 1)
  assert.equal(rewindCalls[0].callerSessionId, 'session-main-test')
  assert.deepEqual(rewindCalls[0].topicIds, [created.task.id])

  const updated = await router.handleTopicUpdateTool(
    { summary: '快递已到北京中转站', keywords: '快递,物流' },
    { agent: { id: created.sessionId } },
  )
  assert.equal(updated.ok, true)
  assert.equal(state.data.tasks[created.task.id].summary, '快递已到北京中转站')
  assert.deepEqual(state.data.tasks[created.task.id].keywords, ['快递', '物流'])

  const listed = await router.handleTopicListTool({})
  assert.equal(listed.ok, true)
  assert.ok(listed.topics.some(t => t.task_id === created.task.id))
  assert.match(tasks.formatTopicsText(), /快递查询/)

  const offloaded = await router.handleOffloadTopicTool(
    { title: '新话题', drop_turns: 2 },
    { agent: { id: 'session-main-test' } },
  )
  assert.equal(offloaded.ok, true)
  assert.equal(offloadCalls.length, 1)
  assert.equal(offloadCalls[0].title, '新话题')
  assert.equal(offloadCalls[0].dropTurns, 2)
  assert.equal(offloadCalls[0].deliverReply, false)
})

test('handleOffloadTopicsTool forwards batch moves to the compactor', async () => {
  const { router, offloadMovesCalls } = await setup()
  const res = await router.handleOffloadTopicsTool(
    { moves: [{ turns: [1, 2], title: '提醒' }, { turns: '3-4', topic_id: 't-1' }], assemble: false },
    { agent: { id: 'session-main-test' } },
  )
  assert.equal(res.ok, true)
  assert.equal(offloadMovesCalls.length, 1)
  assert.equal(offloadMovesCalls[0].moves.length, 2)
  assert.equal(offloadMovesCalls[0].assemble, false)
  assert.equal(offloadMovesCalls[0].callerSessionId, 'session-main-test')
})

test('parseTurnSelection normalizes turn ranges and computeForkPlan allows a full rewind', () => {
  assert.deepEqual(parseTurnSelection([2, 1, 2]), [1, 2])
  assert.deepEqual(parseTurnSelection('3-5'), [3, 4, 5])
  assert.deepEqual(parseTurnSelection(['1,2', '4-5']), [1, 2, 4, 5])
  assert.deepEqual(parseTurnSelection([1, '3~4']), [1, 3, 4])
  assert.throws(() => parseTurnSelection([]), /不能为空/)
  assert.throws(() => parseTurnSelection('a-b'), /无效/)
  const events = [
    { type: 'session', seq: 0 },
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: 'a' }] }, surfaceOp: 'append' },
    { type: 'turn/end', seq: 3, data: { turn: 1 } },
    { type: 'turn/start', seq: 4, data: { turn: 2 } },
    { type: 'user/message', seq: 5, data: { content: [{ type: 'text', text: 'b' }] }, surfaceOp: 'append' },
    { type: 'turn/end', seq: 6, data: { turn: 2 } },
  ]
  const all = computeForkPlan(events, 2)
  assert.equal(all.atSeq, 0)
  assert.equal(all.keptTurnCount, 0)
  assert.equal(all.droppedTurns.length, 2)
  assert.throws(() => computeForkPlan(events, 3), /只有 2 个回合/)
})

test('main intake triage continues an offload anchor without entering main', async () => {
  let triagedTask
  const triageCalls = []
  const triage = {
    route: async (text) => {
      triageCalls.push(text)
      if (!triagedTask) return undefined
      return {
        task: triagedTask,
        anchor: {
          id: 'of-test-1',
          at: Date.now(),
          taskId: triagedTask.id,
          sessionId: triagedTask.sessionId,
          sourceSessionId: 'session-main-test',
          turns: [2],
          userText: '帮我跟进那个快递',
          assistantText: '已经在查了',
          kind: 'offload',
        },
        confidence: 0.91,
      }
    },
  }
  const {
    state, tasks, router, taskPrompts, mainPrompts,
  } = await setup(triage)
  const created = await tasks.createTopic({
    title: '快递查询',
    description: '跟进一个包裹',
    keywords: ['顺丰单号'],
  })
  const task = created.task
  triagedTask = task
  const requestId = 'telegram:100:21'
  const outcome = await router.routeInbound({
    chatId: '100', userId: 'u', text: '那就继续吧', messageId: 21, requestId,
  })
  assert.equal(outcome.target, 'task')
  assert.equal(outcome.taskId, task.id)
  assert.equal(outcome.anchorId, 'of-test-1')
  assert.match(outcome.reason, /triage:of-test-1/)
  assert.deepEqual(triageCalls, ['那就继续吧'])
  const sent = taskPrompts.find(prompt => prompt.requestId === requestId)
  assert.ok(sent)
  assert.match(sent.text, /主会话入口续问/)
  assert.match(sent.text, /帮我跟进那个快递/)
  assert.match(sent.text, /已经在查了/)
  assert.match(sent.text, /那就继续吧/)
  assert.equal(mainPrompts.some(prompt => prompt.requestId === requestId), false)
  assert.equal(state.data.routing.recentRoutes['100:21'].taskId, task.id)
  assert.equal(state.data.routing.recentRoutes['100:21'].role, 'task')
})

test('main intake triage falls back to main when it is unsure or errors', async () => {
  let mode = 'main'
  const triage = {
    route: async () => {
      if (mode === 'error') throw new Error('triage exploded')
      return undefined
    },
  }
  const { router, mainPrompts } = await setup(triage)
  const first = await router.routeInbound({
    chatId: '100', userId: 'u', text: '这是一条新的随聊消息', messageId: 31, requestId: 'telegram:100:31',
  })
  assert.equal(first.target, 'main')
  assert.ok(mainPrompts.some(prompt => prompt.requestId === 'telegram:100:31'))
  mode = 'error'
  const second = await router.routeInbound({
    chatId: '100', userId: 'u', text: '另一条完全不相关的新消息', messageId: 32, requestId: 'telegram:100:32',
  })
  assert.equal(second.target, 'main')
  assert.ok(mainPrompts.some(prompt => prompt.requestId === 'telegram:100:32'))
})

test('an explicit reply to a main message is authoritative and skips triage', async () => {
  let triageCalls = 0
  const triage = { route: async () => { triageCalls += 1; return undefined } }
  const { state, router, mainPrompts } = await setup(triage)
  state.mutate(data => {
    data.routing.recentRoutes['100:50'] = {
      sessionId: data.roleSessions.main, role: 'main', at: Date.now(),
    }
  })
  const outcome = await router.routeInbound({
    chatId: '100', userId: 'u', text: '接着刚才那个继续', messageId: 51,
    requestId: 'telegram:100:51', replyToMessageId: 50,
  })
  assert.equal(outcome.target, 'main')
  assert.equal(triageCalls, 0)
  assert.ok(mainPrompts.some(prompt => prompt.requestId === 'telegram:100:51'))
})
