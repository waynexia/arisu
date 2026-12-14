import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Logger } from '../lib/logger.js'
import { StateStore, addRecentRoute } from '../lib/state.js'
import { defaultConfig } from '../lib/config.js'
import { SessionManager } from '../lib/sessions.js'

async function setup(onTurnEnd = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arisu-sessions-'))
  const config = defaultConfig()
  config.stateDir = dir
  config.cwd = dir
  const logger = new Logger(dir)
  const state = await StateStore.load(dir, logger)
  const createdAgents = new Map()
  const createCalls = []
  const renames = []
  const permissions = []
  const forks = []
  const scheduleEdits = []
  const scheduleActors = []
  const scheduleItems = []
  const permissionBySession = new Map()
  const makeAgent = (id) => {
    const events = []
    let selectedModel
    return {
      id,
      session: {
        id,
        append: (type, data) => { events.push({ type, data }); return [] },
        snapshotEvents: () => events.slice(),
      },
      model: {
        current: () => selectedModel,
        select: (selection) => { selectedModel = { ...selection } },
      },
      ctx: {
        systemPrompt: { section: () => () => {} },
        tools: { register: () => () => {}, restrict: () => () => {} },
      },
    }
  }
  const ctx = {
    agents: {
      get: id => createdAgents.get(id),
      list: () => [...createdAgents.values()],
    },
    sessionController: {
      create: async (request) => {
        createCalls.push(request)
        const sessionId = `session-${randomUUID()}`
        createdAgents.set(sessionId, makeAgent(sessionId))
        return { sessionId, agentPreset: request.agentPreset }
      },
      resolveAgent: async (sessionId) => {
        const agent = createdAgents.get(sessionId)
        return agent ? { agent } : { error: { code: 'session/not-found', message: 'session/not-found' } }
      },
      rename: async (request) => { renames.push(request) },
      prompt: async () => {},
      fork: async (request) => {
        forks.push(request)
        const sessionId = `session-${randomUUID()}`
        createdAgents.set(sessionId, makeAgent(sessionId))
        return { sessionId }
      },
    },
    workspaceRegistry: { create: async () => ({ id: 'ws-test' }) },
    permissionPresets: {
      set: (session, name) => {
        permissions.push({ session, name })
        permissionBySession.set(session.id, name)
        session.append?.('permission/preset', { preset: name })
      },
      current: session => permissionBySession.get(session.id) ?? 'custom',
    },
    sessionPersistence: { flush: async () => {} },
    schedule: {
      list: async () => ({ items: scheduleItems }),
      edit: async (request, actor) => { scheduleEdits.push(request); scheduleActors.push(actor); return { id: request.id } },
    },
  }
  const sessions = new SessionManager({
    ctx,
    config,
    state,
    logger,
    memory: { readSync: () => '', maxChars: () => 0 },
    skills: { listSync: () => [] },
    lifetime: new AbortController().signal,
    toolsForRole: () => [],
    onTurnEnd,
  })
  return { dir, config, state, logger, sessions, createCalls, renames, permissions, forks, scheduleEdits, scheduleActors, scheduleItems }
}

test('ensureMainSession creates a native DSH session and persists the mapping', async () => {
  const { dir, state, logger, sessions, createCalls, renames, permissions } = await setup()
  const first = await sessions.ensureMainSession(1)
  assert.equal(first.created, true)
  assert.match(first.sessionId, /^session-/)
  assert.equal(createCalls.length, 1)
  assert.equal('sessionId' in createCalls[0], false)
  assert.equal(createCalls[0].workspaceId, 'ws-test')
  assert.equal(createCalls[0].agentPreset, 'arisu-main')
  assert.equal(state.data.roleSessions.main, first.sessionId)
  assert.equal(renames[0].sessionId, first.sessionId)
  assert.equal(renames[0].title, 'Arisu')
  assert.equal(permissions[0].name, 'danger-full-access')
  assert.equal(sessions.mainSessionId, first.sessionId)
  assert.equal(sessions.resolveRole(first.sessionId)?.role, 'main')

  const reloaded = await StateStore.load(dir, logger)
  assert.equal(reloaded.data.roleSessions.main, first.sessionId)

  const second = await sessions.ensureMainSession(1)
  assert.equal(second.created, false)
  assert.equal(second.sessionId, first.sessionId)
  assert.equal(createCalls.length, 1)
})

