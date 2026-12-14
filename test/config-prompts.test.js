import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/config.js'
import { buildTimingFromArgs } from '../lib/tasks.js'
import { looksLikeCorrection } from '../lib/prompts.js'
import {
  buildMainInstructions,
  buildTaskInstructions,
  buildTopicDirectorySection,
  buildMainMaintenancePrompt,
  buildHistoryImportPrompt,
  buildMainTriageInstructions,
  buildMainTriagePrompt,
  buildOffloadContinuationPrompt,
} from '../lib/prompts.js'

test('loadConfig merges config file and plugin config with expanded paths', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arisu-cfg-'))
  const file = path.join(dir, 'config.json')
  fs.writeFileSync(file, JSON.stringify({
    cwd: dir,
    stateDir: path.join(dir, 'state'),
    telegram: { proxy: 'http://127.0.0.1:7890', pollTimeoutSeconds: 10 },
    experience: { reflectAfterToolCalls: 9 },
  }))
  const { config, warnings } = await loadConfig({ configFile: file, timeZone: 'UTC' })
  assert.equal(config.cwd, dir)
  assert.equal(config.stateDir, path.join(dir, 'state'))
  assert.equal(config.telegram.proxy, 'http://127.0.0.1:7890')
  assert.equal(config.experience.reflectAfterToolCalls, 9)
  assert.equal(config.timeZone, 'UTC')
  assert.equal(warnings.length, 0)
})

test('loadConfig ignores deprecated mainSessionId with a warning', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arisu-cfg-'))
  const file = path.join(dir, 'config.json')
  fs.writeFileSync(file, JSON.stringify({
    cwd: dir,
    stateDir: path.join(dir, 'state'),
    mainSessionId: 'arisu-main',
  }))
  const { config, warnings } = await loadConfig({ configFile: file })
  assert.equal('mainSessionId' in config, false)
  assert.ok(warnings.some(warning => /mainSessionId/.test(warning)))
})

test('loadConfig normalizes routing and lifecycle defaults', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arisu-cfg-'))
  const file = path.join(dir, 'config.json')
  fs.writeFileSync(file, JSON.stringify({
    cwd: dir,
    stateDir: path.join(dir, 'state'),
    routing: {
      autoRoute: false,
      autoRouteThreshold: 2,
      autoRouteMargin: -1,
      mainTriage: false,
      mainTriageMinConfidence: 2,
      mainTriageTimeoutSeconds: 0,
      mainTriageMaxAnchors: 0,
    },
    lifecycle: { idleHours: 0.01, maxContinueDays: 0.1, sweepIntervalMinutes: 0.1, mainIdleMaintenance: false },
  }))
  const { config } = await loadConfig({ configFile: file })
  assert.equal(config.routing.autoRoute, false)
  assert.equal(config.routing.autoRouteThreshold, 1)
  assert.equal(config.routing.autoRouteMargin, 0)
  assert.equal(config.routing.mainTriage, false)
  assert.equal(config.routing.mainTriageMinConfidence, 1)
  assert.equal(config.routing.mainTriageTimeoutSeconds, 1)
  assert.equal(config.routing.mainTriageMaxAnchors, 1)
  assert.equal(config.lifecycle.idleHours, 0.1)
  assert.equal(config.lifecycle.maxContinueDays, 0.5)
  assert.equal(config.lifecycle.sweepIntervalMinutes, 1)
  assert.equal(config.lifecycle.mainIdleMaintenance, false)
  assert.equal(config.lifecycle.rewindAfterRoute, true)
})

test('buildTimingFromArgs validates and normalizes timings', () => {
  const config = { timeZone: 'Asia/Shanghai' }
  assert.deepEqual(buildTimingFromArgs({ kind: 'after', after_seconds: 30 }, config), { kind: 'after', after_seconds: 30 })
  assert.deepEqual(buildTimingFromArgs({ kind: 'daily', time: '9:05' }, config), {
    kind: 'daily',
    daily: { time: '09:05:00', time_zone: 'Asia/Shanghai' },
  })
  assert.deepEqual(buildTimingFromArgs({ kind: 'weekly', time: '09:00', weekdays: [5, 1, 5] }, config), {
    kind: 'weekly',
    weekly: { time: '09:00:00', time_zone: 'Asia/Shanghai', weekdays: [1, 5] },
  })
  assert.throws(() => buildTimingFromArgs({ kind: 'every', every_seconds: 10 }, config), /60/)
  assert.throws(() => buildTimingFromArgs({ kind: 'weekly', time: '9:00', weekdays: [] }, config), /weekdays/)
})

