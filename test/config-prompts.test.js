import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/config.js'
import { buildTimingFromArgs } from '../lib/tasks.js'
import { looksLikeCorrection } from '../lib/prompts.js'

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
