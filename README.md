# Arisu

Arisu 是一个面向个人日常事务的主动型 DSH（DeepSeek Harness）插件：通过 Telegram 与用户交流，自动感知并路由话题到独立的 DSH 会话，在话题明晰时把主会话内容 offload 到专门会话并用 DSH 原生 fork 回退主会话，同时保留长期记忆、技能沉淀、6 小时空闲自省与定期经验整理。

## 核心能力

- **Telegram 对接**：长轮询接收消息（支持通过 HTTP 代理访问 Telegram API），支持纯文本消息与回复（reply-to）关系；会话最终回复自动发回 Telegram。提供 `/help`、`/topics`、`/tasks`、`/status` 以及人工介入命令。
- **会话自动路由**：
  - 每个具体任务/话题都有独立的 DSH 原生 session（kind：`topic` / `one-off` / `scheduled`）。
  - 插件维护话题目录（标题、描述、关键词、摘要、最近活动时间）。明显匹配的消息会直接路由到对应话题会话，不需要经过主会话展开细节。
  - **主会话入口续问小路由**：对于没有命中关键词、也没有明确 reply-to 指向主会话的消息，在它真正进入主会话之前，插件会用一次很轻的内部 router 会话，对照最近的 offload 锚点（当时用户消息、当时回复、回合号）判断它是否在接续已经 offload 过的内容。高置信命中时不会进入主会话，而是直接送到对应话题会话，并带上一段指向「具体那条 offload 锚点」的续问上下文。拿不准、低置信、超时或路由失败都会照常进入主会话。
  - 用户回复 Arisu 的某条消息时，插件根据发送的 Telegram message_id 记录把回复准确路由回原会话。
  - 每次 offload 会记录消息级 offload 锚点（原用户消息、原回复、回合号、目标话题/session）；主会话 fork 时，属于被移出回合的旧回复/用户消息路由也会自动改指到对应话题会话。因此回复一条已被 offload 的旧消息时，不需要模型再判断，会直接续到那个话题。
  - 不确定属于哪个话题、或一两句话还说不清的消息会先交给主会话；明晰后再 offload 到独立话题会话。
- **主会话 offload 与 DSH fork（非全量、话题相关的智能压缩）**：
  - `arisu_topic_send` / `arisu_topic_create` 把消息转交给话题会话，由该会话直接回复 Telegram，并可自动 rewind 主会话，让主会话看起来从始至终都聚焦。
  - `arisu_offload_topic` 把主会话尾部若干回合移交给新的独立话题会话，同时通过 DSH 原生 `sessionController.fork` 在主会话保留事件前缀的边界处 fork 并切换 `roleSessions.main`，达成“一开始就正确路由到话题会话”的效果。
  - `arisu_offload_topics` 做批量整理：主会话里混着的多段不相关话题可以按回合号（`turns`，1-based，支持 `[1,2]` / `"3-8"`）一次归档——已有对应话题/任务会话的用 `topic_id` 把原话历史并入那个会话（写入一条 `[主会话历史归档]` 消息，不计为任务执行、不触发汇报）；没有对应会话的一次性事项用 `title`/`description`/`keywords` 新建话题。全部归档后按最早被移出回合的边界 fork 一次，主会话回退到这些内容之前（可全量回退为空，只留话题目录与交接摘要），并由 assembler 依据被移出的对话和话题目录拼装新主会话的交接摘要。
  - `arisu_main_rewind` 的 `drop_turns` 可以等于主会话回合总数，用全量 fork 回退把主会话清到只剩话题目录与交接摘要。
  - 切换后的新主会话会自动获得最新话题/任务会话目录、所有任务 session id 与主会话交接摘要（handoff）。需要时可用内部 assembler 会话专门拼装新主会话交接摘要。
  - 切换后的新主会话会继承旧主会话的会话级设置：权限预设（或自定义的沙箱模式与审批策略）以及模型选择。已有会话不会在每次确保运行时被 Arisu 重新写回 `danger-full-access`；只有新建托管会话才会应用无人值守默认权限。
  - 主会话 fork 时，指向旧主会话的提醒/定时计划会自动迁移：创建于被归档回合内的日程随话题迁到对应话题/任务会话（例如「买建行刷刷乐」的提醒跟着「建行刷刷乐提醒」话题走），其余留在主会话的日程迁到新主会话；迁移会分页读取完整计划列表，且迁移产生的日程变更通知不会注入新主会话。DSH 原生 compaction 仍照常运行，不干涉。
- **生命周期规则**：
  - **6 小时无新用户消息**：话题会话视为“暂时完成”，插件触发一次后台自省复盘（总结并写入话题摘要，必要时更新记忆/技能）；主会话空闲 6 小时也会自省，并可唤醒主会话做维护提示，把零散“随口一提”的内容 offload 到独立会话。
  - **5 天续期窗口**：5 天内有新消息的会话可以继续；超过 5 天后旧会话被标记为仅作参考。相关内容再次出现时，插件以旧会话摘要/近期对话作为参考上下文，在新的会话中开始。