test('missing mapped session is replaced with a new native session id', async () => {
  const { state, sessions, createCalls } = await setup()
  state.mutate(data => { data.roleSessions.main = 'session-missing' })
  const ensured = await sessions.ensureMainSession(1)
  assert.equal(ensured.created, true)
  assert.match(ensured.sessionId, /^session-/)
  assert.notEqual(ensured.sessionId, 'session-missing')
  assert.equal(state.data.roleSessions.main, ensured.sessionId)
  assert.equal(createCalls.length, 1)
})

test('ensureSession persists role mapping before decorating non-main sessions', async () => {
  const { state, sessions, createCalls } = await setup()
  const mapped = []
  const ensured = await sessions.ensureSession({
    preset: 'arisu-task',
    title: 'Arisu · 测试任务',
    retries: 1,
    onCreated: async (sessionId) => {
      mapped.push(sessionId)
      state.mutate(data => {
        data.tasks['t-1'] = {
          id: 't-1',
          sessionId,
          title: '测试任务',
          prompt: 'p',
          kind: 'one-off',
          status: 'starting',
          createdAt: 1,
          updatedAt: 1,
          scheduleIds: [],
        }
      })
      await state.save()
    },
  })
  assert.equal(createCalls.length, 1)
  assert.deepEqual(mapped, [ensured.sessionId])
  const role = sessions.resolveRole(ensured.sessionId)
  assert.equal(role?.role, 'task')
  assert.equal(role?.task.id, 't-1')
})

test('forkMain switches main mapping, keeps old main traceable, and migrates schedules', async () => {
  const { dir, logger, state, sessions, renames, permissions, forks, scheduleEdits, scheduleActors, scheduleItems } = await setup()
  const original = await sessions.ensureMainSession(1)
  scheduleItems.push({ id: 'sched-main', target: { kind: 'session', sessionId: original.sessionId }, status: 'active' })
  scheduleItems.push({ id: 'sched-topic', target: { kind: 'session', sessionId: original.sessionId }, status: 'active' })
  state.mutate(data => {
    data.tasks['t-topic'] = {
      id: 't-topic', sessionId: 'session-topic', title: '话题', prompt: 'p', kind: 'topic',
      status: 'active', createdAt: 1, updatedAt: 1, scheduleIds: [],
    }
  })
  const forked = await sessions.forkMain({
    atSeq: 12,
    reason: 'test-offload',
    scheduleTargets: { 'sched-topic': 'session-topic' },
  })
  assert.equal(forks.length, 1)
  assert.equal(forks[0].sessionId, original.sessionId)
  assert.equal(forks[0].atSeq, 12)
  assert.equal(forked.oldSessionId, original.sessionId)
  assert.equal(state.data.roleSessions.main, forked.newSessionId)
  assert.equal(state.data.mainHistory[0].sessionId, original.sessionId)
  assert.equal(state.data.mainHistory[0].atSeq, 12)
  assert.equal(sessions.resolveRole(forked.newSessionId)?.role, 'main')
  assert.equal(sessions.resolveRole(forked.newSessionId)?.retired, undefined)
  assert.equal(sessions.resolveRole(original.sessionId)?.retired, true)
  assert.ok(renames.some(item => item.sessionId === forked.newSessionId && item.title === 'Arisu'))
  assert.ok(renames.some(item => item.sessionId === original.sessionId && /旧主会话/.test(item.title)))
  assert.ok(permissions.filter(item => item.name === 'danger-full-access').length >= 2)
  assert.equal(scheduleEdits.length, 2)
  const mainEdit = scheduleEdits.find(item => item.id === 'sched-main')
  const topicEdit = scheduleEdits.find(item => item.id === 'sched-topic')
  assert.equal(mainEdit.patch.target.sessionId, forked.newSessionId)
  assert.equal(topicEdit.patch.target.sessionId, 'session-topic')
  // Destination is treated as actor so the schedule change notice is never injected into the new main.
  assert.equal(scheduleActors[scheduleEdits.indexOf(mainEdit)], forked.newSessionId)
  assert.equal(scheduleActors[scheduleEdits.indexOf(topicEdit)], 'session-topic')
  assert.deepEqual(state.data.tasks['t-topic'].scheduleIds, ['sched-topic'])
  const reloaded = await StateStore.load(dir, logger)
  assert.equal(reloaded.data.roleSessions.main, forked.newSessionId)
  assert.deepEqual(reloaded.data.tasks['t-topic'].scheduleIds, ['sched-topic'])
})

