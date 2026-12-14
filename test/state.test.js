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

test('StateStore normalizes offload anchors and reply-route metadata', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arisu-state-normalize-'))
  const logger = new Logger(dir)
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    roleSessions: { main: 's-main' },
    routing: {
      recentRoutes: {
        '100:1': { sessionId: 's-main', role: 'main', at: 123, turn: 2, requestId: 'telegram:100:1' },
        '100:bad': { sessionId: 's-main', role: 'other', at: 1 },
      },
      offloads: [
        {
          id: 'of-1', at: 100, taskId: 't-1', sessionId: 's-topic', sourceSessionId: 's-main',
          turns: [2, 2, 3, 'x'], userText: '旧消息', assistantText: '旧回复', kind: 'offload_batch',
        },
        { id: 'missing-task', sessionId: 's', sourceSessionId: 's-main' },
        'not-an-object',
      ],
    },
  }))
  const store = await StateStore.load(dir, logger)
  assert.equal(store.data.routing.recentRoutes['100:1'].turn, 2)
  assert.equal(store.data.routing.recentRoutes['100:1'].requestId, 'telegram:100:1')
  assert.equal(store.data.routing.recentRoutes['100:bad'], undefined)
  assert.equal(store.data.routing.offloads.length, 1)
  assert.deepEqual(store.data.routing.offloads[0].turns, [2, 3])
  assert.equal(store.data.routing.offloads[0].kind, 'offload_batch')
  assert.equal(store.data.routing.offloads[0].assistantText, '旧回复')
})
