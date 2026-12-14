import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ArisuConfig } from './types.js'
import { clampInt, clampNumber, deepMerge, expandHome, isPlainObject, parseJsonSafe, toStringArray } from './util.js'

export interface ConfigLoadResult {
  config: ArisuConfig
  warnings: string[]
}

function defaultConfig(): ArisuConfig {
  const home = os.homedir()
  const cwd = process.cwd()
  return {
    configFile: path.join(home, '.arisu', 'config.json'),
    cwd,
    stateDir: path.join(cwd, '.arisu'),
    timeZone: 'Asia/Shanghai',
    taskReportMaxChars: 3000,
    telegram: {
      enabled: true,
      tokenFile: path.join(home, '.arisu', 'secrets', 'telegram-bot-token'),
      proxy: process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY || '',
      apiBase: 'https://api.telegram.org',
      allowedUsers: [],
      allowedChats: [],
      ownerBinding: 'first-user',
      pollTimeoutSeconds: 25,
    },
    experience: {
      userMemoryMaxChars: 2000,
      memoryMaxChars: 4000,
      skillMaxChars: 20000,
      reflect: true,
      reflectAfterToolCalls: 6,
      reflectionCooldownMinutes: 10,
      maxReflectionsPerDay: 20,
      archiveReflectionSessions: true,
      curatorEnabled: true,
      curatorWeekdays: [1],
      curatorTime: '04:00',
    },
    routing: {
      autoRoute: true,
      autoRouteThreshold: 0.55,
      autoRouteMargin: 0.15,
      mainTriage: true,
      mainTriageMinConfidence: 0.6,
      mainTriageTimeoutSeconds: 15,
      mainTriageMaxAnchors: 12,
    },
    lifecycle: {
      idleHours: 6,
      maxContinueDays: 5,
      sweepIntervalMinutes: 2,
      mainIdleMaintenance: true,
      mainIdleReflection: true,
      assemblerEnabled: true,
      rewindAfterRoute: true,
    },
  }
}

function normalizeConfig(raw: unknown, base: ArisuConfig): ArisuConfig {
  const merged = deepMerge(base, isPlainObject(raw) ? raw : {})
  const exp = merged.experience
  const tg = merged.telegram
  const routing = merged.routing
  const lifecycle = merged.lifecycle
  const config: ArisuConfig = {
    configFile: expandHome(String(merged.configFile ?? base.configFile)),
    cwd: path.resolve(expandHome(String(merged.cwd ?? base.cwd))),
    stateDir: path.resolve(expandHome(String(merged.stateDir ?? path.join(String(merged.cwd ?? base.cwd), '.arisu')))),
    timeZone: String(merged.timeZone || 'Asia/Shanghai'),
    taskReportMaxChars: clampInt(merged.taskReportMaxChars, 3000, 200, 20000),
    telegram: {
      enabled: tg?.enabled !== false,
      token: typeof tg?.token === 'string' && tg.token.trim() ? tg.token.trim() : undefined,
      tokenFile: tg?.tokenFile ? path.resolve(expandHome(String(tg.tokenFile))) : base.telegram.tokenFile,
      proxy: tg?.proxy ? String(tg.proxy).trim() : '',
      apiBase: String(tg?.apiBase || 'https://api.telegram.org').replace(/\/+$/, ''),
      allowedUsers: toStringArray(tg?.allowedUsers),
      allowedChats: toStringArray(tg?.allowedChats),
      ownerChatId: typeof tg?.ownerChatId === 'string' && tg.ownerChatId.trim() ? tg.ownerChatId.trim() : undefined,
      ownerBinding: tg?.ownerBinding === 'closed' ? 'closed' : 'first-user',
      pollTimeoutSeconds: clampInt(tg?.pollTimeoutSeconds, 25, 1, 50),
    },
    experience: {
      userMemoryMaxChars: clampInt(exp?.userMemoryMaxChars, 2000, 200, 20000),
      memoryMaxChars: clampInt(exp?.memoryMaxChars, 4000, 200, 40000),
      skillMaxChars: clampInt(exp?.skillMaxChars, 20000, 500, 100000),
      reflect: exp?.reflect !== false,
      reflectAfterToolCalls: clampInt(exp?.reflectAfterToolCalls, 6, 2, 100),
      reflectionCooldownMinutes: clampInt(exp?.reflectionCooldownMinutes, 10, 0, 1440),
      maxReflectionsPerDay: clampInt(exp?.maxReflectionsPerDay, 20, 0, 200),
      archiveReflectionSessions: exp?.archiveReflectionSessions !== false,
      curatorEnabled: exp?.curatorEnabled !== false,
      curatorWeekdays: Array.isArray(exp?.curatorWeekdays)
        ? exp.curatorWeekdays.map((d: unknown) => Number(d)).filter((d: number) => Number.isInteger(d) && d >= 1 && d <= 7)
        : [1],
      curatorTime: typeof exp?.curatorTime === 'string' && /^\d{1,2}:\d{2}(?::\d{2})?$/.test(exp.curatorTime) ? exp.curatorTime : '04:00',
    },
    routing: {
      autoRoute: routing?.autoRoute !== false,
      autoRouteThreshold: clampNumber(routing?.autoRouteThreshold, 0.55, 0, 1),
      autoRouteMargin: clampNumber(routing?.autoRouteMargin, 0.15, 0, 1),
      mainTriage: routing?.mainTriage !== false,
      mainTriageMinConfidence: clampNumber(routing?.mainTriageMinConfidence, 0.6, 0, 1),
      mainTriageTimeoutSeconds: clampNumber(routing?.mainTriageTimeoutSeconds, 15, 1, 120),
      mainTriageMaxAnchors: clampInt(routing?.mainTriageMaxAnchors, 12, 1, 30),
    },
    lifecycle: {
      idleHours: clampNumber(lifecycle?.idleHours, 6, 0.1, 168),
      maxContinueDays: clampNumber(lifecycle?.maxContinueDays, 5, 0.5, 365),
      sweepIntervalMinutes: clampInt(lifecycle?.sweepIntervalMinutes, 2, 1, 1440),
      mainIdleMaintenance: lifecycle?.mainIdleMaintenance !== false,
      mainIdleReflection: lifecycle?.mainIdleReflection !== false,
      assemblerEnabled: lifecycle?.assemblerEnabled !== false,
      rewindAfterRoute: lifecycle?.rewindAfterRoute !== false,
    },
  }
  if (config.experience.curatorWeekdays.length === 0) config.experience.curatorWeekdays = [1]
  return config
}

