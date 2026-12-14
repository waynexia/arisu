import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import type { InboundMessage, StateData } from './types.js'
import type { Logger } from './logger.js'
import { abortError, errorMessage, sleep, splitText } from './util.js'

export interface ProxyInfo {
  hostname: string
  port: number
  auth?: string
}

export function parseProxyUrl(proxy: string | undefined): ProxyInfo | undefined {
  const trimmed = proxy?.trim()
  if (!trimmed) return undefined
  try {
    const url = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`)
    if (!url.hostname) return undefined
    const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
    if (!Number.isInteger(port) || port <= 0) return undefined
    const auth = url.username ? `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}` : undefined
    return { hostname: url.hostname, port, ...(auth ? { auth } : {}) }
  } catch {
    return undefined
  }
}

interface TelegramRequestOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

interface HttpResponseData {
  statusCode: number
  text: string
}

function requestOnce(
  options: {
    protocol: 'http:' | 'https:'
    hostname: string
    port: number
    path: string
    method: string
    headers: Record<string, string>
    body?: string
    proxy?: ProxyInfo
  },
  signal: AbortSignal,
): Promise<HttpResponseData> {
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup: Array<() => void> = []
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      for (const dispose of cleanup.splice(0)) dispose()
      reject(error instanceof Error ? error : new Error(String(error)))
    }
    const done = (value: HttpResponseData) => {
      if (settled) return
      settled = true
      for (const dispose of cleanup.splice(0)) dispose()
      resolve(value)
    }
    const bytes = options.body ? Buffer.from(options.body) : undefined
    const headers: Record<string, string | number> = {
      ...options.headers,
      accept: 'application/json',
      'accept-encoding': 'identity',
    }
    if (bytes) headers['content-length'] = bytes.length

    const start = async () => {
      let socket: tls.TLSSocket | undefined
      let agent: http.Agent | undefined
      const onAbort = () => {
        const reason = signal.reason instanceof Error ? signal.reason : abortError()
        if (req) req.destroy(reason)
        if (req2) req2.destroy(reason)
        if (socket) socket.destroy(reason)
        fail(reason)
      }
      let req: http.ClientRequest | undefined
      let req2: http.ClientRequest | undefined
      signal.addEventListener('abort', onAbort, { once: true })
      cleanup.push(() => signal.removeEventListener('abort', onAbort))
      const onResponse = (res: http.IncomingMessage) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > 6 * 1024 * 1024) {
            res.destroy(new Error('response too large'))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          socket?.destroy()
          done({ statusCode: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
        })
        res.on('error', error => {
          socket?.destroy()
          fail(error)
        })
        cleanup.push(() => res.destroy())
      }

      try {
        if (options.proxy && options.protocol === 'https:') {
          // HTTPS target through an HTTP CONNECT proxy.
          socket = await new Promise<tls.TLSSocket>((resolveTls, rejectTls) => {
            const proxyReq = http.request({
              host: options.proxy!.hostname,
              port: options.proxy!.port,
              method: 'CONNECT',
              path: `${options.hostname}:${options.port}`,
              headers: {
                host: `${options.hostname}:${options.port}`,
                ...(options.proxy!.auth
                  ? { 'proxy-authorization': `Basic ${Buffer.from(options.proxy!.auth).toString('base64')}` }
                  : {}),
              },
            })
            let proxySettled = false
            const proxyAbort = () => {
              proxyReq.destroy(abortError())
              if (!proxySettled) {
                proxySettled = true
                rejectTls(abortError())
              }
            }
            signal.addEventListener('abort', proxyAbort, { once: true })
            cleanup.push(() => signal.removeEventListener('abort', proxyAbort))
            proxyReq.setTimeout(15000, () => proxyReq.destroy(new Error('代理 CONNECT 超时')))
            proxyReq.on('connect', (res, rawSocket, head) => {
              if (proxySettled) {
                rawSocket.destroy()
                return
              }
              if (res.statusCode !== 200) {
                proxySettled = true
                rawSocket.destroy()
                rejectTls(new Error(`代理 CONNECT 失败：HTTP ${res.statusCode}`))
                return
              }
              if (head && head.length > 0) rawSocket.unshift(head)
              const tlsSocket = tls.connect({ socket: rawSocket, servername: options.hostname })
              const tlsAbort = () => tlsSocket.destroy(abortError())
              signal.addEventListener('abort', tlsAbort, { once: true })
              cleanup.push(() => signal.removeEventListener('abort', tlsAbort))
              tlsSocket.once('secureConnect', () => {
                if (proxySettled) return
                proxySettled = true
                resolveTls(tlsSocket)
              })
              tlsSocket.once('error', error => {
                if (proxySettled) return
                proxySettled = true
                rejectTls(error)
              })
            })
            proxyReq.on('error', error => {
              if (proxySettled) return
              proxySettled = true
              rejectTls(error)
            })
            proxyReq.end()
          })
          const tlsAgent = new https.Agent({ keepAlive: false, maxSockets: 1 })
          tlsAgent.createConnection = ((_opts: unknown, callback?: (err: Error | null, stream?: tls.TLSSocket) => void) => {
            if (callback) callback(null, socket)
            return socket
          }) as any
          agent = tlsAgent
        } else if (options.proxy && options.protocol === 'http:') {
          // Plain HTTP through an HTTP proxy uses the absolute-form request target.
          agent = new http.Agent({ keepAlive: false, maxSockets: 1 })
        }

        const requestPath = options.proxy && options.protocol === 'http:'
          ? new URL(options.path, `${options.protocol}//${options.hostname}:${options.port}`).toString()
          : options.path
        const requestOptions: http.RequestOptions = {
          host: options.proxy && options.protocol === 'http:' ? options.proxy.hostname : options.hostname,
          port: options.proxy && options.protocol === 'http:' ? options.proxy.port : options.port,
          path: requestPath,
          method: options.method,
          headers: options.protocol === 'http:' && options.proxy
            ? {
                ...headers,
                host: options.hostname,
                ...(options.proxy.auth
                  ? { 'proxy-authorization': `Basic ${Buffer.from(options.proxy.auth).toString('base64')}` }
                  : {}),
              }
            : headers,
          ...(agent ? { agent } : {}),
        }
        const transport = options.protocol === 'https:' ? https : http
        req2 = transport.request(requestOptions, onResponse)
        req = req2
        req2.on('error', error => {
          socket?.destroy()
          fail(error)
        })
        cleanup.push(() => {
          req2?.destroy()
          socket?.destroy()
          agent?.destroy()
        })
        if (bytes) req2.write(bytes)
        req2.end()
      } catch (error) {
        socket?.destroy()
        agent?.destroy()
        fail(error)
      }
    }
    void start()
  })
}

