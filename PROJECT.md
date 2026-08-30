# taskhub — 跨客户端「任务完成弹框 + 续跑」中枢 · 项目文档

> 本文档是 taskhub 项目的完整记录，覆盖背景动机、架构设计、实现细节、踩坑记录、使用方法与维护要点。

---

## 1. 背景与目标

### 1.1 解决的痛点

用户同时在多个终端开着 **Claude Code**（CLI）和浏览器开着 **deepseek-harness（DSH，Web GUI）**。希望：

> 任何一个客户端把任务跑完时，弹出一个**带结果 + 输入框**的对话框；
> 用户在输入框里写"下一步指令"回车后，**自动回到对应的那个客户端继续执行**。

即一个统一的「任务完成 → 弹框 → 输入 → 续跑」闭环。

### 1.2 目标形态

```
Claude Code (tmux pane) / DSH (Web 会话) 完成一轮
        │
        ▼  （Claude: Stop hook   /  DSH: 中枢轮询 session.list 检测 running→false）
        │
   Safari 弹窗：Markdown 渲染的 agent 回答 + 输入框 + 继续/取消按钮
        │  输入 → 点「继续」(或 ⌘+Enter)
        ▼
   Claude Code → tmux send-keys 注入回原 pane
   DSH        → POST /api/session.prompt 续跑该会话
```

---

## 2. 架构设计

### 2.1 整体拓扑

```
                    ┌───────────────────────────────────────┐
  Claude Code ──────▶  Stop hook (claude-stop-reporter.mjs)  │
  (tmux pane)          POST /report                          │
                    │                        taskhub 中枢     │
  DSH web session ───▶  轮询 session.list (running→false)  ◀─┘
  (浏览器 GUI)         （hub.mjs 内建 watcher）               │
                            │                                 │
                            ▼                                 │
                    生成 HTML + renderMarkdown                │
                    写临时文件 → 用 Safari 打开（前置）          │
                            │                                 │
                            ▼                                 │
                    用户在弹窗输入 → fetch /reply (CORS)       │
                            │                                 │
                            ▼                                 │
                    ┌───────┴───────┐                          │
                    │ 续跑回写        │                          │
        Claude Code ──▶ tmux send-keys 注入回原 pane           │
        DSH        ──▶ POST /api/session.prompt               │
                    └───────────────┘                          │
```

### 2.2 核心设计决策

| 决策点 | 选择 | 理由 |
|---|---|---|
| DSH 续跑通道 | `POST /api/session.prompt` | DSH 一等公民 RPC，干净可靠，无需浏览器注入 |
| DSH 完成检测 | 轮询 `session.list`（`running:true→false`） | `/api/events.host` 是 WebSocket upgrade（426），轮询无依赖、已确认可用 |
| Claude 续跑通道 | `tmux send-keys` 注入 | 普通终端 TTY 隔离，后台进程无法直接写 stdin；tmux 是可靠注入通道 |
| Claude 完成检测 | 原生 `Stop` hook | Claude Code 自带、每轮结束触发 |
| 弹框载体 | Safari + 本地 HTML | `display dialog` 无法渲染 Markdown；HTML 弹窗可渲染 md、有真实输入框 |
| 语言 | 纯 Node 内置模块 | 零 npm 依赖（`node:http`/`node:child_process`/`node:fs`/`node:os`/`node:crypto`） |

---

## 3. 文件清单

| 文件 | 行数 | 作用 |
|---|---|---|
| `hub.mjs` | 630 | 中枢：HTTP 服务 + HTML 弹窗(md 渲染) + 续跑回写 + DSH 轮询 watcher |
| `claude-stop-reporter.mjs` | 115 | Claude Code `Stop` hook：读 `last_assistant_message` → POST /report |
| `tmux-launch-claude.sh` | 38 | 用 tmux + cskip 启动 Claude Code（旧入口） |
| `README.md` | 141 | 使用手册 |
| `PROJECT.md` | — | 本文档 |
| `~/bin/cc`（全局） | — | 一条命令：autostart 中枢 + tmux/cskip 启动 Claude Code + 注入 pane id |
| `~/Library/LaunchAgents/com.taskhub.hub.plist` | — | launchd 开机自启中枢 |

---

## 4. `hub.mjs` 关键实现

### 4.1 模块结构（关键函数）