test('ensureMainSession keeps a permission preset the user chose after creation', async () => {
  const { sessions, permissions } = await setup()
  const main = await sessions.ensureMainSession(1)
  const agent = sessions.ctx.agents.get(main.sessionId)
  sessions.ctx.permissionPresets.set(agent.session, 'workspace-write')
  const before = permissions.length

  const again = await sessions.ensureMainSession(1)

  assert.equal(again.created, false)
  assert.equal(permissions.length, before)
  assert.equal(sessions.ctx.permissionPresets.current(again.agent.session), 'workspace-write')
})

test('forkMain inherits the old main permission preset instead of forcing danger-full-access', async () => {
  const { sessions, permissions } = await setup()
  const original = await sessions.ensureMainSession(1)
  sessions.ctx.permissionPresets.set(sessions.ctx.agents.get(original.sessionId).session, 'workspace-write')
  permissions.length = 0

  const forked = await sessions.forkMain({ atSeq: 3, reason: 'test-permission-inherit' })

  const newAgent = sessions.ctx.agents.get(forked.newSessionId)
  assert.deepEqual(
    permissions.filter(item => item.session.id === forked.newSessionId).map(item => item.name),
    ['workspace-write'],
  )
  assert.equal(sessions.ctx.permissionPresets.current(newAgent.session), 'workspace-write')
  assert.equal(sessions.ctx.permissionPresets.current(sessions.ctx.agents.get(original.sessionId).session), 'workspace-write')
})

test('forkMain restores custom sandbox and approval permissions from the old main', async () => {
  const { sessions, permissions } = await setup()
  const original = await sessions.ensureMainSession(1)
  const oldSession = sessions.ctx.agents.get(original.sessionId).session
  oldSession.append('sandbox/mode', { mode: 'workspace-write' })
  oldSession.append('approval/policy', { policy: 'ask' })
  permissions.length = 0
  sessions.ctx.permissionPresets.current = () => 'custom'

  const forked = await sessions.forkMain({ atSeq: 3, reason: 'test-custom-permission-inherit' })

  const newSession = sessions.ctx.agents.get(forked.newSessionId).session
  assert.deepEqual(newSession.snapshotEvents().slice(-2), [
    { type: 'sandbox/mode', data: { mode: 'workspace-write' } },
    { type: 'approval/policy', data: { policy: 'ask' } },
  ])
  assert.equal(permissions.length, 0)
})

test('forkMain inherits the model selection chosen on the old main', async () => {
  const { sessions } = await setup()
  const original = await sessions.ensureMainSession(1)
  const oldAgent = sessions.ctx.agents.get(original.sessionId)
  oldAgent.model.select({ provider: 'modelhub', model: 'deepseek-v4-flash', reasoningEffort: 'high' })

  const forked = await sessions.forkMain({ atSeq: 3, reason: 'test-model-inherit' })

  assert.deepEqual(sessions.ctx.agents.get(forked.newSessionId).model.current(), {
    provider: 'modelhub',
    model: 'deepseek-v4-flash',
    reasoningEffort: 'high',
  })
})

test('forkMain keeps custom knob values when the old preset cannot be read', async () => {
  const { sessions, permissions } = await setup()
  const original = await sessions.ensureMainSession(1)
  const oldSession = sessions.ctx.agents.get(original.sessionId).session
  oldSession.append('sandbox/mode', { mode: 'workspace-write' })
  oldSession.append('approval/policy', { policy: 'ask' })
  permissions.length = 0
  sessions.ctx.permissionPresets.current = () => { throw new Error('projection unavailable') }

  const forked = await sessions.forkMain({ atSeq: 3, reason: 'test-permission-current-failure' })

  const newSession = sessions.ctx.agents.get(forked.newSessionId).session
  assert.deepEqual(newSession.snapshotEvents().slice(-2), [
    { type: 'sandbox/mode', data: { mode: 'workspace-write' } },
    { type: 'approval/policy', data: { policy: 'ask' } },
  ])
  assert.equal(permissions.length, 0)
})

test('forkMain preserves approval=never for a stored auto preset', async () => {
  const { sessions, permissions } = await setup()
  const original = await sessions.ensureMainSession(1)
  const oldSession = sessions.ctx.agents.get(original.sessionId).session
  oldSession.append('sandbox/mode', { mode: 'danger-full-access' })
  oldSession.append('approval/policy', { policy: 'never' })
  permissions.length = 0
  sessions.ctx.permissionPresets.current = () => 'auto'
  sessions.ctx.permissionPresets.resolve = name => (
    name === 'auto'
      ? { sandbox: 'danger-full-access', approval: 'ask' }
      : { sandbox: 'danger-full-access', approval: 'never' }
  )

  const forked = await sessions.forkMain({ atSeq: 3, reason: 'test-auto-preset-never' })

  const newSession = sessions.ctx.agents.get(forked.newSessionId).session
  assert.deepEqual(newSession.snapshotEvents().at(-1), {
    type: 'approval/policy',
    data: { policy: 'never' },
  })
  assert.ok(permissions.some(item => item.session.id === forked.newSessionId && item.name === 'auto'))
})