export class TelegramApi {
  readonly proxy?: ProxyInfo

  constructor(
    private readonly token: string,
    private readonly apiBase: string,
    proxy: string | undefined,
    private readonly logger: Logger,
  ) {
    this.proxy = parseProxyUrl(proxy)
  }

  private sanitize(text: string): string {
    if (!text) return text
    return text.split(this.token).join('[redacted]')
  }

  private async call(method: string, body: Record<string, unknown>, options: TelegramRequestOptions = {}): Promise<any> {
    const controller = new AbortController()
    const outerSignal = options.signal
    const onAbort = () => {
      const reason = outerSignal?.reason
      controller.abort(reason instanceof Error ? reason : abortError())
    }
    if (outerSignal?.aborted) onAbort()
    else outerSignal?.addEventListener('abort', onAbort, { once: true })
    const timeoutMs = options.timeoutMs ?? 20000
    const timer = setTimeout(() => controller.abort(new Error('Telegram 请求超时')), Math.max(1000, timeoutMs))
    try {
      const url = new URL(this.apiBase)
      const basePath = url.pathname.replace(/\/+$/, '')
      const protocol = url.protocol === 'http:' ? 'http:' : 'https:'
      const port = url.port ? Number(url.port) : protocol === 'https:' ? 443 : 80
      const payload = JSON.stringify(body ?? {})
      const response = await requestOnce(
        {
          protocol,
          hostname: url.hostname,
          port,
          path: `${basePath}/bot${this.token}/${method}`,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: payload,
          proxy: this.proxy,
        },
        controller.signal,
      )
      let parsed: any
      try {
        parsed = JSON.parse(response.text)
      } catch {
        throw new Error(`Telegram 返回非 JSON 响应（HTTP ${response.statusCode}）`)
      }
      if (response.statusCode >= 400 && parsed?.ok !== false) {
        throw new Error(`Telegram HTTP ${response.statusCode}`)
      }
      return parsed
    } catch (error) {
      const reason = controller.signal.aborted ? controller.signal.reason : undefined
      const message = errorMessage(reason instanceof Error ? reason : error)
      const wrapped = new Error(this.sanitize(`Telegram ${method} 请求失败：${message}`))
      wrapped.name = (error instanceof Error ? error.name : 'Error')
      throw wrapped
    } finally {
      clearTimeout(timer)
      outerSignal?.removeEventListener('abort', onAbort)
    }
  }

