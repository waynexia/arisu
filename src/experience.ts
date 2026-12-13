import { promises as fs, readFileSync, readdirSync, existsSync } from 'node:fs'
import path from 'node:path'
import type {
  ArisuConfig,
  SkillCandidate,
  SkillDefinition,
  SkillProvider,
  SkillProviderControl,
} from './types.js'
import type { Logger } from './logger.js'
import { SerialQueue, atomicWriteFile, ensureDirSync, truncate } from './util.js'

export type MemoryTarget = 'user' | 'memory'

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function memoryFile(stateDir: string, target: MemoryTarget): string {
  return path.join(stateDir, 'experience', target === 'user' ? 'USER.md' : 'MEMORY.md')
}

function initialMemory(target: MemoryTarget): string {
  return target === 'user'
    ? '# 用户画像与偏好\n\n'
    : '# 长期记忆\n\n'
}

export class MemoryStore {
  private readonly queue = new SerialQueue()

  constructor(
    private readonly stateDir: string,
    private readonly config: ArisuConfig,
    private readonly logger: Logger,
  ) {}

  async init(): Promise<void> {
    ensureDirSync(path.join(this.stateDir, 'experience'))
    for (const target of ['user', 'memory'] as const) {
      const file = memoryFile(this.stateDir, target)
      if (!existsSync(file)) await atomicWriteFile(file, initialMemory(target), 0o600)
    }
  }

  maxChars(target: MemoryTarget): number {
    return target === 'user' ? this.config.experience.userMemoryMaxChars : this.config.experience.memoryMaxChars
  }

  readSync(target: MemoryTarget): string {
    try {
      return readFileSync(memoryFile(this.stateDir, target), 'utf8')
    } catch {
      return initialMemory(target)
    }
  }

  async read(target: MemoryTarget): Promise<string> {
    try {
      return await fs.readFile(memoryFile(this.stateDir, target), 'utf8')
    } catch {
      return initialMemory(target)
    }
  }

  async view(target: MemoryTarget): Promise<{ target: MemoryTarget; content: string; chars: number; maxChars: number }> {
    const content = await this.read(target)
    return { target, content, chars: content.length, maxChars: this.maxChars(target) }
  }

  private async write(target: MemoryTarget, content: string): Promise<void> {
    const max = this.maxChars(target)
    if (content.length > max) {
      throw new Error(`记忆 ${target} 超过上限：${content.length}/${max} 字符。请先删除或合并旧内容。`)
    }
    await this.queue.run(() => atomicWriteFile(memoryFile(this.stateDir, target), content, 0o600))
  }

  async add(target: MemoryTarget, text: string): Promise<{ target: MemoryTarget; chars: number; maxChars: number }> {
    const entry = text.trim()
    if (!entry) throw new Error('要添加的记忆文本不能为空')
    return this.queue.run(async () => {
      const current = await this.read(target)
      const sep = current.endsWith('\n') ? '' : '\n'
      const bullet = entry.includes('\n')
        ? entry.split('\n').map((line, index) => (index === 0 ? `- ${line}` : `  ${line}`)).join('\n')
        : `- ${entry}`
      const next = `${current}${sep}${bullet}\n`
      const max = this.maxChars(target)
      if (next.length > max) {
        throw new Error(`记忆 ${target} 已满（${next.length}/${max} 字符）。请删除或合并旧内容后再添加。`)
      }
      await atomicWriteFile(memoryFile(this.stateDir, target), next, 0o600)
      return { target, chars: next.length, maxChars: max }
    })
  }

  async replace(
    target: MemoryTarget,
    oldText: string,
    newText: string,
  ): Promise<{ target: MemoryTarget; chars: number; maxChars: number }> {
    if (!oldText) throw new Error('old_text 不能为空')
    return this.queue.run(async () => {
      const current = await this.read(target)
      const index = current.indexOf(oldText)
      if (index < 0) throw new Error(`在记忆 ${target} 中未找到要替换的文本`)
      const next = `${current.slice(0, index)}${newText}${current.slice(index + oldText.length)}`
      const max = this.maxChars(target)
      if (next.length > max) throw new Error(`替换后记忆 ${target} 超出上限（${next.length}/${max}）`)
      await atomicWriteFile(memoryFile(this.stateDir, target), next, 0o600)
      return { target, chars: next.length, maxChars: max }
    })
  }

  async remove(target: MemoryTarget, oldText: string): Promise<{ target: MemoryTarget; chars: number; maxChars: number }> {
    if (!oldText) throw new Error('要删除的文本不能为空')
    return this.queue.run(async () => {
      const current = await this.read(target)
      const index = current.indexOf(oldText)
      if (index < 0) throw new Error(`在记忆 ${target} 中未找到要删除的文本`)
      let next = `${current.slice(0, index)}${current.slice(index + oldText.length)}`
      next = next.replace(/\n{3,}/g, '\n\n')
      await atomicWriteFile(memoryFile(this.stateDir, target), next, 0o600)
      return { target, chars: next.length, maxChars: this.maxChars(target) }
    })
  }

  loggerWarn(message: string): void {
    this.logger.warn(message)
  }
}