| 函数 | 职责 |
|---|---|
| `renderMarkdown(md)` / `inlineMd(s)` / `escapeHtml(s)` | 零依赖 Markdown → HTML 渲染器 |
| `dialog({title,message,defaultText})` | 生成 HTML 弹窗、写临时文件、Safari 打开并前置、返回 Promise（等 /reply 回调） |
| `dialogHtml({...})` | 弹窗 HTML 模板（内嵌 CSS + 回复回路 JS） |
| `fetchDshLastAnswer(sessionId)` | 拉 DSH `session.history` 最后一条 `assistant/message` 文本 |
| `resumeDsh({sessionId,text})` | `POST /api/session.prompt` 续跑 DSH 会话 |
| `resumeClaude({pane,text})` | `tmux send-keys` 注入 Claude pane |
| `listTmuxPanes()` / `findClaudePane()` | tmux pane 发现与定位 |
| `handleReport(payload)` | 弹框 → 等待用户输入 → 按 source 回写续跑 |
| `dshSessionList()` / `startDshWatcher()` | DSH 轮询与完成检测 |
| `pendingDialogs` Map + `/reply` 路由 | 弹窗回复回路（CORS） |

### 4.2 Markdown 渲染器（零依赖）

支持：`#~######` 标题、`**加粗**`、`*斜体*`、`` `行内码` ``、``` ``` ``` 围栏代码块、
`-`/`*` 无序列表、`1.` 有序列表、`[链接](url)`、`> 引用`、`---` 分隔线、段落。

实现要点：逐行扫描 + 状态机（`inCode` 追踪代码块、`inList` 追踪列表开闭）。

### 4.3 HTML 弹窗回复回路

- 每个弹窗一个 `randomUUID()` 作为 `id`，写进 `pendingDialogs` Map。
- 弹窗页内 JS：点「继续」→ `fetch("http://127.0.0.1:51660/reply?id=<id>", {text})`。
- 中枢 `/reply` 路由：解析 id → 找到 pending → `resolve(text)`，从而 `dialog()` 的 Promise 完成。
- **CORS**：弹窗页是 `file://`（origin `null`），跨到 `http://127.0.0.1` 需 CORS。中枢加了
  `access-control-allow-origin: *` + `OPTIONS` 预检处理。

### 4.4 DSH 续跑（关键 RPC 合约）

`session.prompt` 的 wire 格式（已在 DSH 源码 `dsh-host-apiproxy` 确认）：

```json
POST /api/session.prompt
{
  "type": "client-request",
  "rpcId": "<uuid>",
  "method": "session.prompt",
  "payload": {
    "sessionId": "...",
    "mode": "queue",
    "content": [{ "type": "text", "text": "下一步指令" }]
  }
}
```

响应信封：`{ result: { ok: true, value: {...} } | { ok: false, error: {...} } }`。

`session.history`（拉最后回答）返回 `events[]`，最后一条 `assistant/message` 的
`data.message.content[]` 中 `type==="text"` 项拼接即 agent 回答。

---

## 5. 踩坑记录（重要，避免重犯）

### 5.0 Claude 回答"无摘要"（核心 bug，已修复）

**现象**：弹框显示"无摘要"/"无输出摘要"，拿不到 agent 回答。

**两个根因**：
1. `claude-stop-reporter.mjs` 里用了 `const fs = require("node:fs")`，但这是 `.mjs`（ESM），`require` 抛 `ReferenceError`，被 catch 吞掉 → 读 transcript 永远失败。
2. 根本不需要读 transcript：Claude Code 2.1.142+ 的 Stop hook input 有 **`last_assistant_message`** 字段，直接就是最后一轮 assistant 的文本。

**修复**：reporter 优先用 `hook.last_assistant_message`，回退才读 transcript；并把 `require` 改成 ESM `import { readFileSync }`。

### 5.1 AppleScript `display dialog` 系列坑（已弃用此方案）

| 坑 | 现象 | 修复 |
|---|---|---|
| 多行脚本用单个 `-e`/stdin | 报 `syntax error: 预期 timeout/transaction` | 每个分句一个 `-e` 参数 |
| `with icon note` + `default button` 组合 | 同上报错 | 去掉 icon；按钮名英文 |
| 中文按钮名 `default button "继续"` | spawn stdin 编码解析异常 | 换英文 `Continue/Cancel` |
| 无法渲染 Markdown | `**加粗**` 原样显示 | 弃用 display dialog，改 HTML 弹窗 |

### 5.2 Safari 弹窗被埋

`open -a Safari <file>` 只在 Safari 里开 tab，不前置。修复：`open` 后**延迟 800ms** 再
`osascript -e 'tell application "Safari" to activate'`，时序竞态消除后才真正置顶。

### 5.3 「点继续没反应」—— CORS