  getMe(signal?: AbortSignal): Promise<any> {
    return this.call('getMe', {}, { signal, timeoutMs: 15000 })
  }

  getUpdates(offset: number, timeoutSeconds: number, signal?: AbortSignal): Promise<any> {
    return this.call(
      'getUpdates',
      { offset, timeout: timeoutSeconds, allowed_updates: ['message'] },
      { signal, timeoutMs: timeoutSeconds * 1000 + 15000 },
    )
  }

  async sendMessage(chatId: string, text: string, signal?: AbortSignal): Promise<any> {
    return this.call(
      'sendMessage',
      { chat_id: chatId, text, link_preview_options: { is_disabled: true } },
      { signal, timeoutMs: 20000 },
    )
  }

  deleteWebhook(signal?: AbortSignal): Promise<any> {
    return this.call('deleteWebhook', { drop_pending_updates: false }, { signal, timeoutMs: 15000 })
  }
}

export interface TelegramTransport {
  getMe(signal?: AbortSignal): Promise<any>
  getUpdates(offset: number, timeoutSeconds: number, signal?: AbortSignal): Promise<any>
  sendMessage(chatId: string, text: string, signal?: AbortSignal): Promise<any>
}

export interface TelegramGatewayHost {
  readonly transport: TelegramTransport
  readonly proxy: string
  readonly apiBase: string
  readonly allowedUsers: string[]
  readonly allowedChats: string[]
  readonly ownerBinding: 'first-user' | 'closed'
  readonly configuredOwnerChatId?: string
  readonly pollTimeoutSeconds: number
}

export interface TelegramGatewayDeps {
  host: TelegramGatewayHost
  state: { data: StateData; save(): Promise<void> }
  logger: Logger
  onMessage(message: InboundMessage): Promise<void>
  onBound?(message: InboundMessage): Promise<void> | void
  onSent?(info: { chatId: string; messageId: number; meta: TelegramSendMeta }): Promise<void> | void
}

export interface TelegramSendMeta {
  sessionId?: string
  taskId?: string
  role?: 'main' | 'task'
  /** Originating main/task turn, used to migrate replies after a main fork. */
  turn?: number
}

export class TelegramGateway {
  private controller?: AbortController
  private loopPromise?: Promise<void>
  private stopped = false
  private lastSendAt = new Map<string, number>()

  constructor(private readonly deps: TelegramGatewayDeps) {}

  private get state() {
    return this.deps.state
  }

  private isAuthorized(userId: string, chatId: string): boolean {
    const { allowedUsers, allowedChats, ownerBinding } = this.deps.host
    const owner = this.state.data.telegram.ownerUserId
    if (allowedUsers.length > 0) {
      if (!allowedUsers.includes(userId)) return false
      if (allowedChats.length > 0 && !allowedChats.includes(chatId)) return false
      return true
    }
    if (allowedChats.length > 0) return allowedChats.includes(chatId)
    if (owner) return owner === userId
    return ownerBinding === 'first-user'
  }