export async function loadConfig(pluginConfig: unknown): Promise<ConfigLoadResult> {
  const warnings: string[] = []
  const base = defaultConfig()
  const pluginObj = isPlainObject(pluginConfig) ? pluginConfig : {}
  const requestedFile = pluginObj.configFile ?? process.env.ARISU_CONFIG_FILE ?? base.configFile
  const configFile = path.resolve(expandHome(String(requestedFile)))
  let fileConfig: unknown = {}
  try {
    const text = await fs.readFile(configFile, 'utf8')
    const parsed = parseJsonSafe<unknown>(text)
    if (parsed === undefined || !isPlainObject(parsed)) {
      warnings.push(`配置文件 ${configFile} 不是合法 JSON 对象，已忽略`)
    } else {
      fileConfig = parsed
    }
  } catch (error: any) {
    if (error?.code !== 'ENOENT') warnings.push(`读取配置文件 ${configFile} 失败：${error?.message ?? String(error)}`)
    else warnings.push(`配置文件 ${configFile} 不存在，使用插件内默认配置`)
  }
  const merged = deepMerge(fileConfig, { ...pluginObj, configFile })
  if (isPlainObject(fileConfig) && 'mainSessionId' in fileConfig) {
    warnings.push('配置项 mainSessionId 已废弃并被忽略：Arisu 现在使用 DSH 原生 session id，并把映射保存在 state.json 中')
  }
  if ('mainSessionId' in pluginObj) {
    warnings.push('插件配置 mainSessionId 已废弃并被忽略：Arisu 现在使用 DSH 原生 session id，并把映射保存在 state.json 中')
  }
  const config = normalizeConfig(merged, base)
  return { config, warnings }
}

export async function resolveTelegramToken(config: ArisuConfig): Promise<string | undefined> {
  if (config.telegram.token) return config.telegram.token
  const envToken = process.env.ARISU_TELEGRAM_BOT_TOKEN?.trim()
  if (envToken) return envToken
  try {
    const text = await fs.readFile(config.telegram.tokenFile, 'utf8')
    const token = text.trim()
    return token || undefined
  } catch {
    return undefined
  }
}

export { defaultConfig }
