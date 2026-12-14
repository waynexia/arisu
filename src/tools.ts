import type { ArisuConfig, ToolDefinitionLike } from './types.js'
import type { RoleDescriptor } from './sessions.js'
import type { TaskManager } from './tasks.js'
import type { MemoryStore, MemoryTarget, SkillStore } from './experience.js'
import type { Logger } from './logger.js'
import { errorMessage, truncate } from './util.js'

export interface TopicToolHooks {
  createTopic(args: Record<string, any>, exec: any): Promise<unknown>
  sendToTopic(args: Record<string, any>, exec: any): Promise<unknown>
  updateTopic(args: Record<string, any>, exec: any): Promise<unknown>
  listTopics(args: Record<string, any>, exec: any): Promise<unknown>
  offloadTopic(args: Record<string, any>, exec: any): Promise<unknown>
  offloadTopics(args: Record<string, any>, exec: any): Promise<unknown>
  rewindMain(args: Record<string, any>, exec: any): Promise<unknown>
}

export interface ToolsDeps {
  config: ArisuConfig
  logger: Logger
  tasks: TaskManager
  memory: MemoryStore
  skills: SkillStore
  notifyUser(text: string, meta?: { sessionId?: string; taskId?: string; role?: 'main' | 'task' }): Promise<{ chatId: string; chunks: number }>
  scheduleList(active?: boolean): Promise<Record<string, unknown>[]>
  scheduleCancel(scheduleId: string): Promise<Record<string, unknown>>
  remind(args: Record<string, unknown>): Promise<Record<string, unknown>>
  topics?: TopicToolHooks
}

function makeTool(
  name: string,
  description: string,
  parameters: Record<string, unknown>,
  execute: (args: Record<string, any>, exec: any) => Promise<unknown>,
): ToolDefinitionLike {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args: unknown, value: any) => [
        { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value ?? {}) },
      ],
    },
    host: 'independent',
    execute: async (args: any, exec: any) => {
      try {
        return await execute(args && typeof args === 'object' ? args : {}, exec)
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    },
  }
}

const OBJ = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const TIMING_PROPERTIES: Record<string, unknown> = {
  kind: {
    type: 'string',
    enum: ['after', 'at', 'every', 'daily', 'weekly', 'cron', 'rrule'],
    description: '调度类型：after=延时一次，at=指定时刻一次，every=固定间隔，daily=每天，weekly=每周，cron=五段 Cron，rrule=RFC5545 子集。',
  },
  after_seconds: { type: 'number', description: 'kind=after 时必填：多少秒后执行一次。' },
  at: { type: 'string', description: 'kind=at 时必填：ISO 8601 时间字符串，带时区偏移或 Z，例如 2026-12-14T09:00:00+08:00。' },
  every_seconds: { type: 'number', description: 'kind=every 时必填：间隔秒数，至少 60。' },
  time: { type: 'string', description: 'kind=daily/weekly 时必填：当地时间 HH:MM。' },
  time_zone: { type: 'string', description: 'IANA 时区，默认使用配置时区（Asia/Shanghai）。' },
  weekdays: {
    type: 'array',
    items: { type: 'integer' },
    description: 'kind=weekly 时必填：ISO 星期数组，1=周一 … 7=周日。',
  },
  cron_expression: { type: 'string', description: 'kind=cron 时必填：五段 Cron 表达式，如 "0 9 * * 1-5"。' },
  rrule: {
    type: 'string',
    description: 'kind=rrule 时必填：包含 DTSTART 与 RRULE 两行，如 "DTSTART;TZID=Asia/Shanghai:20261214T090000\\nRRULE:FREQ=DAILY;COUNT=1"。',
  },
}

const KEYWORDS_PROPERTY = {
  type: 'array',
  items: { type: 'string' },
  description: '用于路由匹配的独特关键词/别名/短语（中文建议包含 2–8 字的可区分短语），不要只写过于宽泛的单个地名或常用词。',
}

function requireTopicHooks(deps: ToolsDeps): TopicToolHooks {
  if (!deps.topics) throw new Error('话题路由服务未初始化')
  return deps.topics
}

