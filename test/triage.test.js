import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Logger } from '../lib/logger.js'
import { StateStore, addRecentRoute } from '../lib/state.js'
import { defaultConfig } from '../lib/config.js'
import { MainTriage, parseTriageDecision } from '../lib/triage.js'
import { createOffloadAnchor, migrateReplyRoutesAfterOffload } from '../lib/offloads.js'

function makeTask() {
  const now = Date.now()
  return {
    id: 't-example',
    sessionId: 'session-topic',
    title: '快递查询',
    prompt: '跟进快递',
    kind: 'topic',
    status: 'active',
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: now,
    scheduleIds: [],
    keywords: ['快递', '单号'],
    description: '跟进一个包裹的状态',
    summary: '快递还在途中',
  }
}

async function makeHarness(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arisu-triage-'))
  const config = defaultConfig()
  config.stateDir = dir
  config.cwd = dir
  if (options.timeoutSeconds !== undefined) config.routing.mainTriageTimeoutSeconds = options.timeoutSeconds
  if (options.minConfidence !== undefined) config.routing.mainTriageMinConfidence = options.minConfidence
  const logger = new Logger(dir)
  const state = await StateStore.load(dir, logger)
  await state.update(data => { data.roleSessions.main = 'session-main' })
  const task = makeTask()
  const anchor = createOffloadAnchor({
    taskId: task.id,
    sessionId: task.sessionId,
    sourceSessionId: 'session-main',
    newMainSessionId: 'session-main-next',
    atSeq: 12,
    turns: [{ turn: 2, startSeq: 5, userTexts: ['帮我跟进那个快递'], assistantTexts: ['已经在查了'] }],
    now: Date.now() - 10 * 60_000,
  })
  anchor.id = 'of-anchor-1'
  state.mutate(data => { data.routing.offloads.push(anchor) })
  const tasks = { get: id => (id === task.id ? task : undefined) }
  const prompts = []
  const archived = []
  const cancelled = []
  const sessionIds = []
  const sessions = {
    ensureSession: async (request) => {
      const sessionId = `session-router-${sessionIds.length + 1}`
      sessionIds.push(sessionId)
      await request.onCreated?.(sessionId)
      return { agent: {}, sessionId, created: true }
    },
    sendPrompt: async (sessionId, requestId, text) => {
      prompts.push({ sessionId, requestId, text, internalSessions: { ...state.data.internalSessions } })
      const response = typeof options.response === 'function' ? options.response(prompts.length) : options.response
      if (response !== undefined) {
        queueMicrotask(() => {
          triage.handleTurnEnd({ role: 'router', sessionId, turn: 1, finalText: response })
        })
      }
    },
  }
  const triage = new MainTriage({
    config,
    state,
    logger,
    sessions,
    tasks,
    archiveSession: async (sessionId) => { archived.push(sessionId) },
    cancelSession: async (sessionId) => { cancelled.push(sessionId) },
  })
  return { dir, config, logger, state, task, anchor, triage, prompts, archived, cancelled, sessionIds }
}

test('MainTriage routes a confident offload follow-up via a tool-less internal router session', async () => {
  const harness = await makeHarness({
    response: () => '{"target":"offload:of-anchor-1","confidence":0.92}',
  })
  const routed = await harness.triage.route('那个后来怎么样了？')
  assert.ok(routed)
  assert.equal(routed.task.id, 't-example')
  assert.equal(routed.anchor.id, 'of-anchor-1')
  assert.equal(routed.confidence, 0.92)
  assert.equal(harness.prompts.length, 1)
  const prompt = harness.prompts[0].text
  assert.match(prompt, /那个后来怎么样了？/)
  assert.match(prompt, /当时用户：帮我跟进那个快递/)
  assert.match(prompt, /当时 Arisu：已经在查了/)
  assert.match(prompt, /offload:of-anchor-1/)
  assert.equal(harness.prompts[0].internalSessions[harness.sessionIds[0]].role, 'router')
  // The router session is transient and archived after the decision.
  assert.deepEqual(harness.archived, harness.sessionIds)
  assert.equal(Object.keys(harness.state.data.internalSessions).length, 0)
  await harness.logger.flush()
  const log = fs.readFileSync(path.join(harness.config.stateDir, 'logs', 'routing.jsonl'), 'utf8')
  assert.match(log, /"type":"triage"/)
  assert.match(log, /"decision":"offload"/)
  assert.match(log, /"offloadId":"of-anchor-1"/)
})

