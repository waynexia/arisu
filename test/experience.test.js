import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Logger } from '../lib/logger.js'
import { MemoryStore, SkillStore } from '../lib/experience.js'
import { defaultConfig } from '../lib/config.js'

function setup(maxUser = 300) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arisu-exp-'))
  const config = defaultConfig()
  config.stateDir = dir
  config.experience.userMemoryMaxChars = maxUser
  config.experience.memoryMaxChars = 4000
  const logger = new Logger(dir)
  const memory = new MemoryStore(dir, config, logger)
  const skills = new SkillStore(dir, config, logger)
  return { dir, config, logger, memory, skills }
}

test('MemoryStore add, replace, remove and cap enforcement', async () => {
  const { memory } = setup(120)
  await memory.init()
  const added = await memory.add('user', '用户喜欢简洁回答')
  assert.ok(added.chars > 0)
  let content = await memory.read('user')
  assert.match(content, /用户喜欢简洁回答/)
  await memory.replace('user', '用户喜欢简洁回答', '用户喜欢直接给结论')
  content = await memory.read('user')
  assert.match(content, /用户喜欢直接给结论/)
  await memory.remove('user', '- 用户喜欢直接给结论\n')
  content = await memory.read('user')
  assert.doesNotMatch(content, /用户喜欢直接给结论/)
  const tooLong = 'x'.repeat(100)
  await memory.add('user', tooLong)
  await assert.rejects(() => memory.add('user', tooLong), /已满/)
})

test('SkillStore lifecycle and provider candidate/definition', async () => {
  const { skills } = setup()
  await skills.init()
  await skills.create('flight-price-watch', 'Monitor flight prices', 'Step 1: check\nStep 2: compare')
  const list = await skills.list()
  assert.equal(list.length, 1)
  assert.equal(list[0].name, 'flight-price-watch')
  const viewed = await skills.view('flight-price-watch')
  assert.match(viewed.content, /Step 1/)
  await skills.patch('flight-price-watch', 'Step 2: compare', 'Step 2: compare and notify')
  assert.match((await skills.view('flight-price-watch')).content, /notify/)
  await skills.update('flight-price-watch', 'Updated body', 'Updated description')
  assert.equal((await skills.list())[0].description, 'Updated description')
  await assert.rejects(() => skills.create('Bad Name', 'd', 'c'), /kebab-case/)
  await assert.rejects(() => skills.create('flight-price-watch', 'd', 'c'), /已存在/)

  let control
  const create = skills.createProviderRegistration()
  control = { signal: new AbortController().signal, invalidate: () => {} }
  const provider = create(control)
  const candidates = await provider.list()
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].name, 'flight-price-watch')
  const def = await provider.get(candidates[0])
  assert.equal(def.content, 'Updated body')
  const archived = await skills.delete('flight-price-watch')
  assert.ok(fs.existsSync(archived.archivedTo))
  assert.equal((await skills.list()).length, 0)
})
