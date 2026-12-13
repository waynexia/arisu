import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Logger } from '../lib/logger.js'
import { StateStore } from '../lib/state.js'
import { defaultConfig } from '../lib/config.js'
import { MemoryStore, SkillStore } from '../lib/experience.js'
import { buildTools } from '../lib/tools.js'
import { ReflectionManager } from '../lib/reflection.js'

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arisu-tools-'))
  const config = defaultConfig()
  config.stateDir = dir
  const logger = new Logger(dir)
  const state = await StateStore.load(dir, logger)
  const memory = new MemoryStore(dir, config, logger)
  const skills = new SkillStore(dir, config, logger)
  await memory.init()
  await skills.init()
  return { dir, config, logger, state, memory, skills }
}

test('tools expose memory and skill management and return structured errors', async () => {
  const { config, logger, state, memory, skills } = await setup()
  const tasks = { handleTaskReport: async () => ({ ok: true }) }
  const build = buildTools({
    config,
    logger,
    tasks,
    memory,
    skills,
    notifyUser: async () => ({ chatId: '1', chunks: 1 }),
    scheduleList: async () => [],
    scheduleCancel: async () => ({}),
    remind: async () => ({}),
  })
  const reflectionTools = build({ role: 'reflection', sessionId: 's', preset: 'arisu-task', title: 't' })
  assert.deepEqual(reflectionTools.map(t => t.name).sort(), ['arisu_memory', 'arisu_skill_manage'])
  const memTool = reflectionTools.find(t => t.name === 'arisu_memory')
  const skillTool = reflectionTools.find(t => t.name === 'arisu_skill_manage')
  const added = await memTool.execute({ action: 'add', target: 'memory', text: '重要事实' }, {})
  assert.equal(added.ok, true)
  assert.match(await memory.read('memory'), /重要事实/)
  const created = await skillTool.execute({ action: 'create', name: 'test-skill', description: '测试技能', content: '步骤' }, {})
  assert.equal(created.ok, true)
  const bad = await memTool.execute({ action: 'replace', target: 'memory', old_text: '不存在', new_text: 'x' }, {})
  assert.equal(bad.ok, false)
  const mainTools = build({ role: 'main', sessionId: 'arisu-main', preset: 'arisu-main', title: 'Arisu' })
  assert.ok(mainTools.some(t => t.name === 'arisu_notify'))
  assert.ok(mainTools.some(t => t.name === 'arisu_schedule_create'))
  const taskTools = build({ role: 'task', sessionId: 's', preset: 'arisu-task', task: { id: 't1' } })
  assert.ok(taskTools.some(t => t.name === 'arisu_report'))
})

test('ReflectionManager enqueues, runs reflection session, and logs correction', async () => {
  const { config, logger, state } = await setup()
  const sentPrompts = []
  const archived = []
  const sessions = {
    ensureSession: async () => ({ agent: {}, created: true }),
    sendPrompt: async (sessionId, requestId, text) => {
      sentPrompts.push({ sessionId, requestId, text })
      // Simulate the reflection turn finishing asynchronously.
      setImmediate(() => {
        reflection.handleInternalTurnEnd('reflection', {
          sessionId,
          role: 'reflection',
          turn: 1,
          finalText: '已更新记忆',
          assistantTexts: ['已更新记忆'],
          userTexts: [],
          toolCalls: 1,
          toolNames: ['arisu_memory'],
          reportedExplicitly: false,
          telegramChats: [],
          correctionDetected: false,
          startedAt: Date.now(),
          endedAt: Date.now(),
        })
      })
    },
  }
  const ctx = {
    workspaceRegistry: { archiveSession: async (id) => { archived.push(id) } },
  }
  const reflection = new ReflectionManager({
    ctx,
    config,
    state,
    logger,
    sessions,
    lifetime: new AbortController().signal,
  })
  reflection.maybeAfterMainTurn({
    sessionId: config.mainSessionId,
    role: 'main',
    turn: 1,
    finalText: '好的，以后用短回答',
    assistantTexts: ['好的，以后用短回答'],
    userTexts: ['不对，以后用短回答'],
    toolCalls: 0,
    toolNames: [],
    reportedExplicitly: false,
    telegramChats: [],
    correctionDetected: true,
    startedAt: Date.now() - 10,
    endedAt: Date.now(),
  })
  for (let i = 0; i < 50 && sentPrompts.length === 0; i++) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(sentPrompts.length, 1)
  assert.match(sentPrompts[0].text, /不对，以后用短回答/)
  for (let i = 0; i < 50 && archived.length === 0; i++) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(archived.length, 1)
  assert.ok(fs.existsSync(path.join(config.stateDir, 'logs', 'corrections.jsonl')))
  assert.equal(Object.keys(state.data.internalSessions).length, 0)
  await reflection.stop()
})
