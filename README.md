# Arisu

Arisu 是一个面向个人日常事务的主动型 DSH（DeepSeek Harness）插件，结合了 dsh-superagent-prototype 的“主会话 + 独立任务会话”思路与 Hermes Agent 的长期记忆、技能沉淀和自动复盘/整理机制。

## 能力

- **Telegram 对接**：长轮询接收消息（支持通过 HTTP 代理访问 Telegram API），主会话最终回复自动发回 Telegram；支持 `/start`、`/help`、`/tasks`、`/status`。
- **主动通知**：Arisu 在任务报告/定时事件触发的回合中调用 `arisu_notify` 主动联系用户；任务会话需要时也可直接通知。
- **独立任务会话**：`arisu_task_start` 为一次性耗时任务创建独立 DSH 会话；任务通过 `arisu_report` 把简洁结果送回主会话，不占用 Arisu 自己的上下文。
- **周期/延时任务与提醒**：基于 DSH 持久 Schedule 服务创建定时计划（after/at/every/daily/weekly/cron/rrule），任务会话持久存在；`arisu_remind` 把提醒投递到主会话。
- **临时子代理**：主会话与任务会话预设都包含内置 `subagent` / `subagent_fork` 工具，适合快速临时子任务。
- **自我改进（Hermes 风格）**：
  - `arisu_memory` 维护 `USER.md`（用户偏好/纠正）与 `MEMORY.md`（工作记忆），自动注入系统提示，带字符上限。
  - `arisu_skill_manage` 维护 Markdown 经验技能，注册为全局 DSH 技能 provider，可用 `skill` 工具按需加载；删除会归档而非硬删除。
  - 用户纠正或复杂回合结束后，自动在后台创建一次性“复盘会话”提炼记忆/技能；每周定时由独立的 Curator 会话整理经验库。
- **可观测与安全**：状态与经验文件保存在工作区；日志在 `<stateDir>/logs/`；Telegram token 从独立文件读取，不进入仓库和日志。

## 工作方式

```text
Telegram <-> Arisu 主会话 (arisu-main)
                 |- arisu_task_start -> 任务会话 (arisu-task-*)，结果通过 arisu_report 回来
                 |- arisu_schedule_create -> 任务会话 + DSH Schedule 持久定时
                 |- arisu_remind -> 主会话定时提醒
                 |- subagent / subagent_fork -> 临时子代理
                 |- arisu_notify -> Telegram 主动消息
                 |- arisu_memory / arisu_skill_manage
                 `- 后台复盘会话 + 每周 Curator 会话
```

## 配置

默认读取 `~/.arisu/config.json`（也可用环境变量 `ARISU_CONFIG_FILE` 或插件 config 的 `configFile` 覆盖）：

```json
{
  "cwd": "/Users/you/workspace",
  "stateDir": "/Users/you/workspace/.arisu",
  "mainSessionId": "arisu-main",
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
  "experience": {
    "reflect": true,
    "reflectAfterToolCalls": 6,
    "curatorEnabled": true,
    "curatorWeekdays": [1],
    "curatorTime": "04:00"
  }
}
```

- `telegram.tokenFile` 文件建议权限 `600`；也支持环境变量 `ARISU_TELEGRAM_BOT_TOKEN`。
- 未配置 `allowedUsers` 且未绑定过 owner 时，第一个给 bot 发消息的人会被绑定为 owner（之后其他人会被拒绝），建议首次使用后确认状态文件里的绑定信息。
- `proxy` 用于需要代理才能访问 `api.telegram.org` 的网络；留空则直连。

## 开发

```bash
npm install
npm run build
npm run typecheck
npm test
npm run check
```

`lib/` 是本地安装实际运行的构建产物（已在 `.gitignore` 中忽略，安装前需 `npm run build`）。测试使用 Node 内置 `node:test`，覆盖状态存储、经验记忆/技能、Telegram 网关授权/绑定/分片、任务调度参数与提示构造等核心逻辑。

## 安装到 DSH

在 DSH 中通过插件管理安装本地目录 `/Users/<you>/repo/arisu`，或使用 `plugin_manager` 的 `install_bundle`。安装后插件行 `arisu` 与两个预设行 `preset-arisu-main` / `preset-arisu-task` 会出现；重启或重载后生效。

## 限制

- Telegram 轮询、定时任务和后台复盘都需要 DSH Host 进程运行。
- 目前只处理文本消息（图片/文件消息暂未接入）。
- 记忆与技能由模型主动维护，自动复盘只消费有限摘要；请定期检查 `.arisu/experience/` 下文件。
- 托管会话被设置为 `danger-full-access` 以便无人值守运行，请确保该 DSH profile 运行在你信任的本机账户下。
