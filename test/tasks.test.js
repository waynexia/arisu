import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Logger } from '../lib/logger.js'
import { StateStore } from '../lib/state.js'
import { defaultConfig } from '../lib/config.js'
import { TaskManager } from '../lib/tasks.js'

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arisu-tasks-'))
  const config = defaultConfig()
  config.stateDir = dir
  const logger = new Logger(dir)
  const state = await StateStore.load(dir, logger)
  await state.update(data => { data.roleSessions.main = 'session-main-test' })
  const mainDeliveries = []
  const scheduleCalls = []
  let sessionCounter = 0
  const sessions = {
    ensureSession: async (options) => {
      if (options.sessionId) return { agent: {}, sessionId: options.sessionId, created: false }
      const sessionId = `session-task-test-${++sessionCounter}`
      await options.onCreated?.(sessionId)
      return { agent: {}, sessionId, created: true }
    },
    sendPrompt: async (sessionId, requestId, text) => {
      mainDeliveries.push({ sessionId, requestId, text })
    },
    deliverToMain: async (text, requestId) => {
      mainDeliveries.push({ sessionId: state.data.roleSessions.main, requestId, text })
    },
    queueToMain: (text, requestId) => {
      mainDeliveries.push({ sessionId: state.data.roleSessions.main, requestId, text })
    },
  }
  const ctx = {
    agents: { get: () => undefined, list: () => [] },
    sessionController: { cancel: async () => ({ accepted: true }) },
    workspaceRegistry: { archiveSession: async () => {} },
    schedule: {
      create: async (request) => {
        scheduleCalls.push(request)
        return { id: `sched-${scheduleCalls.length}`, ...request, status: 'active' }
      },
      edit: async () => ({ id: 'sched-1', deleted: true }),
      list: async () => ({ items: [] }),
    },
  }
  const notifications = []
  const tasks = new TaskManager({
    ctx,
    config,
    state,
    logger,
    sessions,
    notifyUser: async (text) => {
      notifications.push(text)
      return { chatId: '1', chunks: 1 }
    },
  })
  return { dir, config, state, logger, tasks, mainDeliveries, scheduleCalls, notifications }
}

test('TaskManager starts one-off tasks in isolated task sessions', async () => {
  const { tasks, mainDeliveries } = await setup()
  const result = await tasks.startOneOff('查快递', '查询快递状态并汇报')
  assert.equal(result.ok, true)
  assert.equal(result.task.kind, 'one-off')
  assert.equal(result.task.status, 'running')
  assert.ok(result.task.session_id.startsWith('session-task-test-'))
  assert.equal(tasks.get(result.task.task_id).sessionId, result.task.session_id)
  assert.equal(mainDeliveries.length, 1)
  assert.equal(mainDeliveries[0].sessionId, result.task.session_id)
  assert.match(mainDeliveries[0].text, /查询快递状态/)
})

test('TaskManager creates durable schedule for periodic task and reports back', async () => {
  const { tasks, scheduleCalls, mainDeliveries, notifications } = await setup()
  const created = await tasks.createSchedule({
    title: '盯机票',
    prompt: '检查北京到东京机票价格',
    kind: 'daily',
    time: '09:00',
    time_zone: 'Asia/Shanghai',
  })
  assert.equal(created.ok, true)
  assert.equal(created.task.kind, 'scheduled')
  assert.equal(created.task.status, 'scheduled')
  assert.deepEqual(created.task.schedule_ids, ['sched-1'])
  assert.equal(scheduleCalls.length, 1)
  assert.equal(scheduleCalls[0].target.kind, 'session')
  assert.equal(scheduleCalls[0].timing.kind, 'daily')
  const taskId = created.task.task_id
  const report = await tasks.handleTaskReport(taskId, {
    status: 'completed',
    summary: '发现了 1200 元的机票',
    notify_user: true,
  })
  assert.equal(report.ok, true)
  assert.equal(report.forwarded, true)
  assert.equal(notifications.length, 1)
  assert.ok(mainDeliveries.some(d => d.text.includes('发现了 1200 元的机票')))
  assert.equal(tasks.get(taskId).status, 'scheduled')
  assert.equal(tasks.get(taskId).lastReport.status, 'completed')
})

test('TaskManager implicit report on task turn end and task list text', async () => {
  const { tasks, mainDeliveries } = await setup()
  const started = await tasks.startOneOff('写总结', '写个总结')
  const task = tasks.get(started.task.task_id)
  await tasks.handleTurnEnd({
    sessionId: task.sessionId,
    role: 'task',
    turn: 1,
    reason: { kind: 'completed' },
    finalText: '总结完成了',
    assistantTexts: ['总结完成了'],
    userTexts: [],
    toolCalls: 1,
    toolNames: ['read'],
    reportedExplicitly: false,
    telegramChats: [],
    correctionDetected: false,
    startedAt: Date.now() - 10,
    endedAt: Date.now(),
  })
  assert.equal(tasks.get(task.id).status, 'completed')
  assert.ok(mainDeliveries.some(d => d.text.includes('总结完成了')))
  assert.match(tasks.formatTasksText(), /写总结/)
})

test('history-import turns do not trigger task reports or advance task run state', async () => {
  const { tasks, mainDeliveries } = await setup()
  const created = await tasks.createSchedule({
    title: '盯机票', prompt: '检查机票', kind: 'daily', time: '09:00', time_zone: 'Asia/Shanghai',
  })
  const task = tasks.get(created.task.task_id)
  const before = mainDeliveries.length
  await tasks.handleTurnEnd({
    sessionId: task.sessionId, role: 'task', turn: 2, reason: { kind: 'completed' },
    finalText: '已吸收主会话历史归档。', assistantTexts: ['已吸收主会话历史归档。'], userTexts: [],
    toolCalls: 0, toolNames: [], reportedExplicitly: false, telegramChats: [], correctionDetected: false,
    suppressReply: false, historyImport: true, startedAt: Date.now() - 10, endedAt: Date.now(),
  })
  assert.equal(mainDeliveries.length, before)
  assert.equal(tasks.get(task.id).lastRunAt, undefined)
  assert.equal(tasks.get(task.id).status, 'scheduled')
})