test('forkMain falls back to model/selection events when the old Agent handle is unavailable', async () => {
  const { sessions } = await setup()
  const original = await sessions.ensureMainSession(1)
  const oldAgent = sessions.ctx.agents.get(original.sessionId)
  oldAgent.session.append('model/selection', { provider: 'modelhub', model: 'deepseek-v4-flash' })
  oldAgent.model = undefined

  const forked = await sessions.forkMain({ atSeq: 3, reason: 'test-model-event-fallback' })

  assert.deepEqual(sessions.ctx.agents.get(forked.newSessionId).model.current(), {
    provider: 'modelhub',
    model: 'deepseek-v4-flash',
  })
})

test('forkMain migrates main-targeted schedules past the first list page', async () => {
  const { sessions, scheduleItems, scheduleEdits } = await setup()
  const original = await sessions.ensureMainSession(1)
  for (let i = 0; i < 205; i++) {
    scheduleItems.push({
      id: `sched-other-${i}`,
      target: { kind: 'session', sessionId: `session-other-${i}` },
      status: 'active',
    })
  }
  scheduleItems.push({
    id: 'sched-main-last-page',
    target: { kind: 'session', sessionId: original.sessionId },
    status: 'active',
  })
  sessions.ctx.schedule.list = async ({ limit = 100, offset = 0 } = {}) => {
    const items = scheduleItems.slice(offset, offset + limit)
    return { items, total: scheduleItems.length, limit, offset }
  }

  const targets = await sessions.listTargetSchedules(original.sessionId)
  assert.deepEqual(targets.map(item => item.id), ['sched-main-last-page'])

  const forked = await sessions.forkMain({ atSeq: 3, reason: 'test-schedule-pagination' })
  const edit = scheduleEdits.find(item => item.id === 'sched-main-last-page')
  assert.ok(edit)
  assert.equal(edit.patch.target.sessionId, forked.newSessionId)
  assert.equal(scheduleEdits.length, 1)
})


test('SessionManager flags history-import turns in TurnInfo', async () => {
  const ended = []
  const { sessions, state } = await setup((turn) => ended.push(turn))
  await state.update(data => { data.roleSessions.main = 'session-main-test' })
  const session = { id: 'session-main-test' }
  sessions.handleSessionEvent(session, { type: 'turn/start', data: { turn: 1 } })
  sessions.handleSessionEvent(session, {
    type: 'user/message',
    data: { turn: 1, source: { rpcId: 'arisu:history-import:t-1:abc' }, content: [{ type: 'text', text: '[主会话历史归档] ...' }] },
  })
  sessions.handleSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(ended.length, 1)
  assert.equal(ended[0].historyImport, true)
  sessions.handleSessionEvent(session, { type: 'turn/start', data: { turn: 2 } })
  sessions.handleSessionEvent(session, {
    type: 'user/message',
    data: { turn: 2, source: { rpcId: 'telegram:1:2' }, content: [{ type: 'text', text: '普通消息' }] },
  })
  sessions.handleSessionEvent(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(ended.length, 2)
  assert.equal(ended[1].historyImport, false)
})

test('SessionManager stamps the turn number on the inbound Telegram reply route', async () => {
  const { state, sessions } = await setup()
  const main = await sessions.ensureMainSession(1)
  const requestId = 'telegram:1:2'
  state.mutate(data => {
    addRecentRoute(data, '1:2', {
      sessionId: main.sessionId, role: 'main', at: Date.now(), requestId,
    })
  })
  await sessions.deliverTelegramMessageTo(main.sessionId, {
    chatId: '1', userId: 'u', messageId: 2, text: '普通消息', requestId, correction: false,
  })
  sessions.handleSessionEvent({ id: main.sessionId }, { type: 'turn/start', data: { turn: 1 } })
  sessions.handleSessionEvent({ id: main.sessionId }, {
    type: 'user/message',
    data: { turn: 1, source: { rpcId: requestId }, content: [{ type: 'text', text: '普通消息' }] },
  })
  assert.equal(state.data.routing.recentRoutes['1:2'].turn, 1)
  assert.equal(state.data.routing.recentRoutes['1:2'].requestId, undefined)
  sessions.handleSessionEvent({ id: main.sessionId }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await new Promise(resolve => setTimeout(resolve, 0))
})
