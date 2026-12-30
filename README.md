# taskhub — 任务完成弹框 + 续跑中枢

把「任务跑完 → 弹框」这套流程，接到 **deepseek-harness（Web）**、**Cursor**、**Claude Code（terminal）**、**GitHub Copilot Chat（VS Code）** 和 **ClawHive（蟹蟹）** 上。

DSH 和 Cursor 停下来等你判断时，弹窗**只展示内容**，不提供选项、也不从弹窗续跑。会话保持停住，回到原来的客户端里继续即可。Claude Code 仍是「输入框 + 继续」并回写到 tmux。

## 它做什么

```
Claude Code / DSH / Cursor / Copilot Chat 完成一轮
        │
        ▼  （Claude/Copilot/Cursor: Stop hook POST / DSH: 轮询 session/list 检测 running→false）
        │
   Safari 弹窗：Markdown 渲染的 agent 回答
        │
        ├─ DSH、Cursor：只展示，不点选。会话停住，回到原客户端继续
        └─ Claude Code：输入框 +「继续」→ tmux send-keys 注入回原 pane
```

一句话：多个 AI 客户端共用一个「任务完成 → 弹框」中枢。DSH 和 Cursor 只展示、然后停住；Claude Code 仍可在弹框里输入并续跑。纯 Node.js 内置模块，**零 npm 依赖**。

## 环境要求

| 依赖 | 版本要求 | 用途 | 安装方式 |
|---|---|---|---|
| macOS | 任一现代版本 | 运行平台（依赖 Safari / tmux / osascript / launchd） | — |
| Node.js | ≥ 18（建议 20+） | 运行中枢与 hook | `brew install node` |
| tmux | 任一版本 | 承载 Claude Code 终端会话，供续跑注入 | `brew install tmux` |
| Claude Code | ≥ 2.1.142（建议最新） | 终端侧 agent 客户端 | `npm i -g @anthropic-ai/claude-code` |
| deepseek-harness (DSH) | Web GUI 任一版本 | Web 侧 agent 客户端 | 自带 |
| GitHub Copilot Chat | VS Code 扩展 | VS Code 侧 agent 客户端 | VS Code 内安装 Copilot Chat 扩展 |

> ⚠️ 目前**仅支持 macOS**（依赖 Safari 弹窗、`tmux`、`osascript`、`launchd`）。

## 安装

```bash
# 1. 克隆仓库
git clone https://github.com/pureluckpeng/taskhub.git
cd taskhub

# 2.（可选）把本机别名写入 shell 配置，方便全局调用
#    把下面的内容追加到 ~/.zshrc，并把 TASKHUB_DIR 指向你的克隆目录
```

本仓库自带四个文件：

| 文件 | 作用 |
|---|---|
| `hub.mjs` | 中枢：HTTP 服务 + HTML 弹窗(md 渲染) + Claude 续跑回写 + DSH 轮询 watcher |
| `claude-stop-reporter.mjs` | `Stop` hook 上报器：读 Claude Code / Copilot Chat 的 transcript，把最后一条回答 POST 给中枢 |
| `cursor-stop-reporter.mjs` | Cursor `stop` hook 上报器：读本轮回答，POST 给中枢做只读展示 |
| `tmux-launch-claude.sh` | 用 tmux 启动 Claude Code，注入 pane id 便于回写 |
| `README.md` / `PROJECT.md` | 使用手册 / 项目完整记录 |

## 快速开始

### 1. 启动中枢

```bash
# A. 手动前台（调试用）
node hub.mjs

# B. 手动后台（日常用）
nohup node hub.mjs > /tmp/taskhub-run.log 2>&1 &

# C. launchd 开机自启（推荐，一次配置常驻）——见下方「开机自启」小节
```

默认监听 `http://127.0.0.1:51660`。

> 中枢会自动探测正在运行的 DSH Web 服务端口；找不到时回落 `http://127.0.0.1:51625`。
> 也可用 `--dsh-url http://127.0.0.1:XXXX` 或环境变量 `TASKHUB_DSH_URL` 显式指定。