function memoryTools(deps: ToolsDeps): ToolDefinitionLike[] {
  const log = (record: Record<string, unknown>) => deps.logger.appendJsonl('experience.jsonl', record)
  return [
    makeTool(
      'arisu_memory',
      '查看或维护 Arisu 的长期记忆文件。用户偏好、纠正写入 target="user"；工作环境、项目事实、有效经验写入 target="memory"。记忆会自动注入每次系统提示；内容有字符上限，满了要先删减或合并。',
      OBJ(
        {
          action: { type: 'string', enum: ['view', 'add', 'replace', 'remove'], description: 'view=查看；add=追加；replace=精确替换；remove=精确删除。' },
          target: { type: 'string', enum: ['user', 'memory'], description: 'user=用户画像与偏好；memory=通用长期记忆。' },
          text: { type: 'string', description: 'add 时要添加的文本（一条事实或偏好）。' },
          old_text: { type: 'string', description: 'replace/remove 时要匹配的原文片段。' },
          new_text: { type: 'string', description: 'replace 时的新文本。' },
        },
        ['action', 'target'],
      ),
      async (args) => {
        const action = String(args.action)
        const target = String(args.target) as MemoryTarget
        if (target !== 'user' && target !== 'memory') throw new Error('target 必须是 user 或 memory')
        if (action === 'view') {
          return { ok: true, ...(await deps.memory.view(target)) }
        }
        if (action === 'add') {
          const result = await deps.memory.add(target, String(args.text ?? ''))
          log({ type: 'memory_add', target, chars: result.chars, text: truncate(String(args.text ?? ''), 300) })
          return { ok: true, ...result }
        }
        if (action === 'replace') {
          const result = await deps.memory.replace(target, String(args.old_text ?? ''), String(args.new_text ?? ''))
          log({ type: 'memory_replace', target, chars: result.chars, oldText: truncate(String(args.old_text ?? ''), 200) })
          return { ok: true, ...result }
        }
        if (action === 'remove') {
          const result = await deps.memory.remove(target, String(args.old_text ?? ''))
          log({ type: 'memory_remove', target, chars: result.chars, oldText: truncate(String(args.old_text ?? ''), 200) })
          return { ok: true, ...result }
        }
        throw new Error('action 必须是 view / add / replace / remove')
      },
    ),
    makeTool(
      'arisu_skill_manage',
      '维护 Arisu 的经验技能库（Markdown 技能，可通过 skill 工具加载）。复杂或重复任务完成后，可把可复用步骤、坑点和验证方法沉淀成技能；修改已有技能优先用 patch。delete 会把技能移入归档目录而非硬删除。',
      OBJ(
        {
          action: { type: 'string', enum: ['list', 'view', 'create', 'update', 'patch', 'delete'], description: '操作类型。' },
          name: { type: 'string', description: '技能名（小写 kebab-case），list 以外必填。' },
          description: { type: 'string', description: 'create/update 时的技能描述（不超过 300 字符）。' },
          content: { type: 'string', description: 'create/update 时的技能正文（Markdown）。' },
          old_text: { type: 'string', description: 'patch 时要替换的原文片段。' },
          new_text: { type: 'string', description: 'patch 时的新片段。' },
        },
        ['action'],
      ),
      async (args) => {
        const action = String(args.action)
        if (action === 'list') {
          const skills = await deps.skills.list()
          return {
            ok: true,
            skills: skills.map(s => ({ name: s.name, description: s.description, chars: s.chars, path: s.path })),
            max_chars: deps.config.experience.skillMaxChars,
          }
        }
        const name = String(args.name ?? '')
        if (action === 'view') return { ok: true, ...(await deps.skills.view(name)) }
        if (action === 'create') {
          return { ok: true, ...(await deps.skills.create(name, String(args.description ?? ''), String(args.content ?? ''))) }
        }
        if (action === 'update') {
          return {
            ok: true,
            ...(await deps.skills.update(
              name,
              String(args.content ?? ''),
              typeof args.description === 'string' ? args.description : undefined,
            )),
          }
        }
        if (action === 'patch') {
          return { ok: true, ...(await deps.skills.patch(name, String(args.old_text ?? ''), String(args.new_text ?? ''))) }
        }
        if (action === 'delete') return { ok: true, ...(await deps.skills.delete(name)) }
        throw new Error('action 必须是 list / view / create / update / patch / delete')
      },
    ),
  ]
}

