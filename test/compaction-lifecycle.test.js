import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Logger } from '../lib/logger.js'
import { StateStore, addRecentRoute } from '../lib/state.js'
import { defaultConfig } from '../lib/config.js'
import { TaskManager } from '../lib/tasks.js'
import { MainCompactor } from '../lib/compaction.js'
import { ReflectionManager } from '../lib/reflection.js'
import { LifecycleManager } from '../lib/lifecycle.js'

function mainEvents() {
  return [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '你好' }] }, surfaceOp: 'append' },
    { type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '你好呀' }] } } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 4, data: { turn: 2 } },
    { type: 'user/message', seq: 5, data: { content: [{ type: 'text', text: '帮我继续跟进快递' }] }, surfaceOp: 'append' },
    { type: 'assistant/message', seq: 6, data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: '正在查询' }] } } },
    { type: 'turn/end', seq: 7, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
}

function makeSessionsStub({ state, events = mainEvents(), schedules = [] } = {}) {
  let sessionCounter = 0
  const ensureCalls = []
  const prompts = []
  const suppressed = []
  const forkCalls = []
  const stub = {
    ensureCalls,
    prompts,
    suppressed,
    forkCalls,
    ensureSession: async (options) => {
      ensureCalls.push(options)
      if (options.sessionId) return { agent: {}, sessionId: options.sessionId, created: false }
      const sessionId = `session-new-${++sessionCounter}`
      await options.onCreated?.(sessionId)
      return { agent: {}, sessionId, created: true }
    },
    sendPrompt: async (sessionId, requestId, text) => {
      prompts.push({ sessionId, requestId, text, chats: [] })
    },
    sendPromptWithTelegram: async (sessionId, requestId, text, chats, options) => {
      prompts.push({ sessionId, requestId, text, chats, options })
    },
    deliverToMain: async () => {},
    queueToMain: () => {},
    mainIdOrCreate: async () => state.data.roleSessions.main,
    readSessionEvents: async () => events,
    listTargetSchedules: async (sessionId) => schedules.filter(item => item.target?.sessionId === sessionId),
    forkMain: async ({ atSeq, reason, scheduleTargets = {} }) => {
      forkCalls.push({ atSeq, reason, scheduleTargets })
      const oldSessionId = state.data.roleSessions.main
      const newSessionId = `session-main-fork-${forkCalls.length}`
      state.mutate(data => { data.roleSessions.main = newSessionId })
      for (const [scheduleId, sessionId] of Object.entries(scheduleTargets)) {
        const item = schedules.find(schedule => schedule.id === scheduleId)
        if (item) item.target = { kind: 'session', sessionId }
      }
      await state.save()
      return { oldSessionId, newSessionId }
    },
    suppressCurrentTurnReply: (sessionId) => { suppressed.push(sessionId) },
    getBySession: (sessionId) => Object.values(state.data.tasks).find(t => t.sessionId === sessionId),
  }
  return stub
}

async function setupBase(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const config = defaultConfig()
  config.stateDir = dir
  config.cwd = dir
  const logger = new Logger(dir)
  const state = await StateStore.load(dir, logger)
  await state.update(data => { data.roleSessions.main = 'session-main-test' })
  return { dir, config, logger, state }
}

function makeTasks({ config, logger, state, sessions }) {
  const ctx = {
    agents: { get: () => undefined, list: () => [] },
    sessionController: { cancel: async () => ({ accepted: true }) },
    workspaceRegistry: { archiveSession: async () => {} },
    schedule: {
      create: async () => ({ id: 's1', status: 'active' }),
      edit: async () => ({ id: 's1', deleted: true }),
      list: async () => ({ items: [] }),
    },
  }
  return new TaskManager({
    ctx,
    config,
    state,
    logger,
    sessions,
    notifyUser: async () => ({ chatId: '1', chunks: 1 }),
  })
}