  async sendMessage(
    chatId: string,
    text: string,
    signal?: AbortSignal,
    meta?: TelegramSendMeta,
  ): Promise<{ chatId: string; chunks: number }> {
    const parts = splitText(text, 3900).filter(part => part.length > 0)
    if (parts.length === 0) return { chatId, chunks: 0 }
    let sent = 0
    for (const part of parts) {
      const now = Date.now()
      const previous = this.lastSendAt.get(chatId) ?? 0
      const waitMs = 350 - (now - previous)
      if (waitMs > 0) await sleep(waitMs, signal).catch(() => {})
      const result = await this.deps.host.transport.sendMessage(chatId, part, signal)
      if (!result?.ok) {
        throw new Error(`Telegram 发送失败：${result?.description ?? result?.error_code ?? 'unknown'}`)
      }
      const sentMessageId = Number(result?.result?.message_id ?? result?.message_id)
      if (meta && Number.isInteger(sentMessageId) && sentMessageId > 0) {
        try {
          await this.deps.onSent?.({ chatId, messageId: sentMessageId, meta })
        } catch {
          // route recording is best effort
        }
      }
      this.lastSendAt.set(chatId, Date.now())
      sent += 1
    }
    return { chatId, chunks: sent }
  }

  ownerChatId(): string | undefined {
    return this.deps.host.configuredOwnerChatId || this.state.data.telegram.ownerChatId
  }

  async notifyOwner(
    text: string,
    signal?: AbortSignal,
    meta?: TelegramSendMeta,
  ): Promise<{ chatId: string; chunks: number }> {
    const chatId = this.ownerChatId()
    if (!chatId) throw new Error('Telegram 尚未绑定：请先在 Telegram 给 Arisu bot 发送 /start 或一条消息')
    const trimmed = text.trim()
    if (!trimmed) throw new Error('通知内容不能为空')
    return this.sendMessage(chatId, trimmed, signal, meta)
  }

  async handleUpdate(update: any): Promise<void> {
    const updateId = typeof update?.update_id === 'number' ? update.update_id : undefined
    if (updateId !== undefined && updateId >= this.state.data.telegram.offset) {
      this.state.data.telegram.offset = updateId + 1
    }
    const message = update?.message
    if (!message || typeof message !== 'object') {
      if (updateId !== undefined) await this.state.save()
      return
    }
    const text = typeof message.text === 'string' ? message.text : typeof message.caption === 'string' ? message.caption : ''
    const chatId = message.chat?.id !== undefined ? String(message.chat.id) : undefined
    const userId = message.from?.id !== undefined ? String(message.from.id) : undefined
    const messageId = typeof message.message_id === 'number' ? message.message_id : undefined
    if (!chatId || !userId || !messageId || !text.trim()) {
      if (updateId !== undefined) await this.state.save()
      return
    }
    const requestId = `telegram:${chatId}:${messageId}`
    const inbound: InboundMessage = {
      chatId,
      userId,
      username: message.from?.username ? String(message.from.username) : undefined,
      text,
      messageId,
      requestId,
      ...(typeof message.reply_to_message?.message_id === 'number'
        ? { replyToMessageId: message.reply_to_message.message_id }
        : {}),
    }
    const authorized = this.isAuthorized(userId, chatId)
    if (!authorized) {
      this.deps.logger.warn(`收到未授权 Telegram 消息：chat=${chatId} user=${userId}`)
      await this.sendMessage(chatId, '抱歉，这是 Arisu 的私人助手，未授权访问。').catch(() => {})
      if (updateId !== undefined) await this.state.save()
      return
    }
    const firstBind = !this.state.data.telegram.ownerUserId
    if (firstBind) {
      this.state.data.telegram.ownerUserId = userId
      this.state.data.telegram.ownerChatId = chatId
      this.state.data.telegram.boundAt = Date.now()
      this.deps.logger.info(`Telegram 已绑定用户 ${userId}，聊天 ${chatId}`)
      try {
        await this.deps.onBound?.(inbound)
      } catch (error) {
        this.deps.logger.error('onBound 处理失败', error)
      }
    } else if (!this.state.data.telegram.ownerChatId) {
      this.state.data.telegram.ownerChatId = chatId
    }
    try {
      await this.state.save()
    } catch (error) {
      this.deps.logger.error('保存 Telegram offset/绑定状态失败', error)
    }
    try {
      await this.deps.onMessage(inbound)
    } catch (error) {
      this.deps.logger.error(`处理 Telegram 消息失败 (${requestId})`, error)
      await this.sendMessage(chatId, `Arisu 处理消息时出错：${errorMessage(error)}`).catch(() => {})
    }
  }