Safari 的 `file://` 页 fetch 到 `http://localhost` 被 CORS 拦截，`/reply` 永远到不了中枢。
修复：`/reply` 加 CORS 头 + `OPTIONS` 预检。

### 5.4 残留进程导致端口冲突（EADDRINUSE）

反复 `pkill -f "node hub.mjs"` 后仍有残留（`pgrep -af` 自匹配 + nohup 子进程）。
修复：用 `pgrep -f` 取精确 pid 逐个 `kill -9`，再确认 `lsof -iTCP:51660` 唯一监听者。

### 5.5 DSH `/api/events.host` 返回 426

该 SSE 推流实际是 WebSocket upgrade carrier，普通 GET 返回 `426 Upgrade Required`。
修复：放弃推流，改用 `session.list` 轮询（1.5s 间隔）。

### 5.6 `hub.mjs` import 即触发 listen

`import('./hub.mjs')` 会执行顶层 `server.listen()`，测试时与运行中的 hub 端口冲突。
教训：测试内部函数要独立复刻逻辑，别 import 整个模块。

---

## 6. 使用方法

### 6.1 日常一条命令

```bash
cc                  # 自动拉起中枢 + tmux/cskip 启动 Claude Code
cc my-session       # 自定义会话名
cc my-session plain # 普通启动（不用 --dangerously-skip-permissions）
```

新开终端生效（或 `source ~/.zshrc`）。

### 6.2 中枢管理（launchd）

```bash
launchctl list | grep taskhub                    # 看状态
launchctl stop  com.taskhub.hub                  # 停
launchctl start com.taskhub.hub                  # 起
launchctl unload ~/Library/LaunchAgents/com.taskhub.hub.plist  # 移除自启
```

### 6.3 验证

```bash
curl http://127.0.0.1:51660/health               # 健康检查
# 手动触发弹框：
curl -X POST http://127.0.0.1:51660/report -H 'content-type: application/json' \
  -d '{"source":"claude","summary":"# 标题\n\n**加粗**","pane":"%0"}'
```

---

## 7. 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `TASKHUB_PORT` | `51660` | 中枢 HTTP 端口 |
| `TASKHUB_DSH_URL` | `http://127.0.0.1:51625` | DSH /api 基地址 |
| `TASKHUB_WATCH_DSH` | `1` | DSH watcher 开关 |
| `TASKHUB_DSH_POLL_MS` | `1500` | DSH 轮询间隔 |
| `TASKHUB_URL` | `http://127.0.0.1:51660/report` | Claude hook 上报地址 |
| `TASKHUB_DIALOG_TIMEOUT_MS` | `600000` | 弹窗等待超时 |

---

## 8. 已知边界与后续可改进

- [ ] **DSH watcher 白名单**：当前 watch 所有会话，会连"当前对话本身"也触发弹框。应加排除/白名单逻辑。
- [x] **多会话并行**：已支持——`cc <不同会话名>` 开多会话，每个 pane 注入唯一 `CLAUDE_TMUX_PANE`，续跑精确定位回本 pane（已验证隔离）。
- [ ] **弹窗串行**：一次只弹一个，等用户点掉。可改为队列化异步。
- [ ] **launchd 环境变量**：launchd 起的中枢读不到 shell 里的 env，如需非默认配置要在 plist 里写 `EnvironmentVariables`。
- [ ] **跨平台**：目前 macOS 专属（Safari/tmux/osascript/launchd）。

---

## 9. 多会话机制（pane↔会话映射）

- `cc` 新建会话时，先 `tmux list-panes -t <session> -F '#{pane_id}'` 取全局唯一 pane id（如 `%0`/`%1`/`%3`）。
- 在 pane 里 `export CLAUDE_TMUX_PANE='<全局id>'` 再启动 claude；claude 及其 Stop hook 子进程继承此环境。
- reporter 读 `process.env.CLAUDE_TMUX_PANE` 上报 pane；中枢 `tmux send-keys -t '<全局id>'` 注入回正确 pane。
- 全局 pane id 跨 tmux session 唯一，故多会话互不串扰（已实测 `%0`→回复A、`%1`→回复B 隔离正确）。

---

## 9. 关键文件绝对路径速查

```
项目目录       <你的克隆目录>/taskhub/
中枢源码       .../taskhub/hub.mjs
Claude hook    .../taskhub/claude-stop-reporter.mjs
启动脚本       .../taskhub/tmux-launch-claude.sh
文档           .../taskhub/README.md（本文档为 PROJECT.md）
launchd plist  ~/Library/LaunchAgents/com.taskhub.hub.plist
中枢日志       /tmp/taskhub-run.log
```