### 2. 接 Claude Code

在 `~/.claude/settings.json` 的 `hooks.Stop` 里加一条（保留已有 hook；把路径改成你的克隆目录）：

```json
{
  "hooks": {
    "Stop": [
      { "matcher": "*", "hooks": [
        { "type": "command",
          "command": "node /你的路径/taskhub/claude-stop-reporter.mjs --hook-input stdin" }
      ] }
    ]
  }
}
```

然后**务必用 tmux 启动 Claude Code**（注入需要定位 pane）：

```bash
./tmux-launch-claude.sh              # 新建会话 "claude"，普通模式
./tmux-launch-claude.sh my-session   # 自定义会话名 → 可并行开多个会话
./tmux-launch-claude.sh my-session skip  # 显式以 --dangerously-skip-permissions 启动（慎用）
```

> 默认是**普通模式**（保持权限检查开启）。只有你明确传入 `skip` 参数时才会使用
> `--dangerously-skip-permissions`，这会绕过 Claude Code 的所有权限确认，请自行判断风险。

之后 Claude Code 每轮结束，中枢弹 Safari 窗口（渲染好的 md 回答 + 输入框）；你输入 + 继续，输入被 `tmux send-keys` 写回原 pane。

### 3. 接 DSH（自动，无需额外配置）

中枢启动后自动轮询 `session/list`。两种情况会弹**只读**窗口，都不在弹窗里收集选择，也不调用 `session/prompt` 续跑：

- **等你选择**：会话里出现还没回答的 `ask_user_question`。计时模式读投影 `userQuestions.active`；阻塞模式在 `running` 仍为 true 时读 `session/page` 里没有 `tool/result` 的那次调用。弹窗正文是题干和选项。回到 DSH 里回答。
- **一轮结束**：`running` 从 true 变为 false，且这次停住不是因为上面那个还没回答的选择。弹窗渲染最后一条 `assistant/message`。

### 3.1 接 Cursor

在 `~/.cursor/hooks.json` 的 `hooks.stop` 里加一条（保留已有 hook；路径按本机克隆目录）：

```json
{
  "version": 1,
  "hooks": {
    "afterAgentResponse": [
      {
        "command": "node /你的路径/taskhub/cursor-stop-reporter.mjs"
      }
    ],
    "stop": [
      {
        "command": "node /你的路径/taskhub/cursor-stop-reporter.mjs"
      }
    ]
  }
}
```

同一条脚本挂两个事件：`afterAgentResponse` 只把本轮回答记到本地缓存，不弹窗；`stop` 在一轮结束（`status` 为 `completed` 或 `error`）时，按「hook 里的 `text` → 缓存 → `transcript_path` 最后一条助手正文」取出内容，POST 到中枢。中枢弹出只读窗口。上报器**不**返回 `followup_message`，所以 Cursor 保持停住，不用在弹窗里点选。用户自己按停止（`aborted`）不会弹窗。

> **DSH 侧 API 现在需要认证**：自 DSH 0.1.6-alpha 起，所有 `/api/*` 请求都必须带 `browser-session` 签名 cookie，否则一律返回 `401 unauthorized`。
> 中枢会自动从 harness 的凭证文件（`$DSH_HOME/.credentials.yaml`，记录 `client-connection/browser-session`）读取签名密钥，**自己签发同一枚 cookie**，无需你从浏览器里手动拷贝。
> 如果这个文件读不到或记录缺失，日志会明确打印 `session/list unauthorized`，而不是只刷 `fetch failed`。

### 4. 接 GitHub Copilot Chat（VS Code，自动复用 Stop hook）
Copilot Chat 在 VS Code 里通过 **Claude Code 兼容的 Stop hook 通道**触发上报（与第 2 步共用 `~/.claude/settings.json` 里那条 `Stop` hook，通常无需额外配置）。中枢的 `claude-stop-reporter.mjs` 会同时识别两种 transcript 格式：

- **Claude Code**：`{"message":{"content":[...]}}`
- **GitHub Copilot Chat**：`{"type":"assistant.message","data":{"content":"..."}}`