  async pollLoop(signal: AbortSignal): Promise<void> {
    const { transport, pollTimeoutSeconds } = this.deps.host
    let backoff = 2000
    let meChecked = false
    while (!signal.aborted && !this.stopped) {
      try {
        if (!meChecked) {
          const me = await transport.getMe(signal)
          if (me?.ok) {
            meChecked = true
            this.state.data.telegram.botUsername = me.result?.username
            await this.state.save().catch(() => {})
            this.deps.logger.info(`Telegram bot 已连接：@${me.result?.username ?? 'unknown'}`)
          } else if (me?.error_code === 401) {
            this.deps.logger.error(`Telegram token 无效：${me.description ?? '401'}`)
            return
          } else {
            this.deps.logger.warn(`Telegram getMe 未成功：${me?.description ?? 'unknown'}`)
          }
        }
        const offset = this.state.data.telegram.offset || 0
        const updates = await transport.getUpdates(offset, pollTimeoutSeconds, signal)
        if (updates?.ok) {
          backoff = 2000
          const list = Array.isArray(updates.result) ? updates.result : []
          if (list.length === 0) {
            this.state.data.telegram.lastPollAt = Date.now()
          }
          for (const update of list) {
            if (signal.aborted) break
            await this.handleUpdate(update)
          }
        } else if (updates?.error_code === 401) {
          this.deps.logger.error(`Telegram token 无效：${updates.description ?? '401'}`)
          return
        } else if (updates?.error_code === 409) {
          this.deps.logger.warn('Telegram getUpdates 409：bot 可能设置了 webhook 或有另一个轮询实例')
          await sleep(Math.max(backoff, 10000), signal)
        } else if (updates?.error_code === 429) {
          const retryAfter = Number(updates.parameters?.retry_after ?? 5)
          this.deps.logger.warn(`Telegram 限流，等待 ${retryAfter}s`)
          await sleep((Number.isFinite(retryAfter) ? retryAfter : 5) * 1000 + 500, signal)
        } else {
          this.deps.logger.warn(`Telegram getUpdates 异常：${updates?.description ?? 'unknown'}`)
          await sleep(backoff, signal)
          backoff = Math.min(30000, backoff * 2)
        }
      } catch (error) {
        if (signal.aborted) return
        this.deps.logger.warn(`Telegram 轮询失败，将在 ${Math.round(backoff / 1000)}s 后重试：${errorMessage(error)}`)
        await sleep(backoff, signal).catch(() => {})
        backoff = Math.min(30000, backoff * 2)
      }
    }
    if (!meChecked) this.deps.logger.info(`Telegram 轮询已停止（proxy=${this.deps.host.proxy ? 'yes' : 'no'}）`)
  }

  start(): void {
    if (this.loopPromise) return
    this.stopped = false
    this.controller = new AbortController()
    const signal = this.controller.signal
    this.loopPromise = this.pollLoop(signal).catch(error => {
      this.deps.logger.error('Telegram 轮询循环异常终止', error)
    })
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.controller?.abort(abortError('gateway stopped'))
    const loop = this.loopPromise
    this.loopPromise = undefined
    if (loop) await loop.catch(() => {})
  }

  isRunning(): boolean {
    return this.loopPromise !== undefined && !this.stopped
  }
}