- **主动通知、周期/延时任务与提醒**：基于 DSH 持久 Schedule 服务创建定时计划（after/at/every/daily/weekly/cron/rrule），任务会话持久存在；`arisu_remind` 把提醒投递到主会话。
- **临时子代理**：主会话与任务会话预设均包含内置 `subagent` / `subagent_fork` 工具。
- **自我改进**：`arisu_memory` 维护 `USER.md` / `MEMORY.md`；`arisu_skill_manage` 维护 Markdown 经验技能并注册为全局技能 provider；自动复盘、空闲总结与每周 Curator 整理。
- **可观测与安全**：状态与经验文件保存在工作区 `<stateDir>`；日志在 `<stateDir>/logs/`（含 `routing.jsonl`、`compaction.jsonl`、`lifecycle.jsonl`、`tasks.jsonl` 等）；Telegram token 从独立文件读取，不进入仓库和日志。

## 在工作区中的结构

```text
Telegram <-> TopicRouter（关键词路由 / 人工命令 / reply-to 映射）
                |
                ├─ 明确匹配 / 手动指定 / 续上 offload 锚点 ──> 话题/任务会话 (DSH 原生 session，arisu-task preset)
                |                                                    |- arisu_topic_update 维护摘要/关键词
                |                                                    |- arisu_report（一次性/周期任务）
                |                                                    `- 回复自动发回 Telegram
                ├─ 未命中 ──> MainTriage 续问小路由（临时内部 router 会话）
                |                ├─ 高置信接续某个 offload 锚点 ──> 直接进对应话题会话（不进主会话）
                |                └─ 拿不准 / 低置信 / 超时 / 失败 ──> Arisu 主会话 (DSH 原生 session，arisu-main preset)
                |                                                            |- arisu_topic_send / arisu_topic_create / arisu_offload_topic / arisu_offload_topics / arisu_main_rewind
                |                                                            `- 话题目录 + 交接摘要自动注入系统提示
                ├─ LifecycleManager（定期扫描：5 天过期、6 小时空闲自省与主会话维护）
                ├─ ReflectionManager（后台复盘、空闲总结、内部 assembler 会话拼装主会话交接）
                └─ MainCompactor（事件边界计算、offload、fork 主会话、handoff 更新）
```

所有由 Arisu 创建的主会话、话题/任务会话、Curator、内部复盘/拼装会话与临时续问路由会话都通过 DSH 原生 `sessionController.create` 创建（不自行指定 session id），主会话 fork 通过 `sessionController.fork` 创建，因此会作为普通 DSH 会话出现在对应工作区中，可在 DSH 中查看和切换。Arisu 在 `state.json` 中维护映射：`roleSessions.main` / `roleSessions.curator`、`mainHistory`、各 `tasks[].sessionId`、运行期的 `internalSessions`，以及供入口续问路由使用的 `routing.offloads` 锚点。

## Telegram 命令

- `/help`、`/start`：帮助信息
- `/topics`（别名 `/sessions`）：列出所有话题/任务会话（id、状态、session id、关键词、摘要）
- `/tasks`：按状态列出托管任务/话题
- `/status`：主会话、当前手动路由、交接状态、复盘队列等
- `/route <id> <文本>`：手动把一条消息路由到指定话题/任务会话
- `/switch <id>`：把后续消息手动锁定到指定会话，直到 `/auto`
- `/auto`：恢复正常自动路由
- `/main [文本]`：解除手动锁定；若带文本则直接发给主会话
- `/new <标题> | <文本>`：手动创建新话题会话并发首条消息；省略文本时创建并锁定到该话题
- `/archive <id>`：手动归档话题/任务

## 配置

默认读取 `~/.arisu/config.json`（也可用环境变量 `ARISU_CONFIG_FILE` 或插件 config 的 `configFile` 覆盖）：

```json
{
  "cwd": "/Users/you/workspace",
  "stateDir": "/Users/you/workspace/.arisu",
  "timeZone": "Asia/Shanghai",
  "telegram": {
    "enabled": true,
    "tokenFile": "~/.arisu/secrets/telegram-bot-token",
    "proxy": "http://127.0.0.1:7890",
    "allowedUsers": [],
    "allowedChats": [],
    "ownerBinding": "first-user",
    "pollTimeoutSeconds": 25
  },
  "routing": {
    "autoRoute": true,
    "autoRouteThreshold": 0.55,
    "autoRouteMargin": 0.15,
    "mainTriage": true,
    "mainTriageMinConfidence": 0.6,
    "mainTriageTimeoutSeconds": 15,
    "mainTriageMaxAnchors": 12
  },
  "lifecycle": {
    "idleHours": 6,
    "maxContinueDays": 5,
    "sweepIntervalMinutes": 2,
    "mainIdleMaintenance": true,
    "mainIdleReflection": true,
    "assemblerEnabled": true,
    "rewindAfterRoute": true
  },
  "experience": {
    "reflect": true,
    "reflectAfterToolCalls": 6,
    "curatorEnabled": true,
    "curatorWeekdays": [1],
    "curatorTime": "04:00"
  }
}
```