function topicTools(deps: ToolsDeps): ToolDefinitionLike[] {
  const requireTopics = () => requireTopicHooks(deps)
  return [
    makeTool(
      'arisu_topic_create',
      '创建一个独立的持久话题会话（kind=topic），用于承接一个具体话题/任务的后续持续对话或执行。返回 topic_id 与 DSH session_id。若提供 initial_message，会立即让该话题会话处理；在 Telegram 用户回合中调用且 deliver_reply=true 时，话题会话的最终回复会发回用户，并抑制主会话重复回复。',
      OBJ(
        {
          title: { type: 'string', description: '简洁明确的话题标题。' },
          description: { type: 'string', description: '话题范围、目标、约束与背景，用于该会话指令和后续路由。' },
          keywords: KEYWORDS_PROPERTY,
          summary: { type: 'string', description: '可选：当前已有摘要。' },
          initial_message: { type: 'string', description: '可选：立即发给话题会话的首条消息/任务说明。' },
          deliver_reply: { type: 'boolean', description: 'initial_message 触发的回复是否发回当前 Telegram 用户；默认 true。' },
          rewind: { type: 'boolean', description: '在 Telegram 用户回合中由话题会话回复用户时，是否 fork 回退主会话当前回合；省略使用配置默认值（true）。' },
          drop_turns: { type: 'number', description: 'rewind=true 时回退的用户回合数，默认 1（当前回合）。' },
        },
        ['title'],
      ),
      async (args, exec) => requireTopics().createTopic(args, exec),
    ),
    makeTool(
      'arisu_topic_send',
      '把用户消息或补充指令转交给已有话题/任务会话（不要在主会话展开该话题）。message 省略时默认使用当前回合的用户消息。Telegram 用户回合中会默认让该会话的回复发回用户、抑制主会话回复，并按配置把主会话 fork 回退到当前回合之前，使路由看起来从一开始就发生。',
      OBJ(
        {
          topic_id: { type: 'string', description: '目标话题/任务的 task_id（也接受唯一 session_id 或精确标题）。' },
          message: { type: 'string', description: '可选：要发送的消息；省略则使用当前用户消息。' },
          deliver_reply: { type: 'boolean', description: '是否把目标会话回复发回 Telegram 用户并抑制主会话回复；默认 true。' },
          rewind: { type: 'boolean', description: '是否在主会话中 fork 回退当前回合；省略使用配置默认值（true）。' },
          drop_turns: { type: 'number', description: 'rewind=true 时回退的用户回合数，默认 1（当前回合）。' },
        },
        ['topic_id'],
      ),
      async (args, exec) => requireTopics().sendToTopic(args, exec),
    ),
    makeTool(
      'arisu_topic_update',
      '更新话题/任务会话的路由元数据。话题会话调用时可省略 topic_id 更新自身。keywords 用于后续自动路由匹配；summary 用于概括当前进展与结论。',
      OBJ(
        {
          topic_id: { type: 'string', description: '目标 task_id；话题会话自身调用时可省略。' },
          title: { type: 'string', description: '新标题。' },
          description: { type: 'string', description: '新的话题说明。' },
          keywords: KEYWORDS_PROPERTY,
          summary: { type: 'string', description: '新的进展/结论摘要。' },
          status: { type: 'string', description: '主会话可设置状态：active/idle/waiting/blocked/completed/archived 等。' },
        },
      ),
      async (args, exec) => requireTopics().updateTopic(args, exec),
    ),
    makeTool(
      'arisu_topic_list',
      '列出 Arisu 托管的话题与任务会话及其状态、session id、关键词和摘要。',
      OBJ(
        {
          include_archived: { type: 'boolean', description: '是否包含已归档/过期会话。' },
          kind: { type: 'string', enum: ['topic', 'one-off', 'scheduled'], description: '可选：按类型过滤。' },
          limit: { type: 'number', description: '最多返回条数，默认 50。' },
        },
      ),
      async (args, exec) => requireTopics().listTopics(args, exec),
    ),
    makeTool(
      'arisu_offload_topic',
      '把主会话尾部的若干回合移交为新的独立话题会话，并用 DSH fork 将主会话回退到这些内容之前、切换主会话映射，达成“一开始就正确路由”的效果。用于：1) 主会话中先处理了不确定话题，清晰后移出；2) 6 小时空闲后的随口一提整理。新主会话会自动看到话题目录和交接摘要。需要提前创建话题会话时也可配合 arisu_main_rewind。',
      OBJ(
        {
          title: { type: 'string', description: '新话题标题。' },
          description: { type: 'string', description: '话题范围与目标。' },
          keywords: KEYWORDS_PROPERTY,
          summary: { type: 'string', description: '可选：已有摘要。' },
          continuation: { type: 'string', description: '可选：交给新话题会话继续处理的事项。' },
          drop_turns: { type: 'number', description: '从主会话尾部移出的用户回合数（包含当前正在进行的回合），默认 1。' },
          assemble: { type: 'boolean', description: '是否专门开内部会话拼装新主会话交接摘要；默认 true。' },
          deliver_reply: { type: 'boolean', description: '是否让新话题会话回复当前 Telegram 用户并抑制旧主会话回复；默认 false（保留旧主会话当前回合回复）。' },
        },
        ['title'],
      ),
      async (args, exec) => requireTopics().offloadTopic(args, exec),
    ),
    makeTool(
      'arisu_offload_topics',
      '批量整理主会话：把主会话中指定的若干段回合（turns，1-based 回合号，如 [1,2] 或 "3-8"）分别归档到各自的话题/任务会话，并一次性用 DSH fork 把主会话回退到最早被移出回合之前、切换主会话映射。每个 move 二选一：topic_id 并入已有话题/任务会话（把主会话里的原话历史写进那个会话）；或给 title/description/keywords 新建话题（适合一次性的提醒等没有专门会话的事项）。工具会更新带 topic_id/session_id 的交接摘要，并让内部 assembler 根据被移出的对话和话题目录拼装新主会话摘要。注意：回退后新主会话不再包含从最早移出回合起的任何回合（包括未放进 moves 的回合与本维护回合），所以要把所有需要保留的话题回合都放进 moves。主要用于空闲维护/主会话整理，把混在主会话里的多个不相关话题一次清干净。',
      OBJ(
        {
          moves: {
            type: 'array',
            description: '要归档的话题段列表，每项一段：turns 是主会话回合号（[1,2]、"3-8"、"1,2,5-7" 均可）；并入已有话题/任务会话给 topic_id，新建话题给 title/description/keywords（二选一）。',
            items: {
              type: 'object',
              properties: {
                turns: {
                  description: '主会话回合号：数字数组（如 [1,2]）、区间字符串（如 "3-8"）或逗号串（如 "1,2,5-7"）。',
                  anyOf: [
                    { type: 'array', items: { type: 'integer' } },
                    { type: 'string' },
                  ],
                },
                topic_id: { type: 'string', description: '并入已有话题/任务会话：task_id（也接受唯一 session_id 或精确标题）。给了它就不用 title。' },
                title: { type: 'string', description: '新建话题时的标题（没有对应已有会话的一次性事项，如“建行刷刷乐提醒”）。' },
                description: { type: 'string', description: '新建话题的说明/范围。' },
                keywords: KEYWORDS_PROPERTY,
                summary: { type: 'string', description: '可选：已有摘要。' },
                continuation: { type: 'string', description: '可选：交给新话题会话继续处理的事项。' },
              },
              required: ['turns'],
              additionalProperties: false,
            },
          },
          assemble: { type: 'boolean', description: '是否开内部 assembler 拼装新主会话交接摘要；默认 true。' },
        },
        ['moves'],
      ),
      async (args, exec) => requireTopics().offloadTopics(args, exec),
    ),
    makeTool(
      'arisu_main_rewind',
      '仅用 DSH fork 把主会话回退指定回合并切换主会话映射（不创建新话题）。用于主会话已经通过 arisu_topic_send 把消息路由到已有会话后清理主会话上下文，或手工压缩主会话尾部。drop_turns 可以等于当前主会话的回合总数（全量回退，新主会话只剩话题目录与交接摘要）。',
      OBJ(
        {
          drop_turns: { type: 'number', description: '从主会话尾部回退的回合数，默认 1。' },
          reason: { type: 'string', description: '回退原因，用于日志与交接。' },
          assemble: { type: 'boolean', description: '是否开内部会话拼装交接摘要；默认 false。' },
          suppress_reply: { type: 'boolean', description: '是否抑制旧主会话当前回合自动回复；默认 true。' },
          topic_ids: { type: 'array', items: { type: 'string' }, description: '相关话题 id，写入交接信息。' },
        },
      ),
      async (args, exec) => requireTopics().rewindMain(args, exec),
    ),
  ]
}

