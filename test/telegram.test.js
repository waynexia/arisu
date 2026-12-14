import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Logger } from '../lib/logger.js'
import { StateStore } from '../lib/state.js'
import { TelegramApi, TelegramGateway } from '../lib/telegram.js'

class FakeTransport {
  constructor() {
    this.sent = []
    this.updates = []
  }
  async getMe() {
    return { ok: true, result: { username: 'test_bot' } }
  }
  async getUpdates() {
    return { ok: true, result: [] }
  }
  async sendMessage(chatId, text) {
    this.sent.push({ chatId, text })
    return { ok: true, result: { message_id: this.sent.length } }
  }
}

async function makeGateway(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arisu-tg-'))
  const logger = new Logger(dir)
  const state = await StateStore.load(dir, logger)
  const transport = new FakeTransport()
  const received = []
  const sentRoutes = []
  const gateway = new TelegramGateway({
    host: {
      transport,
      proxy: '',
      apiBase: 'https://api.telegram.org',
      allowedUsers: options.allowedUsers ?? [],
      allowedChats: [],
      ownerBinding: 'first-user',
      configuredOwnerChatId: options.ownerChatId,
      pollTimeoutSeconds: 1,
    },
    state,
    logger,
    onMessage: async (message) => { received.push(message) },
    onSent: async (info) => { sentRoutes.push(info) },
  })
  return { dir, state, transport, received, sentRoutes, gateway }
}

function update(updateId, chatId, userId, text) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId + 100,
      chat: { id: chatId, type: 'private' },
      from: { id: userId, username: 'owner' },
      text,
    },
  }
}

test('TelegramGateway binds first user and delivers messages, offset persisted', async () => {
  const { state, received, gateway } = await makeGateway()
  await gateway.handleUpdate(update(1, 555, 555, '你好'))
  assert.equal(state.data.telegram.offset, 2)
  assert.equal(state.data.telegram.ownerUserId, '555')
  assert.equal(state.data.telegram.ownerChatId, '555')
  assert.equal(received.length, 1)
  assert.equal(received[0].text, '你好')
  assert.equal(received[0].requestId, 'telegram:555:101')
  const sent = await gateway.notifyOwner('hi')
  assert.deepEqual(sent, { chatId: '555', chunks: 1 })
})

test('TelegramGateway carries reply-to ids and records sent message route metadata', async () => {
  const { gateway, received, sentRoutes } = await makeGateway({ ownerChatId: '555' })
  const updateWithReply = {
    update_id: 30,
    message: {
      message_id: 130,
      chat: { id: 555, type: 'private' },
      from: { id: 555, username: 'owner' },
      text: '回复那个话题',
      reply_to_message: { message_id: 99 },
    },
  }
  await gateway.handleUpdate(updateWithReply)
  assert.equal(received.length, 1)
  assert.equal(received[0].replyToMessageId, 99)
  await gateway.notifyOwner('topic reply', undefined, { sessionId: 'session-t', taskId: 't-1', role: 'task' })
  assert.equal(sentRoutes.length, 1)
  assert.equal(sentRoutes[0].chatId, '555')
  assert.equal(sentRoutes[0].messageId, 1)
  assert.equal(sentRoutes[0].meta.sessionId, 'session-t')
  assert.equal(sentRoutes[0].meta.taskId, 't-1')
})

test('TelegramGateway rejects unauthorized users and enforces allowedUsers', async () => {
  const { transport, received, gateway } = await makeGateway({ allowedUsers: ['42'] })
  await gateway.handleUpdate(update(10, 99, 99, 'hello'))
  assert.equal(received.length, 0)
  assert.ok(transport.sent.some(item => item.chatId === '99' && item.text.includes('未授权')))
  await gateway.handleUpdate(update(11, 42, 42, '/start'))
  assert.equal(received.length, 1)
  assert.equal(received[0].userId, '42')
})

test('sendMessage splits long messages and enforces ok responses', async () => {
  const { transport, gateway } = await makeGateway({ ownerChatId: '777' })
  await gateway.notifyOwner('段'.repeat(5000))
  assert.equal(transport.sent.length, 2)
  assert.ok(transport.sent.every(item => item.chatId === '777' && item.text.length <= 3900))
  const bad = new FakeTransport()
  bad.sendMessage = async () => ({ ok: false, error_code: 400, description: 'bad' })
  const g2 = new TelegramGateway({
    host: {
      transport: bad,
      proxy: '',
      apiBase: 'https://api.telegram.org',
      allowedUsers: [],
      allowedChats: [],
      ownerBinding: 'first-user',
      configuredOwnerChatId: '1',
      pollTimeoutSeconds: 1,
    },
    state: { data: { telegram: { offset: 0 } }, save: async () => {} },
    logger: new Logger(fs.mkdtempSync(path.join(os.tmpdir(), 'arisu-tg2-'))),
    onMessage: async () => {},
  })
  await assert.rejects(() => g2.notifyOwner('x'), /发送失败/)
})

test('TelegramApi talks to an HTTP endpoint without proxy', async () => {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/botTOKEN/getMe') res.end(JSON.stringify({ ok: true, result: { username: 'localbot' } }))
      else if (req.url === '/botTOKEN/sendMessage') {
        const parsed = JSON.parse(body)
        res.end(JSON.stringify({ ok: true, result: { chat_id: parsed.chat_id, text: parsed.text } }))
      } else {
        res.statusCode = 404
        res.end('{"ok":false,"error_code":404,"description":"not found"}')
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = server.address().port
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arisu-api-'))
    const api = new TelegramApi('TOKEN', `http://127.0.0.1:${port}`, undefined, new Logger(dir))
    const me = await api.getMe()
    assert.equal(me.result.username, 'localbot')
    const sent = await api.sendMessage('123', 'hello')
    assert.equal(sent.result.text, 'hello')
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})