所以 Copilot Chat 每轮回答完，中枢弹出只读 Safari 窗口渲染它的回答，不从弹窗续跑。

> 提示：Copilot Chat 侧的「回答文本」取自它的 transcript 文件（`.../GitHub.copilot-chat/transcripts/<session>.jsonl`）
> 里最后一条 `assistant.message` 的 `data.content` 字段，与 Claude Code 的 transcript 结构不同——
> 这正是旧版 reporter 对 Copilot 弹「无输出摘要」的原因，现已兼容。

### 5. 接 ClawHive（蟹蟹，自动，notice-only）

ClawHive（`/Applications/ClawHive.app`，com.netease.clawhiveapp）本地跑一个 OpenClaw gateway，状态落在
`~/Library/Application Support/ClawHiveApp/accounts/<acct>/tenants/<tnt>/openclaw/state`。中枢启动后自动轮询
`agents/main/sessions/sessions.json`，检测 `agent:main:clawhive:*` 会话的 `status` 从 `running → done/timeout`
（蟹蟹跑完一轮）就弹一个**只读**弹窗，展示蟹蟹本轮的回答，提醒你「任务完成了，可以继续推进其他工作」。

> ⚠️ ClawHive 目前**只做「任务完成」提醒，不回写续跑**（notice-only）：它不像 DSH 那样暴露 `session.prompt` 这类
> 一等 HTTP 续跑接口（控制面是 WebSocket 协议，且 ClawHive 版未随包 `openclaw` CLI），也拿不到 POPO/App 的
> tmux pane 做注入。想继续，回 ClawHive / POPO 里接着聊即可。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `TASKHUB_PORT` | `51660` | 中枢 HTTP 端口 |
| `TASKHUB_HOST` | `127.0.0.1` | 中枢绑定地址 |
| `TASKHUB_DSH_URL` | 自动探测 / `http://127.0.0.1:51625` | DSH Web 服务的 /api 基地址 |
| `DSH_HOME` | `~/.dsh` | harness home；中枢从这里读 `.credentials.yaml` 里 `client-connection/browser-session` 的签名密钥来签发 API cookie |
| `TASKHUB_WATCH_DSH` | `1` | 是否启用 DSH 会话轮询 watcher（`0` 关闭） |
| `TASKHUB_DSH_POLL_MS` | `1500` | DSH 轮询间隔 |
| `TASKHUB_REDETECT_AFTER_FAILS` | `5` | DSH 探测连续失败多少次后，重新自动探测 DSH 端口 |
| `TASKHUB_REDETECT_BLIND_POLLS` | `20` | 连续多少轮「一台 running 都没有」后，去别的 DSH 实例找活会话并切过去（20 × 1.5s ≈ 30s） |
| `TASKHUB_WATCH_CLAWHIVE` | `1` | 是否启用 ClawHive 完成检测 watcher（`0` 关闭） |
| `TASKHUB_CLAWHIVE_POLL_MS` | `2000` | ClawHive 轮询间隔 |
| `TASKHUB_CLAWHIVE_STATE` | 自动 | ClawHive openclaw state 目录（默认自动探测账户/租户路径） |
| `TASKHUB_URL` | `http://127.0.0.1:51660/report` | Claude hook 上报地址 |
| `TASKHUB_DIALOG_TIMEOUT_MS` | `600000` | 弹窗等待超时（10 分钟） |
| `TASKHUB_BROWSER` | `Safari` | 弹窗用的浏览器 |

## 开机自启（launchd）

一次性配置，之后中枢随登录常驻。把下面 plist 里的 `/你的路径/taskhub/hub.mjs` 改成你的克隆目录后保存到 `~/Library/LaunchAgents/com.taskhub.hub.plist`：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.taskhub.hub</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>/你的路径/taskhub/hub.mjs</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/taskhub-run.log</string>
  <key>StandardErrorPath</key><string>/tmp/taskhub-run.log</string>