- `routing.autoRouteThreshold` / `autoRouteMargin`：插件侧保守的自动路由阈值；达不到或两个话题太接近时交给主会话判断，避免误路由。提高阈值会更频繁经过主会话。
- `routing.mainTriage`：是否启用主会话入口续问小路由（默认 true）。它使用一个无工具、临时创建并在判定后归档的内部 router 会话，只针对消息进入主会话前的 offload 锚点匹配；`/main <文本>` 这类显式命令仍直接进主会话。
- `routing.mainTriageMinConfidence`：路由器给出的置信度达到该值才会把消息改道到话题会话（默认 0.6）。提高它更保守，更多消息会进入主会话。
- `routing.mainTriageTimeoutSeconds` / `mainTriageMaxAnchors`：等待路由器判定的最长秒数（默认 15）以及一次判定最多带入的最近 offload 锚点数（默认 12）。超时或判定失败会安全回退主会话。
- `lifecycle.idleHours`：默认 6；话题/主会话超过该时长无新用户消息时触发自省总结与维护。
- `lifecycle.maxContinueDays`：默认 5；超过该天数的旧会话只作参考上下文，相关新内容会开新会话。
- `lifecycle.rewindAfterRoute`：路由消息到话题会话后是否默认 fork 回退主会话当前回合（默认 true）。
- `lifecycle.assemblerEnabled`：主会话 offload/切回时是否启用内部 assembler 会话拼装交接摘要（默认 true；失败时保留基础交接摘要）。
- `telegram.tokenFile` 文件建议权限 `600`；也支持环境变量 `ARISU_TELEGRAM_BOT_TOKEN`。
- 未配置 `allowedUsers` 且未绑定过 owner 时，第一个给 bot 发消息的人会被绑定为 owner（之后其他人会被拒绝），建议首次使用后确认状态文件里的绑定信息。
- `proxy` 用于需要代理才能访问 `api.telegram.org` 的网络；留空则直连。
- 旧配置里的 `mainSessionId` 已废弃并被忽略；主会话使用 DSH 原生 session id，映射持久化在 `state.json` 的 `roleSessions.main` 中。

## 开发

```bash
npm install
npm run build
npm run typecheck
npm test
npm run check
```

`lib/` 是本地安装实际运行的构建产物（已在 `.gitignore` 中忽略，安装前需 `npm run build`）。测试使用 Node 内置 `node:test`，覆盖状态存储、经验记忆/技能、Telegram 授权/绑定/分片/reply-to、任务调度、话题路由、入口续问小路由与限时回退、offload 锚点与旧回复迁移、5 天参考会话、DSH fork offload 与 handoff、6 小时空闲自省/过期扫描等核心逻辑。

## 安装到 DSH

在 DSH 中通过插件管理安装本地目录 `/Users/<you>/repo/arisu`，或使用 `plugin_manager` 的 `install_bundle`。安装后插件行 `arisu` 与两个预设行 `preset-arisu-main` / `preset-arisu-task` 会出现；重启或重载后生效。

## 限制

- Telegram 轮询、定时任务、后台复盘、空闲扫描和主会话 fork/handoff 都需要 DSH Host 进程运行。
- 目前只处理文本消息（图片/文件消息暂未接入）。
- 自动关键词路由是保守的短语匹配；入口续问小路由则在进主会话前多做一次轻量模型判定，拿不准仍会交给主会话判断。请让模型在话题 keywords 中填写可区分的短语以提升关键词命中率，并让主题在 `summary` 中保留近期结论。
- 主会话 fork/offload 依赖运行版 DSH 的 `sessionController.fork` 与可读取的会话事件日志；若当前运行环境不提供这些能力，工具会返回明确错误并保留主会话不变。
- 新建的托管会话默认被设置为 `danger-full-access` 以便无人值守运行；用户之后在 DSH UI 调整的权限预设、沙箱模式、审批策略与模型选择会保留，并在主会话 fork 时继承。依赖 DSH 进程内 `registerWritableRoot` 注册的会话级额外可写目录授权只存在于运行时，不会进入会话日志，无法随 fork 自动继承。请确保该 DSH profile 运行在你信任的本机账户下。