function mainTools(deps: ToolsDeps): ToolDefinitionLike[] {
  return [
    makeTool(
      'arisu_notify',
      '向用户 Telegram 发送一条主动消息。仅在任务报告、定时器或系统事件触发的回合里需要联系用户时调用；收到用户消息的回合会自动发送最终回复，不需要调用此工具。保持消息简短、具体、只在有价值或需要用户行动时发送。',
      OBJ({ text: { type: 'string', description: '要发送给用户的文本。' } }, ['text']),
      async (args, exec) => {
        const text = String(args.text ?? '').trim()
        if (!text) throw new Error('text 不能为空')
        const sessionId = exec?.agent?.id ? String(exec.agent.id) : undefined
        const result = await deps.notifyUser(text, sessionId ? { sessionId, role: 'main' } : undefined)
        return { ok: true, ...result }
      },
    ),
    ...topicTools(deps),
    makeTool(
      'arisu_task_start',
      '创建一个独立的 DSH 一次性任务会话并立即执行一个具体任务；返回 task_id 和 DSH 原生 session_id 后立即返回，不占用主会话上下文。任务结果会以任务报告形式回到主会话。适用于耗时、需要大量工具调用或产生大量输出的工作；需要持续对话的话题请用 arisu_topic_create。',
      OBJ(
        {
          title: { type: 'string', description: '简短任务标题。' },
          prompt: { type: 'string', description: '交给任务会话的完整任务说明、约束与期望输出。' },
        },
        ['title', 'prompt'],
      ),
      async (args) => deps.tasks.startOneOff(String(args.title ?? ''), String(args.prompt ?? '')),
    ),
    makeTool(
      'arisu_task_message',
      '向已有任务会话追加一条消息或补充指令，让它继续处理。',
      OBJ(
        { task_id: { type: 'string', description: '任务 id。' }, message: { type: 'string', description: '要发送的任务消息。' } },
        ['task_id', 'message'],
      ),
      async (args) => deps.tasks.messageTask(String(args.task_id ?? ''), String(args.message ?? '')),
    ),
    makeTool(
      'arisu_task_list',
      '列出 Arisu 托管的任务会话、状态、定时计划数量和最近一次汇报。',
      OBJ({ status: { type: 'string', description: '可选：按状态过滤。' } }),
      async (args) => ({
        ok: true,
        tasks: deps.tasks.list(args.status ? String(args.status) : undefined).slice(0, 50).map(task => deps.tasks.publicTask(task)),
      }),
    ),
    makeTool(
      'arisu_task_cancel',
      '取消一个 Arisu 任务：删除它的定时计划并尝试中止正在运行的会话。',
      OBJ({ task_id: { type: 'string', description: '任务 id。' } }, ['task_id']),
      async (args) => deps.tasks.cancelTask(String(args.task_id ?? '')),
    ),
    makeTool(
      'arisu_schedule_create',
      '创建持久定时计划并让每次触发都在一个独立任务会话中执行（例如周期监控、定时汇报）。Host 重启后计划保留，但需要 Host 运行才能触发。计划触发时任务会话会收到任务说明并按约定调用 arisu_report 汇报；可选 task_id 表示把新计划附加到已有任务会话。',
      OBJ(
        {
          title: { type: 'string', description: '任务/计划标题，尽量简短。' },
          prompt: { type: 'string', description: '每次执行时交给任务会话的任务说明。' },
          task_id: { type: 'string', description: '可选：把计划附加到已有任务会话。' },
          ...TIMING_PROPERTIES,
        },
        ['title', 'prompt', 'kind'],
      ),
      async (args) => deps.tasks.createSchedule(args),
    ),
    makeTool(
      'arisu_schedule_list',
      '列出 Arisu 相关的持久定时计划（包括任务会话、提醒和整理计划）。',
      OBJ({ active: { type: 'boolean', description: '可选：true 只看活跃，false 只看暂停/结束。' } }),
      async (args) => ({
        ok: true,
        schedules: await deps.scheduleList(typeof args.active === 'boolean' ? args.active : undefined),
      }),
    ),
    makeTool(
      'arisu_schedule_cancel',
      '删除一个定时计划（不删除任务会话本身）。',
      OBJ({ schedule_id: { type: 'string', description: '定时计划 id。' } }, ['schedule_id']),
      async (args) => deps.scheduleCancel(String(args.schedule_id ?? '')),
    ),
    makeTool(
      'arisu_remind',
      '在指定时间唤醒 Arisu 向用户发送提醒。用于“明天 9 点提醒我”、每日提醒等。提醒触发后 Arisu 会调用 arisu_notify 发给用户。',
      OBJ(
        {
          text: { type: 'string', description: '提醒内容。' },
          ...TIMING_PROPERTIES,
        },
        ['text', 'kind'],
      ),
      async (args) => deps.remind(args),
    ),
    ...memoryTools(deps),
  ]
}