test('looksLikeCorrection detects common corrections', () => {
  assert.equal(looksLikeCorrection('不对，应该是明天'), true)
  assert.equal(looksLikeCorrection('以后别发这么长'), true)
  assert.equal(looksLikeCorrection('please remember I prefer tea'), true)
  assert.equal(looksLikeCorrection('今天天气怎么样'), false)
})

test('prompts expose routing instructions, topic directory and handoff summary', () => {
  const config = { cwd: '/tmp/work', stateDir: '/tmp/state' }
  const main = buildMainInstructions(config)
  assert.match(main, /arisu_topic_send/)
  assert.match(main, /arisu_offload_topic/)
  assert.match(main, /arisu_offload_topics/)
  assert.match(main, /6 小时/)
  assert.match(main, /5 天/)
  const maintenance = buildMainMaintenancePrompt({ idleHours: 6 })
  assert.match(maintenance, /arisu_offload_topics/)
  assert.match(maintenance, /topic_id/)
  assert.match(maintenance, /通读整个主会话/)
  const imported = buildHistoryImportPrompt({ title: '机票', transcript: '旧对话内容', fromSessionId: 's1' })
  assert.match(imported, /主会话历史归档/)
  assert.match(imported, /旧对话内容/)
  const topicTask = {
    id: 't-1', sessionId: 'session-1', title: '机票监控', prompt: 'p', kind: 'topic', status: 'active',
    createdAt: Date.now(), updatedAt: Date.now(), lastUserMessageAt: Date.now(), scheduleIds: [],
    keywords: ['机票'], summary: '价格 1800 元',
  }
  const topic = buildTaskInstructions(config, topicTask)
  assert.match(topic, /arisu_topic_update/)
  assert.match(topic, /会自动发回给用户/)
  assert.match(topic, /主会话历史归档/)
  const scheduledTask = { ...topicTask, kind: 'scheduled', title: '盯航班' }
  assert.match(buildTaskInstructions(config, scheduledTask), /主会话历史归档/)
  const section = buildTopicDirectorySection([topicTask], {
    manualTopicId: 't-1',
    mainHandoff: { summary: '交接内容', updatedAt: Date.now() },
  })
  assert.match(section, /session-1/)
  assert.match(section, /价格 1800 元/)
  assert.match(section, /手动/)
  assert.match(section, /交接内容/)
})

test('triage and continuation prompts carry the specific offload anchor', () => {
  const now = 1_000_000
  const task = {
    id: 't-1', sessionId: 'session-1', title: '快递查询', prompt: 'p', kind: 'topic', status: 'active',
    createdAt: now, updatedAt: now, scheduleIds: [], keywords: ['快递'], summary: '在途',
  }
  const anchor = {
    id: 'of-1', at: now - 60_000, taskId: 't-1', sessionId: 'session-1', sourceSessionId: 'session-main',
    turns: [2], userText: '帮我跟进那个快递', assistantText: '已经在查了', kind: 'offload',
  }
  const instructions = buildMainTriageInstructions()
  assert.match(instructions, /只输出一行 JSON/)
  assert.match(instructions, /返回 main/)
  const triagePrompt = buildMainTriagePrompt({
    message: '后来怎么样？',
    candidates: [{ anchor, task }],
    now,
  })
  assert.match(triagePrompt, /后来怎么样？/)
  assert.match(triagePrompt, /offload:of-1/)
  assert.match(triagePrompt, /帮我跟进那个快递/)
  assert.match(triagePrompt, /1 分钟前 offload/)
  const continuation = buildOffloadContinuationPrompt({
    anchor,
    task,
    message: '后来怎么样？',
  })
  assert.match(continuation, /主会话入口续问/)
  assert.match(continuation, /offload 锚点 of-1/)
  assert.match(continuation, /帮我跟进那个快递/)
  assert.match(continuation, /后来怎么样？/)
})
