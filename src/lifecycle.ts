import type { ArisuConfig } from './types.js'
import type { Logger } from './logger.js'
import type { StateStore } from './state.js'
import type { SessionManager } from './sessions.js'
import type { TaskManager } from './tasks.js'
import type { ReflectionManager } from './reflection.js'
import { buildMainMaintenancePrompt } from './prompts.js'
import { errorMessage, randomId } from './util.js'

export interface LifecycleManagerHost {
  config: ArisuConfig
  state: StateStore
  logger: Logger
  sessions: SessionManager
  tasks: TaskManager
  reflection: ReflectionManager
  lifetime: AbortSignal
}

export class LifecycleManager {
  private timer?: NodeJS.Timeout
  private stopped = false
  private running = false

  constructor(private readonly host: LifecycleManagerHost) {}

  start(): void {
    if (this.timer || this.stopped) return
    const intervalMs = Math.max(1, this.host.config.lifecycle.sweepIntervalMinutes) * 60_000
    this.timer = setInterval(() => {
      if (this.stopped || this.host.lifetime.aborted) return
      void this.sweepOnce().catch(error => {
        this.host.logger.warn(`空闲扫描失败：${errorMessage(error)}`)
      })
    }, intervalMs)
    if (typeof this.timer.unref === 'function') this.timer.unref()
    this.host.logger.info(`空闲/过期会话扫描已启动（每 ${this.host.config.lifecycle.sweepIntervalMinutes} 分钟）`)
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  async sweepOnce(now = Date.now()): Promise<{ expired: string[]; idleTopics: string[]; mainIdleHandled: boolean }> {
    if (this.running) return { expired: [], idleTopics: [], mainIdleHandled: false }
    this.running = true
    const expiredIds: string[] = []
    const idleTopicIds: string[] = []
    let mainIdleHandled = false
    try {
      const expired = await this.host.tasks.archiveExpired(now)
      expiredIds.push(...expired.map(task => task.id))
      const idleMs = this.host.config.lifecycle.idleHours * 3600_000
      for (const task of Object.values(this.host.state.data.tasks)) {
        if (task.kind !== 'topic' && task.kind !== 'one-off') continue
        if (task.kind === 'one-off' && !task.lastUserMessageAt) continue
        if (!['active', 'running', 'idle', 'waiting', 'blocked'].includes(task.status)) continue
        const base = task.lastUserMessageAt ?? task.createdAt
        if (now - base < idleMs) continue
        if ((task.idleHandledAt ?? 0) >= base) continue
        this.host.state.mutate(data => {
          const stored = data.tasks[task.id]
          if (!stored) return
          stored.idleHandledAt = now
          if (stored.kind === 'topic' && (stored.status === 'active' || stored.status === 'running' || stored.status === 'waiting')) {
            stored.status = 'idle'
          }
          stored.updatedAt = now
        })
        await this.host.state.save().catch(() => {})
        idleTopicIds.push(task.id)
        let transcript = ''
        if (task.sessionId) {
          transcript = await this.host.sessions.readSessionTranscript(task.sessionId, 4000).catch(() => '')
        }
        const context = [
          `会话类型：${task.kind}`,
          `标题：${task.title}`,
          task.description ? `说明：${task.description}` : '',
          task.keywords && task.keywords.length > 0 ? `关键词：${task.keywords.join('、')}` : '',
          task.summary ? `已有摘要：${task.summary}` : '',
          task.lastReport ? `最近报告：${task.lastReport.status} ${task.lastReport.summary}` : '',
          transcript ? `近期对话：\n${transcript}` : '',
        ].filter(Boolean).join('\n')
        const queued = this.host.reflection.enqueueIdleReflection({
          scope: 'topic',
          sourceSessionId: task.sessionId ?? task.id,
          title: task.title,
          context,
          taskId: task.id,
        })
        this.host.logger.appendJsonl('lifecycle.jsonl', {
          type: 'topic_idle',
          taskId: task.id,
          sessionId: task.sessionId,
          title: task.title,
          reflectionQueued: queued,
        })
        this.host.logger.info(`话题 ${task.id}（${task.title}）超过 ${this.host.config.lifecycle.idleHours} 小时无用户新消息，已触发空闲总结复盘`)
      }

      const lifecycle = this.host.state.data.lifecycle
      const mainId = this.host.sessions.mainSessionId
      const mainActivityAt = lifecycle.mainActivityAt
      if (
        mainId &&
        typeof mainActivityAt === 'number' &&
        now - mainActivityAt >= idleMs &&
        (lifecycle.mainIdleHandledAt ?? 0) < mainActivityAt
      ) {
        this.host.state.mutate(data => {
          data.lifecycle.mainIdleHandledAt = now
        })
        await this.host.state.save().catch(() => {})
        mainIdleHandled = true
        const transcript = await this.host.sessions.readSessionTranscript(mainId, 4000).catch(() => '')
        if (this.host.config.lifecycle.mainIdleReflection) {
          this.host.reflection.enqueueIdleReflection({
            scope: 'main',
            sourceSessionId: mainId,
            title: 'Arisu 主会话',
            context: `主会话近期对话：\n${transcript || '（无）'}`,
          })
        }
        if (this.host.config.lifecycle.mainIdleMaintenance) {
          try {
            const targetMain = await this.host.sessions.mainIdOrCreate(3)
            await this.host.sessions.sendPrompt(
              targetMain,
              `arisu:maintenance:${now}:${randomId()}`,
              buildMainMaintenancePrompt({ idleHours: this.host.config.lifecycle.idleHours }),
              'queue',
            )
          } catch (error) {
            this.host.logger.warn(`主会话空闲维护提示发送失败：${errorMessage(error)}`)
          }
        }
        this.host.logger.appendJsonl('lifecycle.jsonl', {
          type: 'main_idle',
          sessionId: mainId,
          mainActivityAt,
          reflection: this.host.config.lifecycle.mainIdleReflection,
          maintenance: this.host.config.lifecycle.mainIdleMaintenance,
        })
        this.host.logger.info(`主会话超过 ${this.host.config.lifecycle.idleHours} 小时无用户新消息，已触发空闲总结与维护`)
      }
      this.host.state.mutate(data => {
        data.lifecycle.lastSweepAt = now
      })
      await this.host.state.save().catch(() => {})
      return { expired: expiredIds, idleTopics: idleTopicIds, mainIdleHandled }
    } finally {
      this.running = false
    }
  }
}