function taskTools(deps: ToolsDeps, task: { id: string; kind?: string }): ToolDefinitionLike[] {
  if (task.kind === 'topic') {
    return [
      makeTool(
        'arisu_topic_update',
        '更新当前话题会话的路由元数据（省略 topic_id 即更新自身）。keywords 用于后续自动路由匹配；summary 用于概括当前进展与结论；范围变化时更新 description。',
        OBJ(
          {
            title: { type: 'string', description: '新标题。' },
            description: { type: 'string', description: '新的话题说明。' },
            keywords: KEYWORDS_PROPERTY,
            summary: { type: 'string', description: '新的进展/结论摘要。' },
          },
        ),
        async (args, exec) => requireTopicHooks(deps).updateTopic(args, exec),
      ),
      ...memoryTools(deps),
    ]
  }
  return [
    makeTool(
      'arisu_report',
      '向 Arisu 汇报任务进展或结果。每次阶段结果、完成、受阻、失败都应调用；周期性检查无变化时用 status="quiet" 且不要输出长文本。需要直接通知用户时设置 notify_user=true（通常先汇报给 Arisu 即可）。summary 简洁具体。',
      OBJ(
        {
          status: {
            type: 'string',
            enum: ['completed', 'progress', 'waiting', 'blocked', 'failed', 'quiet'],
            description: 'completed=完成；progress=有进展；waiting=等待；blocked=受阻需协助；failed=失败；quiet=无变化/无需汇报。',
          },
          summary: { type: 'string', description: '简洁摘要或结果；quiet 时可省略。' },
          notify_user: { type: 'boolean', description: '是否直接发 Telegram 通知用户（默认 false）。' },
          message: { type: 'string', description: 'notify_user=true 时直接发给用户的文本；省略则用 summary。' },
        },
        ['status'],
      ),
      async (args) => deps.tasks.handleTaskReport(task.id, args),
    ),
    makeTool(
      'arisu_topic_update',
      '更新当前任务会话的路由元数据（省略 topic_id 即更新自身），便于之后用户消息正确路由。',
      OBJ(
        {
          title: { type: 'string', description: '新标题。' },
          description: { type: 'string', description: '新的任务说明。' },
          keywords: KEYWORDS_PROPERTY,
          summary: { type: 'string', description: '新的进展/结论摘要。' },
        },
      ),
      async (args, exec) => requireTopicHooks(deps).updateTopic(args, exec),
    ),
    ...memoryTools(deps).filter(tool => tool.name === 'arisu_skill_manage'),
  ]
}

export function buildTools(deps: ToolsDeps): (role: RoleDescriptor) => ToolDefinitionLike[] {
  return (role) => {
    if (role.role === 'main') return mainTools(deps)
    if (role.role === 'task') {
      if (role.task.kind === 'topic') return taskTools(deps, { id: role.task.id, kind: 'topic' })
      return taskTools(deps, { id: role.task.id, kind: role.task.kind })
    }
    // Internal routing sessions must only emit a decision; they never act.
    if (role.role === 'router') return []
    return memoryTools(deps)
  }
}