test('MainCompactor offloads main tail into a topic session, forks main, and refreshes handoff via assembler', async () => {
  const { config, logger, state } = await setupBase('arisu-compact-')
  const sessions = makeSessionsStub({ state })
  const tasks = makeTasks({ config, logger, state, sessions })
  const assemblerCalls = []
  let finishAssembler
  const assemblerGate = new Promise(resolve => { finishAssembler = resolve })
  const reflection = {
    assembleMainContext: async (input) => {
      assemblerCalls.push(input)
      await assemblerGate
      return '拼装后的交接摘要：快递话题已转到新会话'
    },
  }
  const compactor = new MainCompactor({ config, state, logger, sessions, tasks, reflection })
  const result = await compactor.offloadFromMain({
    title: '快递跟进',
    description: '跟踪快递',
    keywords: ['快递', '物流'],
    dropTurns: 1,
    callerSessionId: 'session-main-test',
    assemble: true,
    deliverReply: false,
  })
  assert.equal(result.ok, true)
  assert.equal(result.at_seq, 3)
  assert.equal(result.dropped_turns, 1)
  assert.equal(sessions.forkCalls.length, 1)
  assert.equal(sessions.forkCalls[0].atSeq, 3)
  assert.equal(state.data.roleSessions.main, 'session-main-fork-1')
  const topic = state.data.tasks[result.topic_id]
  assert.equal(topic.kind, 'topic')
  assert.equal(topic.originSessionId, 'session-main-test')
  assert.ok(sessions.prompts.some(p => p.sessionId === result.session_id && /帮我继续跟进快递/.test(p.text)))
  assert.match(state.data.lifecycle.handoff.summary, /快递跟进/)
  finishAssembler()
  for (let i = 0; i < 30 && !state.data.lifecycle.handoff.summary.includes('拼装后的交接摘要'); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(state.data.lifecycle.handoff.summary, '拼装后的交接摘要：快递话题已转到新会话')
  assert.equal(assemblerCalls.length, 1)
  assert.match(assemblerCalls[0].transcript, /帮我继续跟进快递/)
  assert.ok(fs.existsSync(path.join(config.stateDir, 'logs', 'compaction.jsonl')))

  const rewind = await compactor.rewindMain({
    callerSessionId: state.data.roleSessions.main,
    dropTurns: 1,
    reason: 'route cleanup',
    suppressReply: true,
  })
  assert.equal(rewind.ok, true)
  assert.equal(state.data.roleSessions.main, 'session-main-fork-2')
  assert.equal(sessions.forkCalls[1].reason, 'route cleanup')
  assert.deepEqual(sessions.suppressed, ['session-main-fork-1'])
})

test('offloadFromMain records an offload anchor and retargets replies from the moved turn', async () => {
  const { config, logger, state } = await setupBase('arisu-anchor-')
  const sessions = makeSessionsStub({ state })
  const tasks = makeTasks({ config, logger, state, sessions })
  const reflection = { assembleMainContext: async () => '' }
  const compactor = new MainCompactor({ config, state, logger, sessions, tasks, reflection })
  state.mutate(data => {
    addRecentRoute(data, '100:101', { sessionId: 'session-main-test', role: 'main', at: Date.now(), turn: 1 })
    addRecentRoute(data, '100:102', { sessionId: 'session-main-test', role: 'main', at: Date.now(), turn: 2 })
  })
  const result = await compactor.offloadFromMain({
    title: '快递跟进',
    description: '跟进快递',
    keywords: ['快递'],
    dropTurns: 1,
    callerSessionId: 'session-main-test',
    assemble: false,
    deliverReply: false,
  })
  assert.equal(state.data.routing.offloads.length, 1)
  const anchor = state.data.routing.offloads[0]
  assert.equal(result.offload_anchor_id, anchor.id)
  assert.equal(anchor.taskId, result.topic_id)
  assert.equal(anchor.sessionId, result.session_id)
  assert.equal(anchor.sourceSessionId, 'session-main-test')
  assert.equal(anchor.newMainSessionId, result.new_main_session_id)
  assert.equal(anchor.kind, 'offload')
  assert.equal(anchor.atSeq, 3)
  assert.deepEqual(anchor.turns, [2])
  assert.match(anchor.userText, /帮我继续跟进快递/)
  assert.match(anchor.assistantText, /正在查询/)
  const movedRoute = state.data.routing.recentRoutes['100:102']
  assert.equal(movedRoute.role, 'task')
  assert.equal(movedRoute.taskId, result.topic_id)
  assert.equal(movedRoute.sessionId, result.session_id)
  const keptRoute = state.data.routing.recentRoutes['100:101']
  assert.equal(keptRoute.role, 'main')
  assert.equal(keptRoute.sessionId, 'session-main-test')
})

test('ReflectionManager idle reflection saves topic summary and assembler returns handoff', async () => {
  const { config, logger, state } = await setupBase('arisu-reflect2-')
  let counter = 0
  const archived = []
  const prompts = []
  let reflectionRef
  const sessions = {
    ensureSession: async (options) => {
      const sessionId = `session-internal-${++counter}`
      await options.onCreated?.(sessionId)
      return { agent: {}, sessionId, created: true }
    },
    sendPrompt: async (sessionId, requestId, text) => {
      prompts.push({ sessionId, text })
      setImmediate(() => {
        const role = state.data.internalSessions[sessionId]?.role ?? 'reflection'
        reflectionRef.handleInternalTurnEnd(role, {
          sessionId, role, turn: 1, finalText: role === 'assembler' ? '主会话交接内容' : '话题总结内容',
          assistantTexts: [], userTexts: [], toolCalls: 0, toolNames: [], reportedExplicitly: false,
          telegramChats: [], correctionDetected: false, suppressReply: false,
          startedAt: Date.now(), endedAt: Date.now(),
        })
      })
    },
    deliverToMain: async () => {},
    queueToMain: () => {},
  }
  const ctx = { workspaceRegistry: { archiveSession: async (id) => { archived.push(id) } } }
  const reflection = new ReflectionManager({ ctx, config, state, logger, sessions, lifetime: new AbortController().signal })
  reflectionRef = reflection
  await state.update(data => {
    data.tasks['t-topic'] = {
      id: 't-topic', sessionId: 'session-topic', title: '话题', prompt: 'p', kind: 'topic',
      status: 'idle', createdAt: 1, updatedAt: 1, scheduleIds: [],
    }
  })
  const queued = reflection.enqueueIdleReflection({
    scope: 'topic', sourceSessionId: 'session-topic', title: '话题', taskId: 't-topic', context: '记录内容',
  })
  assert.equal(queued, true)
  for (let i = 0; i < 50 && state.data.tasks['t-topic'].summary !== '话题总结内容'; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(state.data.tasks['t-topic'].summary, '话题总结内容')
  assert.equal(archived.length, 1)
  assert.equal(Object.keys(state.data.internalSessions).length, 0)
  const assembled = await reflection.assembleMainContext({
    reason: 'test', fromSessionId: 'old', toSessionId: 'new', transcript: 'x', topicsText: 'y',
  })
  assert.equal(assembled, '主会话交接内容')
  await reflection.stop()
})

test('LifecycleManager archives expired sessions, runs 6h idle reflection and main maintenance once', async () => {
  const { config, logger, state } = await setupBase('arisu-life-')
  const now = Date.now()
  await state.update(data => {
    data.tasks['t-old'] = {
      id: 't-old', sessionId: 'session-old', title: '很老的话题', prompt: 'p', kind: 'topic',
      status: 'active', createdAt: now - 8 * 86400_000, updatedAt: now - 8 * 86400_000,
      lastUserMessageAt: now - 8 * 86400_000, scheduleIds: [],
    }
    data.tasks['t-idle'] = {
      id: 't-idle', sessionId: 'session-idle', title: '安静的话题', prompt: 'p', kind: 'topic',
      status: 'active', createdAt: now - 7 * 3600_000, updatedAt: now - 7 * 3600_000,
      lastUserMessageAt: now - 7 * 3600_000, scheduleIds: [],
    }
    data.lifecycle.mainActivityAt = now - 7 * 3600_000
  })
  const sessions = {
    mainSessionId: 'session-main-test',
    ensureSession: async () => ({ agent: {}, sessionId: 'x', created: false }),
    readSessionTranscript: async () => '近期对话内容',
    mainIdOrCreate: async () => 'session-main-test',
  }
  const sentToMain = []
  sessions.sendPrompt = async (sessionId, requestId, text) => {
    sentToMain.push({ sessionId, requestId, text })
  }
  const tasks = makeTasks({ config, logger, state, sessions })
  const idleJobs = []
  const reflection = {
    enqueueIdleReflection: (input) => { idleJobs.push(input); return true },
  }
  const lifecycle = new LifecycleManager({ config, state, logger, sessions, tasks, reflection, lifetime: new AbortController().signal })
  const result = await lifecycle.sweepOnce(now)
  assert.deepEqual(result.expired, ['t-old'])
  assert.equal(state.data.tasks['t-old'].status, 'archived')
  assert.equal(state.data.tasks['t-old'].archivedReason, 'expired')
  assert.equal(state.data.tasks['t-idle'].status, 'idle')
  assert.equal(state.data.tasks['t-idle'].idleHandledAt, now)
  assert.ok(result.idleTopics.includes('t-idle'))
  assert.ok(idleJobs.some(job => job.scope === 'topic' && job.taskId === 't-idle'))
  assert.equal(result.mainIdleHandled, true)
  assert.ok(idleJobs.some(job => job.scope === 'main'))
  assert.equal(sentToMain.length, 1)
  assert.match(sentToMain[0].text, /空闲维护/)
  const second = await lifecycle.sweepOnce(now + 1000)
  assert.equal(second.mainIdleHandled, false)
  assert.equal(second.idleTopics.length, 0)
  assert.equal(sentToMain.length, 1)
})

function batchEvents() {
  const turns = [
    ['一天十四小时后提醒我买建行刷刷乐', '已设置提醒'],
    ['改到15号整点', '已改为 15 日 00:00'],
    ['从 12306 查一下周六杭州去上海的高铁票', '查到以下车次'],
    ['可积分兑换的有哪些？', '可兑换车次如下'],
    ['[Arisu 空闲维护] 请整理主会话', '收到'],
  ]
  const events = [{ type: 'session', seq: 0 }]
  let seq = 1
  let time = 1_000_000
  turns.forEach(([u, a], i) => {
    events.push({ type: 'turn/start', seq: seq++, time: time++, data: { turn: i + 1 } })
    events.push({ type: 'user/message', seq: seq++, time: time++, data: { turn: i + 1, content: [{ type: 'text', text: u }] }, surfaceOp: 'append' })
    events.push({ type: 'assistant/message', seq: seq++, time: time++, data: { turn: i + 1, message: { content: [{ type: 'text', text: a }] } } })
    events.push({ type: 'turn/end', seq: seq++, time: time++, data: { turn: i + 1, reason: { kind: 'completed' } } })
  })
  return events
}

test('MainCompactor offloadMovesFromMain archives arbitrary turns into existing and new topics and forks main fully', async () => {
  const { config, logger, state } = await setupBase('arisu-moves-')
  state.mutate(data => {
    addRecentRoute(data, '100:201', { sessionId: 'session-main-test', role: 'main', at: 1, turn: 1 })
    addRecentRoute(data, '100:202', { sessionId: 'session-main-test', role: 'main', at: 2, turn: 3 })
    addRecentRoute(data, '100:203', { sessionId: 'session-main-test', role: 'main', at: 3, turn: 5 })
  })
  await state.update(data => {
    data.tasks['t-train'] = {
      id: 't-train', sessionId: 'session-train', title: '蹲周六杭沪高铁票', prompt: 'p', kind: 'scheduled',
      status: 'scheduled', createdAt: 1, updatedAt: 1, scheduleIds: [],
    }
  })
  const events = batchEvents()
  const turn2Start = events.find(event => event.type === 'turn/start' && event.data.turn === 2).time
  const schedules = [
    {
      id: 'sched-stick', title: '提醒：买建行刷刷乐', status: 'active',
      target: { kind: 'session', sessionId: 'session-main-test' },
      createdAt: new Date(turn2Start + 1).toISOString(),
    },
  ]
  const sessions = makeSessionsStub({ state, events, schedules })
  const tasks = makeTasks({ config, logger, state, sessions })
  const assemblerCalls = []
  const reflection = { assembleMainContext: async (input) => { assemblerCalls.push(input); return '拼装后的交接摘要' } }
  const compactor = new MainCompactor({ config, state, logger, sessions, tasks, reflection })
  const result = await compactor.offloadMovesFromMain({
    callerSessionId: 'session-main-test',
    assemble: false,
    moves: [
      { turns: [1, 2], title: '建行刷刷乐提醒', description: '设置和修改买建行刷刷乐的提醒', keywords: ['建行刷刷乐'] },
      { turns: '3-4', topic_id: 't-train' },
    ],
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.moved_turns, [1, 2, 3, 4])
  assert.deepEqual(result.dropped_turns, [1, 2, 3, 4, 5])
  assert.deepEqual(result.unassigned_dropped_turns, [5])
  assert.equal(result.at_seq, 0)
  assert.equal(sessions.forkCalls.length, 1)
  assert.equal(sessions.forkCalls[0].atSeq, 0)
  // A reminder created in an offloaded topic follows that topic instead of staying in the new main.
  assert.deepEqual(sessions.forkCalls[0].scheduleTargets, { 'sched-stick': createdSessionIdOf(result) })
  assert.deepEqual(schedules[0].target, { kind: 'session', sessionId: createdSessionIdOf(result) })
  assert.equal(result.transferred_schedules.length, 1)
  assert.equal(result.transferred_schedules[0].schedule_id, 'sched-stick')
  assert.match(result.handoff, /sched-stick/)
  assert.equal(state.data.roleSessions.main, 'session-main-fork-1')
  assert.equal(result.old_main_session_id, 'session-main-test')
  assert.equal(result.new_main_session_id, 'session-main-fork-1')
  const created = result.moves.find(m => m.created)
  assert.ok(created)
  assert.equal(state.data.tasks[created.topic_id].title, '建行刷刷乐提醒')
  assert.equal(state.data.tasks[created.topic_id].kind, 'topic')
  assert.equal(state.data.tasks[created.topic_id].originSessionId, 'session-main-test')
  const importMove = result.moves.find(m => !m.created)
  assert.equal(importMove.topic_id, 't-train')
  assert.equal(importMove.session_id, 'session-train')
  // Every move leaves a message-level offload anchor, and replies to messages
  // from moved turns follow the content into its topic session.
  assert.equal(result.offload_anchor_ids.length, 2)
  assert.equal(state.data.routing.offloads.length, 2)
  const movedAnchor = state.data.routing.offloads.find(anchor => anchor.taskId === created.topic_id)
  assert.ok(movedAnchor)
  assert.deepEqual(movedAnchor.turns, [1, 2])
  assert.match(movedAnchor.userText, /买建行刷刷乐/)
  assert.equal(state.data.routing.recentRoutes['100:201'].taskId, created.topic_id)
  assert.equal(state.data.routing.recentRoutes['100:201'].sessionId, created.session_id)
  assert.equal(state.data.routing.recentRoutes['100:202'].taskId, 't-train')
  assert.equal(state.data.routing.recentRoutes['100:202'].sessionId, 'session-train')
  // Turn 5 was dropped unassigned, so its old-main route stays untouched.
  assert.equal(state.data.routing.recentRoutes['100:203'].role, 'main')
  assert.equal(state.data.routing.recentRoutes['100:203'].sessionId, 'session-main-test')
  assert.equal(state.data.tasks['t-train'].sessionId, 'session-train')
  const newPrompt = sessions.prompts.find(p => p.sessionId === created.session_id)
  assert.ok(newPrompt)
  assert.match(newPrompt.text, /一天十四小时后提醒我买建行刷刷乐/)
  assert.match(newPrompt.text, /改到15号整点/)
  assert.ok(!/周六杭州去上海/.test(newPrompt.text))
  const importPrompt = sessions.prompts.find(p => p.sessionId === 'session-train')
  assert.ok(importPrompt)
  assert.match(importPrompt.requestId, /^arisu:history-import:/)
  assert.match(importPrompt.text, /周六杭州去上海的高铁票/)
  assert.match(importPrompt.text, /可积分兑换的有哪些/)
  assert.match(importPrompt.text, /不要调用 arisu_report/)
  assert.ok(state.data.lifecycle.handoff.summary.includes('建行刷刷乐提醒'))
  assert.ok(state.data.lifecycle.handoff.summary.includes('t-train'))
  assert.deepEqual([...state.data.lifecycle.handoff.topicIds].sort(), [created.topic_id, 't-train'].sort())
  assert.equal(assemblerCalls.length, 0)
  await assert.rejects(() => compactor.offloadMovesFromMain({
    callerSessionId: state.data.roleSessions.main,
    moves: [{ turns: [99], title: 'x' }],
  }), /不存在/)
  await assert.rejects(() => compactor.offloadMovesFromMain({
    callerSessionId: state.data.roleSessions.main,
    moves: [{ turns: [1], title: 'a' }, { turns: [1], topicId: 't-train' }],
  }), /重复选中/)
  assert.equal(sessions.forkCalls.length, 1)
})

function createdSessionIdOf(result) {
  return result.moves.find(move => move.created).session_id
}

test('offloadMovesFromMain refreshes handoff via the assembler with the moved transcript', async () => {
  const { config, logger, state } = await setupBase('arisu-moves2-')
  const events = batchEvents()
  const sessions = makeSessionsStub({ state, events })
  const tasks = makeTasks({ config, logger, state, sessions })
  const assemblerCalls = []
  const reflection = {
    assembleMainContext: async (input) => {
      assemblerCalls.push(input)
      return '拼装后的交接摘要：两条提醒已归档'
    },
  }
  const compactor = new MainCompactor({ config, state, logger, sessions, tasks, reflection })
  const result = await compactor.offloadMovesFromMain({
    callerSessionId: 'session-main-test',
    moves: [{ turns: [1, 2], title: '建行刷刷乐提醒' }],
    assemble: true,
  })
  assert.equal(result.at_seq, 0)
  assert.equal(assemblerCalls.length, 1)
  assert.match(assemblerCalls[0].transcript, /一天十四小时后提醒我买建行刷刷乐/)
  assert.match(assemblerCalls[0].transcript, /可积分兑换的有哪些/)
  for (let i = 0; i < 30 && state.data.lifecycle.handoff.summary !== '拼装后的交接摘要：两条提醒已归档'; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(state.data.lifecycle.handoff.summary, '拼装后的交接摘要：两条提醒已归档')
})