export interface SkillMeta {
  name: string
  description: string
  path: string
  dirPath: string
  chars: number
  body: string
}

function parseFrontmatter(raw: string, fallbackName: string): { name: string; description: string; body: string } {
  let name = fallbackName
  let description = ''
  let body = raw
  if (raw.startsWith('---')) {
    const end = raw.indexOf('\n---', 3)
    if (end >= 0) {
      const header = raw.slice(3, end).trim()
      body = raw.slice(end + 4).replace(/^\r?\n/, '')
      for (const line of header.split(/\r?\n/)) {
        const idx = line.indexOf(':')
        if (idx < 0) continue
        const key = line.slice(0, idx).trim().toLowerCase()
        let value = line.slice(idx + 1).trim()
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1)
        }
        if (key === 'name' && value) name = value
        if (key === 'description' && value) description = value
      }
    }
  }
  if (!description) {
    const firstLine = body.split(/\r?\n/).map(l => l.trim()).find(l => l.length > 0 && !l.startsWith('#'))
    description = truncate(firstLine || fallbackName, 200)
  }
  return { name, description, body: body.trim() }
}

export class SkillStore {
  private readonly queue = new SerialQueue()
  private readonly invalidators = new Set<() => void>()
  readonly skillsDir: string
  readonly archiveDir: string

  constructor(
    private readonly stateDir: string,
    private readonly config: ArisuConfig,
    private readonly logger: Logger,
  ) {
    this.skillsDir = path.join(stateDir, 'experience', 'skills')
    this.archiveDir = path.join(stateDir, 'experience', 'skills-archive')
  }

  async init(): Promise<void> {
    ensureDirSync(this.skillsDir)
    ensureDirSync(this.archiveDir)
  }

  attachInvalidator(fn: () => void): () => void {
    this.invalidators.add(fn)
    return () => this.invalidators.delete(fn)
  }

  private invalidate(): void {
    for (const fn of this.invalidators) {
      try {
        fn()
      } catch {
        // ignore
      }
    }
  }

  private validateName(name: string): string {
    const trimmed = name.trim()
    if (!SKILL_NAME_RE.test(trimmed) || trimmed.length > 64) {
      throw new Error('技能名称必须是最多 64 字符的小写 kebab-case（例如 flight-price-watch）')
    }
    return trimmed
  }

  private async readSkillFile(name: string): Promise<{ raw: string; meta: SkillMeta } | undefined> {
    const dirPath = path.join(this.skillsDir, name)
    const filePath = path.join(dirPath, 'SKILL.md')
    try {
      const raw = await fs.readFile(filePath, 'utf8')
      const parsed = parseFrontmatter(raw, name)
      return {
        raw,
        meta: { name: parsed.name, description: parsed.description, body: parsed.body, path: filePath, dirPath, chars: raw.length },
      }
    } catch {
      return undefined
    }
  }

  private readSkillFileSync(name: string): { raw: string; meta: SkillMeta } | undefined {
    const dirPath = path.join(this.skillsDir, name)
    const filePath = path.join(dirPath, 'SKILL.md')
    try {
      const raw = readFileSync(filePath, 'utf8')
      const parsed = parseFrontmatter(raw, name)
      return {
        raw,
        meta: { name: parsed.name, description: parsed.description, body: parsed.body, path: filePath, dirPath, chars: raw.length },
      }
    } catch {
      return undefined
    }
  }

  async list(): Promise<SkillMeta[]> {
    let entries: string[] = []
    try {
      entries = await fs.readdir(this.skillsDir)
    } catch {
      return []
    }
    const out: SkillMeta[] = []
    for (const entry of entries.sort()) {
      if (!SKILL_NAME_RE.test(entry)) continue
      const loaded = await this.readSkillFile(entry)
      if (!loaded) continue
      const skill = loaded.meta
      if (!SKILL_NAME_RE.test(skill.name) || !skill.description) continue
      out.push(skill)
    }
    return out
  }

  listSync(): SkillMeta[] {
    if (!existsSync(this.skillsDir)) return []
    let entries: string[] = []
    try {
      entries = readdirSync(this.skillsDir)
    } catch {
      return []
    }
    const out: SkillMeta[] = []
    for (const entry of entries.sort()) {
      if (!SKILL_NAME_RE.test(entry)) continue
      const loaded = this.readSkillFileSync(entry)
      if (!loaded) continue
      const skill = loaded.meta
      if (!SKILL_NAME_RE.test(skill.name) || !skill.description) continue
      out.push(skill)
    }
    return out
  }

  async view(name: string): Promise<{ name: string; description: string; content: string; chars: number; maxChars: number; path: string }> {
    const valid = this.validateName(name)
    const loaded = await this.readSkillFile(valid)
    if (!loaded) throw new Error(`技能 ${valid} 不存在`)
    return {
      name: loaded.meta.name,
      description: loaded.meta.description,
      content: loaded.meta.body,
      chars: loaded.meta.chars,
      maxChars: this.config.experience.skillMaxChars,
      path: loaded.meta.path,
    }
  }