</dict>
</plist>
```

加载与卸载：

```bash
launchctl load ~/Library/LaunchAgents/com.taskhub.hub.plist   # 加载自启
launchctl unload ~/Library/LaunchAgents/com.taskhub.hub.plist # 移除自启
```

## 验证

```bash
# 中枢健康检查
curl http://127.0.0.1:51660/health

# 手动触发弹框（source=claude 需要 tmux 里有 pane）
curl -X POST http://127.0.0.1:51660/report \
  -H 'content-type: application/json' \
  -d '{"source":"claude","summary":"# 测试\\n\\n**加粗** 内容","pane":"%0"}'
```

## 已知边界

- DSH 侧用轮询（`session/list`）而非 WebSocket 推流，延迟 ≈ 轮询间隔（默认 1.5s）。
- DSH 端口每次启动随机变化；中枢会在探测连续失败后自动重新探测，但首次弹框可能有几秒延迟（`TASKHUB_REDETECT_AFTER_FAILS` × 轮询间隔）。
- **本机可能同时活着多个 DSH 服务**（早先开的 `dsh web` 没关 + 你正在用的 GUI，甚至含 CodeMaker 那层转发端口）。旧实例照样答得出 `session/list`、787 个会话一条不差，只是全是 `running: false`——它一个进行中的 turn 都不拥有。所以「答得出」不等于「是你在用的那个」。中枢现在按 `running` 数挑实例（并列时留在当前），并在连续 `TASKHUB_REDETECT_BLIND_POLLS` 轮 running 都为 0 时，主动找有活会话的实例切过去。日志分别对应 `N live DSH servers (...); picking X` 与 `base ... is alive but owns no live runs; switching to ...`。症状是「进程和端口都在、`/health` 也 ok，但就是不弹框」。
- DSH 的 `/api/*` 需要 `browser-session` cookie；中枢从 `$DSH_HOME/.credentials.yaml` 自签。若该文件被移动/权限收紧（需当前用户可读）或记录被清，watcher 会打 `session/list unauthorized` 并停止弹框——恢复办法是让 DSH Web 正常打开一次以重建凭证，或显式指定 `DSH_HOME`。
- DSH 的 RPC 端点用斜杠命名（`/api/session/list`、`session/prompt`、`session/page`），参数包在 `payload.args` 里（键名 `_request` / `request`）。**旧版的点号命名 `session.list` 已废弃**，升级 DSH 后须同步本文档描述的契约。
- DSH、Cursor 的弹窗是只读通知：展示本轮内容后会话保持停住，不在弹窗里收集选择，也不从弹窗续跑。
- 弹框是串行的：一次 pop 一个。只读弹窗点「关闭」后才会放行下一个；一直不关则停在当前这个，直到超时（默认 10 分钟）。
- 弹窗用 Safari 打开本地 HTML，`file://` → `http://127.0.0.1` 的 fetch 已加 CORS 支持。
- DSH watcher 当前会 watch 所有会话（含当前对话本身），会反复弹框；如只想 watch 特定会话，见 `hub.mjs` 的 `WATCH_DSH` 逻辑可加白名单。
- Copilot Chat 走 `source=claude` 通道续跑，依赖 `findClaudePane()` 命中一个 tmux pane；若当时无 tmux 会话，回写会失败（弹框本身仍正常）。
- ClawHive 是 **notice-only**：只提醒「任务完成」，不回写续跑（原因见上文「接 ClawHive」小节）。
- `~/bin/cc` 首次在一个"从未被信任过的目录"里启动 Claude Code 时，会自动预授信当前目录（写 `~/.claude.json` 的 `hasTrustDialogAccepted`），跳过 claude 自己的信任确认屏——否则该屏会在聊天输入框出现前先吃掉你打的第一条消息，表现为"第一次会话模型没反应，退出重开又正常"。不想要这个自动预授信，用 `CC_SKIP_AUTOTRUST=1 cc ...`。详见 `PROJECT.md` 踩坑 5.11。
- 仅 macOS 可用。

## 许可

[MIT](./LICENSE)
