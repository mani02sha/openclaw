---
summary: "使用 ACP 运行时会话运行 Pi、Claude Code、Codex、OpenCode、Gemini CLI 和其他执行器智能体"
read_when:
  - 通过 ACP 运行编码执行器
  - 在支持线程的频道上设置线程绑定的 ACP 会话
  - 将 Discord 频道或 Telegram 论坛话题绑定到持久 ACP 会话
  - 排查 ACP 后端和插件连接问题
  - 从聊天中操作 /acp 命令
title: "ACP 智能体"
x-i18n:
  source_path: tools/acp-agents.md
---

# ACP 智能体

[Agent Client Protocol (ACP)](https://agentclientprotocol.com/) 会话让 OpenClaw 通过 ACP 后端插件运行外部编码执行器（例如 Pi、Claude Code、Codex、OpenCode 和 Gemini CLI）。

如果你用自然语言要求 OpenClaw "用 Codex 运行这个"或"在线程中启动 Claude Code"，OpenClaw 应该将该请求路由到 ACP 运行时（而不是原生子智能体运行时）。

## 快速操作流程

当你需要一个实用的 `/acp` 操作手册时使用：

1. 创建会话：
   - `/acp spawn codex --mode persistent --thread auto`
2. 在绑定的线程中工作（或显式指定该会话键）。
3. 检查运行时状态：
   - `/acp status`
4. 按需调整运行时选项：
   - `/acp model <provider/model>`
   - `/acp permissions <profile>`
   - `/acp timeout <seconds>`
5. 在不替换上下文的情况下引导活跃会话：
   - `/acp steer tighten logging and continue`
6. 停止工作：
   - `/acp cancel`（停止当前轮次），或
   - `/acp close`（关闭会话并移除绑定）

## 人类用户快速入门

自然请求示例：

- "在这里的线程中启动一个持久的 Codex 会话并保持专注。"
- "用 Claude Code ACP 会话运行这个一次性任务并总结结果。"
- "在线程中用 Gemini CLI 做这个任务，然后在同一线程中继续后续对话。"

OpenClaw 应该做什么：

1. 选择 `runtime: "acp"`。
2. 解析请求的执行器目标（`agentId`，例如 `codex`）。
3. 如果请求了线程绑定且当前频道支持，将 ACP 会话绑定到线程。
4. 将后续线程消息路由到同一个 ACP 会话，直到取消聚焦/关闭/过期。

## ACP 与子智能体的区别

当你需要外部执行器运行时使用 ACP。当你需要 OpenClaw 原生委派运行时使用子智能体。

| 方面          | ACP 会话                              | 子智能体运行                       |
| ------------- | ------------------------------------- | ---------------------------------- |
| 运行时        | ACP 后端插件（例如 acpx）              | OpenClaw 原生子智能体运行时         |
| 会话键        | `agent:<agentId>:acp:<uuid>`          | `agent:<agentId>:subagent:<uuid>`  |
| 主要命令      | `/acp ...`                            | `/subagents ...`                   |
| 创建工具      | `sessions_spawn` 设置 `runtime:"acp"` | `sessions_spawn`（默认运行时）      |

另见[子智能体](/tools/subagents)。

## 线程绑定会话（频道无关）

当频道适配器启用了线程绑定时，ACP 会话可以绑定到线程：

- OpenClaw 将线程绑定到目标 ACP 会话。
- 该线程中的后续消息路由到绑定的 ACP 会话。
- ACP 输出投递回同一线程。
- 取消聚焦/关闭/归档/空闲超时或最大存活期到期后会移除绑定。

线程绑定支持是适配器特定的。如果当前频道适配器不支持线程绑定，OpenClaw 会返回明确的不支持/不可用消息。

线程绑定 ACP 所需的功能标志：

- `acp.enabled=true`
- `acp.dispatch.enabled` 默认开启（设为 `false` 可暂停 ACP 调度）
- 频道适配器 ACP 线程创建标志已启用（适配器特定）
  - Discord：`channels.discord.threadBindings.spawnAcpSessions=true`
  - Telegram：`channels.telegram.threadBindings.spawnAcpSessions=true`

### 支持线程的频道

- 任何暴露会话/线程绑定能力的频道适配器。
- 当前内置支持：
  - Discord 线程/频道
  - Telegram 话题（群组/超级群组中的论坛话题和私聊话题）
- 插件频道可通过相同的绑定接口添加支持。

## 频道特定设置

对于非临时性工作流，在顶层 `bindings[]` 条目中配置持久 ACP 绑定。

### 绑定模型

- `bindings[].type="acp"` 标记持久 ACP 对话绑定。
- `bindings[].match` 标识目标对话：
  - Discord 频道或线程：`match.channel="discord"` + `match.peer.id="<channelOrThreadId>"`
  - Telegram 论坛话题：`match.channel="telegram"` + `match.peer.id="<chatId>:topic:<topicId>"`
- `bindings[].agentId` 是拥有者 OpenClaw 智能体 ID。
- 可选的 ACP 覆盖在 `bindings[].acp` 下：
  - `mode`（`persistent` 或 `oneshot`）
  - `label`
  - `cwd`
  - `backend`

### 按智能体的运行时默认值

使用 `agents.list[].runtime` 为每个智能体定义一次 ACP 默认值：

- `agents.list[].runtime.type="acp"`
- `agents.list[].runtime.acp.agent`（执行器 ID，例如 `codex` 或 `claude`）
- `agents.list[].runtime.acp.backend`
- `agents.list[].runtime.acp.mode`
- `agents.list[].runtime.acp.cwd`

ACP 绑定会话的覆盖优先级：

1. `bindings[].acp.*`
2. `agents.list[].runtime.acp.*`
3. 全局 ACP 默认值（例如 `acp.backend`）

示例：

```json5
{
  agents: {
    list: [
      {
        id: "codex",
        runtime: {
          type: "acp",
          acp: {
            agent: "codex",
            backend: "acpx",
            mode: "persistent",
            cwd: "/workspace/openclaw",
          },
        },
      },
      {
        id: "claude",
        runtime: {
          type: "acp",
          acp: { agent: "claude", backend: "acpx", mode: "persistent" },
        },
      },
    ],
  },
  bindings: [
    {
      type: "acp",
      agentId: "codex",
      match: {
        channel: "discord",
        accountId: "default",
        peer: { kind: "channel", id: "222222222222222222" },
      },
      acp: { label: "codex-main" },
    },
    {
      type: "acp",
      agentId: "claude",
      match: {
        channel: "telegram",
        accountId: "default",
        peer: { kind: "group", id: "-1001234567890:topic:42" },
      },
      acp: { cwd: "/workspace/repo-b" },
    },
    {
      type: "route",
      agentId: "main",
      match: { channel: "discord", accountId: "default" },
    },
    {
      type: "route",
      agentId: "main",
      match: { channel: "telegram", accountId: "default" },
    },
  ],
  channels: {
    discord: {
      guilds: {
        "111111111111111111": {
          channels: {
            "222222222222222222": { requireMention: false },
          },
        },
      },
    },
    telegram: {
      groups: {
        "-1001234567890": {
          topics: { "42": { requireMention: false } },
        },
      },
    },
  },
}
```

行为：

- OpenClaw 在使用前确保配置的 ACP 会话存在。
- 该频道或话题中的消息路由到配置的 ACP 会话。
- 在绑定的对话中，`/new` 和 `/reset` 就地重置同一 ACP 会话键。
- 临时运行时绑定（例如由线程聚焦流程创建的）仍然在存在时生效。

## 启动 ACP 会话（接口）

### 通过 `sessions_spawn`

使用 `runtime: "acp"` 从智能体轮次或工具调用启动 ACP 会话。

```json
{
  "task": "Open the repo and summarize failing tests",
  "runtime": "acp",
  "agentId": "codex",
  "thread": true,
  "mode": "session"
}
```

说明：

- `runtime` 默认为 `subagent`，因此要使用 ACP 会话需显式设置 `runtime: "acp"`。
- 如果省略 `agentId`，OpenClaw 在配置了 `acp.defaultAgent` 时使用它。
- `mode: "session"` 需要 `thread: true` 才能保持持久绑定对话。

接口详情：

- `task`（必填）：发送给 ACP 会话的初始提示。
- `runtime`（ACP 必填）：必须为 `"acp"`。
- `agentId`（可选）：ACP 目标执行器 ID。如果设置了 `acp.defaultAgent` 则回退到它。
- `thread`（可选，默认 `false`）：在支持的情况下请求线程绑定流程。
- `mode`（可选）：`run`（一次性）或 `session`（持久）。
  - 默认为 `run`
  - 如果 `thread: true` 且未指定 mode，OpenClaw 可能根据运行时路径默认为持久行为
  - `mode: "session"` 需要 `thread: true`
- `cwd`（可选）：请求的运行时工作目录（由后端/运行时策略验证）。
- `label`（可选）：在会话/横幅文本中使用的面向操作者的标签。
- `streamTo`（可选）：`"parent"` 将初始 ACP 运行进度摘要作为系统事件流式传回请求者会话。
  - 可用时，接受的响应包含指向会话范围 JSONL 日志（`<sessionId>.acp-stream.jsonl`）的 `streamLogPath`，你可以查看完整的中继历史。

## 沙箱兼容性

ACP 会话当前在宿主运行时上运行，不在 OpenClaw 沙箱内。

当前限制：

- 如果请求者会话在沙箱中，`sessions_spawn({ runtime: "acp" })` 和 `/acp spawn` 的 ACP 创建都会被阻止。
  - 错误：`Sandboxed sessions cannot spawn ACP sessions because runtime="acp" runs on the host. Use runtime="subagent" from sandboxed sessions.`
- `sessions_spawn` 设置 `runtime: "acp"` 不支持 `sandbox: "require"`。
  - 错误：`sessions_spawn sandbox="require" is unsupported for runtime="acp" because ACP sessions run outside the sandbox. Use runtime="subagent" or sandbox="inherit".`

当需要沙箱强制执行时使用 `runtime: "subagent"`。

### 通过 `/acp` 命令

在需要时使用 `/acp spawn` 从聊天中进行显式操作者控制。

```text
/acp spawn codex --mode persistent --thread auto
/acp spawn codex --mode oneshot --thread off
/acp spawn codex --thread here
```

关键标志：

- `--mode persistent|oneshot`
- `--thread auto|here|off`
- `--cwd <absolute-path>`
- `--label <name>`

详见[斜杠命令](/tools/slash-commands)。

## 会话目标解析

大多数 `/acp` 操作接受可选的会话目标（`session-key`、`session-id` 或 `session-label`）。

解析顺序：

1. 显式目标参数（或 `/acp steer` 的 `--session`）
   - 尝试 key
   - 然后 UUID 形式的 session id
   - 然后 label
2. 当前线程绑定（如果此对话/线程绑定了 ACP 会话）
3. 当前请求者会话回退

如果没有目标解析成功，OpenClaw 返回明确错误（`Unable to resolve session target: ...`）。

## 创建线程模式

`/acp spawn` 支持 `--thread auto|here|off`。

| 模式   | 行为                                                                                            |
| ------ | ----------------------------------------------------------------------------------------------- |
| `auto` | 在活跃线程中：绑定该线程。在线程外：在支持时创建并绑定子线程。                                       |
| `here` | 要求当前活跃线程；不在线程中则失败。                                                                |
| `off`  | 不绑定。会话以未绑定状态启动。                                                                     |

说明：

- 在不支持线程绑定的平台上，默认行为实际上是 `off`。
- 线程绑定创建需要频道策略支持：
  - Discord：`channels.discord.threadBindings.spawnAcpSessions=true`
  - Telegram：`channels.telegram.threadBindings.spawnAcpSessions=true`

## ACP 控制命令

可用命令族：

- `/acp spawn`
- `/acp cancel`
- `/acp steer`
- `/acp close`
- `/acp status`
- `/acp set-mode`
- `/acp set`
- `/acp cwd`
- `/acp permissions`
- `/acp timeout`
- `/acp model`
- `/acp reset-options`
- `/acp sessions`
- `/acp doctor`
- `/acp install`

`/acp status` 显示生效的运行时选项，可用时同时显示运行时级别和后端级别的会话标识符。

某些控制依赖后端能力。如果后端不支持某个控制，OpenClaw 返回明确的不支持控制错误。

## ACP 命令手册

| 命令              | 功能                                              | 示例                                                        |
| -------------------- | --------------------------------------------------------- | -------------------------------------------------------------- |
| `/acp spawn`         | 创建 ACP 会话；可选线程绑定。                 | `/acp spawn codex --mode persistent --thread auto --cwd /repo` |
| `/acp cancel`        | 取消目标会话的进行中轮次。                 | `/acp cancel agent:codex:acp:<uuid>`                           |
| `/acp steer`         | 向运行中的会话发送引导指令。                | `/acp steer --session support inbox prioritize failing tests`  |
| `/acp close`         | 关闭会话并解绑线程目标。                  | `/acp close`                                                   |
| `/acp status`        | 显示后端、模式、状态、运行时选项、能力。 | `/acp status`                                                  |
| `/acp set-mode`      | 设置目标会话的运行时模式。                      | `/acp set-mode plan`                                           |
| `/acp set`           | 通用运行时配置选项写入。                      | `/acp set model openai/gpt-5.2`                                |
| `/acp cwd`           | 设置运行时工作目录覆盖。                   | `/acp cwd /Users/user/Projects/repo`                           |
| `/acp permissions`   | 设置审批策略配置文件。                      | `/acp permissions strict`                                      |
| `/acp timeout`       | 设置运行时超时（秒）。                            | `/acp timeout 120`                                             |
| `/acp model`         | 设置运行时模型覆盖。                          | `/acp model anthropic/claude-opus-4-5`                         |
| `/acp reset-options` | 移除会话运行时选项覆盖。                  | `/acp reset-options`                                           |
| `/acp sessions`      | 列出存储中最近的 ACP 会话。                      | `/acp sessions`                                                |
| `/acp doctor`        | 后端健康检查、能力、可操作修复。           | `/acp doctor`                                                  |
| `/acp install`       | 打印确定性安装和启用步骤。             | `/acp install`                                                 |

## 运行时选项映射

`/acp` 有便捷命令和通用设置器。

等效操作：

- `/acp model <id>` 映射到运行时配置键 `model`。
- `/acp permissions <profile>` 映射到运行时配置键 `approval_policy`。
- `/acp timeout <seconds>` 映射到运行时配置键 `timeout`。
- `/acp cwd <path>` 直接更新运行时 cwd 覆盖。
- `/acp set <key> <value>` 是通用路径。
  - 特殊情况：`key=cwd` 使用 cwd 覆盖路径。
- `/acp reset-options` 清除目标会话的所有运行时覆盖。

## acpx 执行器支持（当前）

当前 acpx 内置执行器别名：

- `pi`
- `claude`
- `codex`
- `opencode`
- `gemini`
- `kimi`

当 OpenClaw 使用 acpx 后端时，优先使用这些值作为 `agentId`，除非你的 acpx 配置定义了自定义智能体别名。

直接 acpx CLI 使用也可以通过 `--agent <command>` 指向任意适配器，但该原始转义通道是 acpx CLI 功能（不是正常的 OpenClaw `agentId` 路径）。

## 必需配置

核心 ACP 基线：

```json5
{
  acp: {
    enabled: true,
    // 可选。默认 true；设为 false 可暂停 ACP 调度同时保留 /acp 控制。
    dispatch: { enabled: true },
    backend: "acpx",
    defaultAgent: "codex",
    allowedAgents: ["pi", "claude", "codex", "opencode", "gemini", "kimi"],
    maxConcurrentSessions: 8,
    stream: {
      coalesceIdleMs: 300,
      maxChunkChars: 1200,
    },
    runtime: {
      ttlMinutes: 120,
    },
  },
}
```

线程绑定配置是频道适配器特定的。Discord 示例：

```json5
{
  session: {
    threadBindings: {
      enabled: true,
      idleHours: 24,
      maxAgeHours: 0,
    },
  },
  channels: {
    discord: {
      threadBindings: {
        enabled: true,
        spawnAcpSessions: true,
      },
    },
  },
}
```

如果线程绑定 ACP 创建不工作，首先检查适配器功能标志：

- Discord：`channels.discord.threadBindings.spawnAcpSessions=true`

详见[配置参考](/gateway/configuration-reference)。

## acpx 后端的插件设置

安装和启用插件：

```bash
openclaw plugins install acpx
openclaw config set plugins.entries.acpx.enabled true
```

开发时本地工作区安装：

```bash
openclaw plugins install ./extensions/acpx
```

然后验证后端健康状态：

```text
/acp doctor
```

### acpx 命令和版本配置

默认情况下，acpx 插件（发布为 `@openclaw/acpx`）使用插件本地固定的二进制文件：

1. 命令默认为 `extensions/acpx/node_modules/.bin/acpx`。
2. 预期版本默认为扩展固定版本。
3. 启动时立即将 ACP 后端注册为未就绪。
4. 后台确认任务验证 `acpx --version`。
5. 如果插件本地二进制文件缺失或不匹配，运行：
   `npm install --omit=dev --no-save acpx@<pinned>` 并重新验证。

你可以在插件配置中覆盖命令/版本：

```json
{
  "plugins": {
    "entries": {
      "acpx": {
        "enabled": true,
        "config": {
          "command": "../acpx/dist/cli.js",
          "expectedVersion": "any"
        }
      }
    }
  }
}
```

说明：

- `command` 接受绝对路径、相对路径或命令名（`acpx`）。
- 相对路径从 OpenClaw 工作区目录解析。
- `expectedVersion: "any"` 禁用严格版本匹配。
- 当 `command` 指向自定义二进制文件/路径时，插件本地自动安装被禁用。
- OpenClaw 启动在后端健康检查运行时保持非阻塞。

详见[插件](/tools/plugin)。

## 权限配置

ACP 会话以非交互方式运行——没有 TTY 来批准或拒绝文件写入和 shell 执行权限提示。acpx 插件提供两个配置键来控制权限处理方式：

### `permissionMode`

控制执行器智能体可以在不提示的情况下执行哪些操作。

| 值              | 行为                                                  |
| --------------- | --------------------------------------------------------- |
| `approve-all`   | 自动批准所有文件写入和 shell 命令。          |
| `approve-reads` | 仅自动批准读取；写入和执行需要提示。 |
| `deny-all`      | 拒绝所有权限提示。                              |

### `nonInteractivePermissions`

控制当需要显示权限提示但没有可用的交互式 TTY 时的行为（ACP 会话始终如此）。

| 值     | 行为                                                          |
| ------ | ----------------------------------------------------------------- |
| `fail` | 以 `AcpRuntimeError` 中止会话。**（默认）**           |
| `deny` | 静默拒绝权限并继续（优雅降级）。 |

### 配置

通过插件配置设置：

```bash
openclaw config set plugins.entries.acpx.config.permissionMode approve-all
openclaw config set plugins.entries.acpx.config.nonInteractivePermissions fail
```

更改这些值后重启网关。

> **重要：** OpenClaw 当前默认 `permissionMode=approve-reads` 和 `nonInteractivePermissions=fail`。在非交互式 ACP 会话中，任何触发权限提示的写入或执行都可能以 `AcpRuntimeError: Permission prompt unavailable in non-interactive mode` 失败。
>
> 如果需要限制权限，将 `nonInteractivePermissions` 设为 `deny`，这样会话会优雅降级而不是崩溃。

## 故障排除

| 症状                                                                  | 可能原因                                                                    | 修复                                                                                                                                                               |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ACP runtime backend is not configured`                                  | 后端插件缺失或已禁用。                                             | 安装并启用后端插件，然后运行 `/acp doctor`。                                                                                                        |
| `ACP is disabled by policy (acp.enabled=false)`                          | ACP 全局禁用。                                                          | 设置 `acp.enabled=true`。                                                                                                                           |
| `ACP dispatch is disabled by policy (acp.dispatch.enabled=false)`        | 从普通线程消息的调度已禁用。                                  | 设置 `acp.dispatch.enabled=true`。                                                                                                                  |
| `ACP agent "<id>" is not allowed by policy`                              | 智能体不在允许列表中。                                                         | 使用允许的 `agentId` 或更新 `acp.allowedAgents`。                                                                                                              |
| `Unable to resolve session target: ...`                                  | key/id/label 令牌错误。                                                         | 运行 `/acp sessions`，复制准确的 key/label，重试。                                                                                                   |
| `--thread here requires running /acp spawn inside an active ... thread`  | 在线程上下文外使用了 `--thread here`。                                  | 移动到目标线程或使用 `--thread auto`/`off`。                                                                                                               |
| `Only <user-id> can rebind this thread.`                                 | 其他用户拥有线程绑定。                                               | 以所有者身份重新绑定或使用其他线程。                                                                                                                        |
| `Thread bindings are unavailable for <channel>.`                         | 适配器缺少线程绑定能力。                                        | 使用 `--thread off` 或切换到支持的适配器/频道。                                                                                                          |
| `Sandboxed sessions cannot spawn ACP sessions ...`                       | ACP 运行时在宿主侧；请求者会话在沙箱中。                       | 从沙箱会话使用 `runtime="subagent"`，或从非沙箱会话运行 ACP 创建。                                                                  |
| `sessions_spawn sandbox="require" is unsupported for runtime="acp" ...`  | ACP 运行时请求了 `sandbox="require"`。                                  | 对需要沙箱的情况使用 `runtime="subagent"`，或对 ACP 使用 `sandbox="inherit"`。                                               |
| 绑定会话缺少 ACP 元数据                                   | 过期/已删除的 ACP 会话元数据。                                             | 用 `/acp spawn` 重新创建，然后重新绑定/聚焦线程。                                                                                                             |
| `AcpRuntimeError: Permission prompt unavailable in non-interactive mode` | `permissionMode` 在非交互式 ACP 会话中阻止了写入/执行。             | 设置 `plugins.entries.acpx.config.permissionMode` 为 `approve-all` 并重启网关。详见[权限配置](#权限配置)。                 |
| ACP 会话很快失败且输出很少                               | 权限提示被 `permissionMode`/`nonInteractivePermissions` 阻止。 | 检查网关日志中的 `AcpRuntimeError`。要获取完全权限，设置 `permissionMode=approve-all`；要优雅降级，设置 `nonInteractivePermissions=deny`。 |
| ACP 会话在完成工作后无限期停滞                    | 执行器进程已完成但 ACP 会话未报告完成。             | 用 `ps aux \| grep acpx` 监控；手动终止过期进程。                                                                                                |
