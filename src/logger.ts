import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { PluginLogger } from './types.js'
import { SerialQueue, ensureDirSync, errorMessage, nowIso } from './util.js'

export class Logger {
  private readonly queue = new SerialQueue()
  private readonly logFile: string
  private readonly baseDir: string

  constructor(private readonly stateDir: string, private readonly pluginLogger?: PluginLogger) {
    this.baseDir = path.join(stateDir, 'logs')
    this.logFile = path.join(this.baseDir, 'arisu.log')
    ensureDirSync(this.baseDir)
  }

  private write(level: string, message: string): void {
    const line = `[${nowIso()}] [${level}] ${message}\n`
    void this.queue.run(async () => {
      try {
        await fs.mkdir(this.baseDir, { recursive: true })
        await fs.appendFile(this.logFile, line, { encoding: 'utf8' })
        const stat = await fs.stat(this.logFile)
        if (stat.size > 5 * 1024 * 1024) {
          await fs.rename(this.logFile, `${this.logFile}.1`).catch(() => {})
        }
      } catch {
        // Logging must never break plugin operation.
      }
    })
    const fn = level === 'error' ? this.pluginLogger?.error : level === 'warn' ? this.pluginLogger?.warn : this.pluginLogger?.info
    if (typeof fn === 'function') {
      try {
        fn.call(this.pluginLogger, `arisu: ${message}`)
      } catch {
        // ignore logger adapter failures
      }
    }
  }

  info(message: string): void {
    this.write('info', message)
  }

  warn(message: string): void {
    this.write('warn', message)
  }

  error(message: string, error?: unknown): void {
    this.write('error', error === undefined ? message : `${message}: ${errorMessage(error)}`)
  }

  appendJsonl(fileName: string, record: Record<string, unknown>): void {
    const filePath = path.join(this.baseDir, fileName)
    const line = `${JSON.stringify({ time: nowIso(), ...record })}\n`
    void this.queue.run(async () => {
      try {
        await fs.mkdir(this.baseDir, { recursive: true })
        await fs.appendFile(filePath, line, { encoding: 'utf8' })
      } catch {
        // ignore
      }
    })
  }

  async flush(): Promise<void> {
    await this.queue.run(async () => {})
  }
}
