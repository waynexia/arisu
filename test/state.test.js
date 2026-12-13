import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Logger } from '../lib/logger.js'
import { StateStore } from '../lib/state.js'

test('StateStore persists mutations and recovers from corrupt JSON', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arisu-state-'))
  const logger = new Logger(dir)
  const store = await StateStore.load(dir, logger)
  assert.equal(store.data.telegram.offset, 0)
  await store.update(data => {
    data.telegram.offset = 42
    data.tasks['t-1'] = {
      id: 't-1',
      sessionId: 's-1',
      title: 'demo',
      prompt: 'do it',
      kind: 'one-off',
      status: 'starting',
      createdAt: 1,
      updatedAt: 1,
      scheduleIds: [],
    }
  })
  const reloaded = await StateStore.load(dir, logger)
  assert.equal(reloaded.data.telegram.offset, 42)
  assert.equal(reloaded.data.tasks['t-1'].title, 'demo')

  fs.writeFileSync(path.join(dir, 'state.json'), '{broken')
  const recovered = await StateStore.load(dir, logger)
  assert.equal(recovered.data.telegram.offset, 0)
  const backups = fs.readdirSync(dir).filter(name => name.includes('.corrupt-'))
  assert.equal(backups.length, 1)
})