  private renderSkill(name: string, description: string, content: string): string {
    const trimmedDesc = description.trim().replace(/\r?\n/g, ' ')
    if (!trimmedDesc) throw new Error('技能 description 不能为空')
    if (trimmedDesc.length > 300) throw new Error('技能 description 不能超过 300 字符')
    const body = content.trim()
    if (!body) throw new Error('技能内容不能为空')
    const full = `---\nname: ${name}\ndescription: ${trimmedDesc}\n---\n\n${body}\n`
    if (full.length > this.config.experience.skillMaxChars) {
      throw new Error(`技能内容超过上限：${full.length}/${this.config.experience.skillMaxChars} 字符`)
    }
    return full
  }

  async create(name: string, description: string, content: string): Promise<{ name: string; path: string; chars: number }> {
    const valid = this.validateName(name)
    return this.queue.run(async () => {
      const dir = path.join(this.skillsDir, valid)
      if (existsSync(dir)) throw new Error(`技能 ${valid} 已存在，请用 update 或 patch 修改`)
      const raw = this.renderSkill(valid, description, content)
      ensureDirSync(dir)
      const filePath = path.join(dir, 'SKILL.md')
      await fs.writeFile(filePath, raw, { encoding: 'utf8', mode: 0o600 })
      this.invalidate()
      this.logger.appendJsonl('experience.jsonl', { type: 'skill_create', name: valid, chars: raw.length })
      return { name: valid, path: filePath, chars: raw.length }
    })
  }

  async update(name: string, content: string, description?: string): Promise<{ name: string; chars: number }> {
    const valid = this.validateName(name)
    return this.queue.run(async () => {
      const loaded = await this.readSkillFile(valid)
      if (!loaded) throw new Error(`技能 ${valid} 不存在`)
      const desc = description ?? loaded.meta.description
      const raw = this.renderSkill(valid, desc, content)
      await fs.writeFile(loaded.meta.path, raw, { encoding: 'utf8', mode: 0o600 })
      this.invalidate()
      this.logger.appendJsonl('experience.jsonl', { type: 'skill_update', name: valid, chars: raw.length })
      return { name: valid, chars: raw.length }
    })
  }

  async patch(name: string, oldText: string, newText: string): Promise<{ name: string; chars: number }> {
    const valid = this.validateName(name)
    if (!oldText) throw new Error('old_text 不能为空')
    return this.queue.run(async () => {
      const loaded = await this.readSkillFile(valid)
      if (!loaded) throw new Error(`技能 ${valid} 不存在`)
      const index = loaded.meta.body.indexOf(oldText)
      if (index < 0) throw new Error(`在技能 ${valid} 中未找到要替换的文本`)
      const nextBody = `${loaded.meta.body.slice(0, index)}${newText}${loaded.meta.body.slice(index + oldText.length)}`
      const raw = this.renderSkill(valid, loaded.meta.description, nextBody)
      await fs.writeFile(loaded.meta.path, raw, { encoding: 'utf8', mode: 0o600 })
      this.invalidate()
      this.logger.appendJsonl('experience.jsonl', { type: 'skill_patch', name: valid, chars: raw.length })
      return { name: valid, chars: raw.length }
    })
  }

  async delete(name: string): Promise<{ name: string; archivedTo: string }> {
    const valid = this.validateName(name)
    return this.queue.run(async () => {
      const loaded = await this.readSkillFile(valid)
      if (!loaded) throw new Error(`技能 ${valid} 不存在`)
      ensureDirSync(this.archiveDir)
      const target = path.join(this.archiveDir, `${valid}-${Date.now()}`)
      await fs.rename(loaded.meta.dirPath, target)
      this.invalidate()
      this.logger.appendJsonl('experience.jsonl', { type: 'skill_delete', name: valid, archivedTo: target })
      return { name: valid, archivedTo: target }
    })
  }

  createProviderRegistration(): (control: SkillProviderControl) => SkillProvider {
    return (control) => {
      const detach = this.attachInvalidator(() => control.invalidate())
      control.signal.addEventListener('abort', () => detach(), { once: true })
      const provider: SkillProvider = {
        name: 'arisu-experience',
        list: async () => {
          const skills = await this.list()
          return skills.map((skill): SkillCandidate => ({
            name: skill.name,
            description: skill.description,
            invocation: { modelInvocable: true, userInvocable: false },
            source: 'custom',
            provider: 'arisu-experience',
            rank: 500,
            path: skill.path,
            locator: { path: skill.path, dirPath: skill.dirPath },
            resourceBase: { kind: 'directory', path: skill.dirPath },
          }))
        },
        get: async (candidate): Promise<SkillDefinition | undefined> => {
          const pathInfo = candidate.path ?? (candidate.locator as { path?: string } | undefined)?.path
          if (!pathInfo) return undefined
          const name = path.basename(path.dirname(pathInfo))
          const loaded = await this.readSkillFile(name)
          if (!loaded) return undefined
          return {
            ...candidate,
            name: loaded.meta.name,
            description: loaded.meta.description,
            content: loaded.meta.body,
            provider: 'arisu-experience',
          }
        },
      }
      return provider
    }
  }
}