test('MainTriage keeps uncertain, malformed, unknown and low-confidence answers in main', async () => {
  const responses = [
    '{"target":"main","confidence":0.99}',
    '{"target":"offload:of-anchor-1","confidence":0.32}',
    'not json at all',
    '{"target":"offload:of-unknown","confidence":0.99}',
  ]
  const harness = await makeHarness({ response: (call) => responses[call - 1] })
  for (let i = 0; i < responses.length; i++) {
    const routed = await harness.triage.route(`测试消息 ${i}`)
    assert.equal(routed, undefined)
  }
  assert.equal(harness.prompts.length, responses.length)
  assert.equal(harness.archived.length, responses.length)
  assert.equal(Object.keys(harness.state.data.internalSessions).length, 0)
})

test('MainTriage falls back to main and cancels the router turn on timeout', async () => {
  const harness = await makeHarness({ response: () => undefined, timeoutSeconds: 1 })
  const started = Date.now()
  const routed = await harness.triage.route('那条续问会的超时消息')
  assert.equal(routed, undefined)
  assert.ok(Date.now() - started >= 900, 'triage should wait for the configured timeout')
  assert.deepEqual(harness.cancelled, harness.sessionIds)
  assert.deepEqual(harness.archived, harness.sessionIds)
  assert.equal(Object.keys(harness.state.data.internalSessions).length, 0)
})

test('parseTriageDecision normalizes common JSON shapes and keeps invalid ids in main', () => {
  const task = makeTask()
  const anchor = {
    id: 'of-1', at: 1, taskId: task.id, sessionId: task.sessionId,
    sourceSessionId: 'session-main', turns: [1], userText: '旧消息', kind: 'offload',
  }
  const candidates = [{ anchor, task }]
  for (const target of ['offload:of-1', 'offload_id:of-1', 'of-1', 'offload of-1']) {
    const decision = parseTriageDecision(JSON.stringify({ target, confidence: 0.8 }), candidates)
    assert.equal(decision.target, 'offload', target)
    assert.equal(decision.confidence, 0.8)
  }
  assert.equal(parseTriageDecision('```json\n{"offload_id":"of-1","score":0.8}\n```', candidates).target, 'offload')
  assert.equal(parseTriageDecision('{"target":"main","confidence":0.9}', candidates).target, 'main')
  assert.equal(parseTriageDecision('{"target":"of-missing","confidence":0.9}', candidates).target, 'main')
  assert.equal(parseTriageDecision('oops', candidates).target, 'main')
})

test('migrateReplyRoutesAfterOffload moves replies by turn number and time-span fallback', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arisu-route-migrate-'))
  const logger = new Logger(dir)
  const state = await StateStore.load(dir, logger)
  state.mutate(data => {
    data.routing.recentRoutes['100:1'] = { sessionId: 'old-main', role: 'main', at: 500, turn: 1 }
    data.routing.recentRoutes['100:2'] = { sessionId: 'old-main', role: 'main', at: 1500, turn: 2 }
    data.routing.recentRoutes['100:3'] = { sessionId: 'old-main', role: 'main', at: 1500 }
    data.routing.recentRoutes['100:4'] = { sessionId: 'old-main', role: 'main', at: 4000 }
    data.routing.recentRoutes['100:5'] = { sessionId: 'other-main', role: 'main', at: 1500, turn: 2 }
  })
  const migrated = migrateReplyRoutesAfterOffload(state.data, 'old-main', [{
    taskId: 't-topic',
    sessionId: 'session-topic',
    turns: [{ turn: 2, startTime: 1000, endTime: 2000 }],
  }])
  assert.equal(migrated, 2)
  assert.equal(state.data.routing.recentRoutes['100:2'].taskId, 't-topic')
  assert.equal(state.data.routing.recentRoutes['100:2'].role, 'task')
  assert.equal(state.data.routing.recentRoutes['100:2'].sessionId, 'session-topic')
  // No turn number: fall back to whether the send time falls inside the moved turn.
  assert.equal(state.data.routing.recentRoutes['100:3'].taskId, 't-topic')
  assert.equal(state.data.routing.recentRoutes['100:1'].sessionId, 'old-main')
  assert.equal(state.data.routing.recentRoutes['100:4'].sessionId, 'old-main')
  assert.equal(state.data.routing.recentRoutes['100:5'].sessionId, 'other-main')
})
