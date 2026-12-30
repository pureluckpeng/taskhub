# taskhub — 跨客户端「任务完成弹框 + 续跑」中枢 · 项目文档

> 本文档是 taskhub 项目的完整记录，覆盖背景动机、架构设计、实现细节、踩坑记录、使用方法与维护要点。

---

## 1. 背景与目标

### 1.1 解决的痛点

用户同时在多个终端开着 **Claude Code**（CLI）、浏览器开着 **deepseek-harness（DSH，Web GUI）**、VS Code 里用着 **GitHub Copilot Chat**。希望：

> 任何一个客户端把任务跑完时，弹出一个**带结果 + 输入框**的对话框；
> 用户在输入框里写"下一步指令"回车后，**自动回到对应的那个客户端继续执行**。

即一个统一的「任务完成 → 弹框 → 输入 → 续跑」闭环。

### 1.2 目标形态

```
Claude Code (tmux pane) / DSH (Web 会话) / Copilot Chat (VS Code) 完成一轮
        │
        ▼  （Claude/Copilot: Stop hook   /  DSH: 中枢轮询 session.list 检测 running→false）
        │
   Safari 弹窗：Markdown 渲染的 agent 回答 + 输入框 + 继续/取消按钮
        │  输入 → 点「继续」(或 ⌘+Enter)
        ▼
   Claude Code  → tmux send-keys 注入回原 pane
   Copilot Chat → 走 Claude Code 的 Stop hook 通道（tmux send-keys）
   DSH          → POST /api/session.prompt 续跑该会话
```

---

## 2. 架构设计

### 2.1 整体拓扑

```
                    ┌───────────────────────────────────────┐
  Claude Code ──────▶  Stop hook (claude-stop-reporter.mjs)  │
  (tmux pane)          POST /report                          │
  Copilot Chat ──────▶  Stop hook（复用 Claude Code hook 通道）│
  (VS Code)             POST /report                         │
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
        Copilot Chat ─▶ tmux send-keys（同 Claude 通道）        │
        DSH        ──▶ POST /api/session.prompt               │
                    └───────────────┘                          │
```

### 2.2 核心设计决策

| 决策点 | 选择 | 理由 |
|---|---|---|
| DSH 续跑通道 | `POST /api/session/prompt`（+ browser-session cookie） | DSH 一等公民 RPC，干净可靠，无需浏览器注入 |
| DSH 完成检测 | 轮询 `session/list`（`running:true→false`） | `/api/events.host` 是 WebSocket upgrade（426），轮询无依赖、已确认可用 |
| Claude 续跑通道 | `tmux send-keys` 注入 | 普通终端 TTY 隔离，后台进程无法直接写 stdin；tmux 是可靠注入通道 |
| Claude 完成检测 | 原生 `Stop` hook | Claude Code 自带、每轮结束触发 |
| Copilot Chat 接入 | 复用 Claude Code 的 `Stop` hook 通道 | Copilot Chat 通过 Claude Code 兼容 hook 触发同一个 reporter，无需单独代码 |
| Copilot transcript 兼容 | 同时解析 `message.content` 与 `assistant.message`+`data.content` | 两种客户端 transcript 格式不同，统一识别避免「无输出摘要」 |
| DSH 端口自适应 | 连续探测失败后重新 auto-detect | DSH GUI 每次启动端口随机，启动时探测一次会过期（详见踩坑 5.8） |
| 弹框载体 | Safari + 本地 HTML | `display dialog` 无法渲染 Markdown；HTML 弹窗可渲染 md、有真实输入框 |
| 语言 | 纯 Node 内置模块 | 零 npm 依赖（`node:http`/`node:child_process`/`node:fs`/`node:os`/`node:crypto`） |

---

## 3. 文件清单

| 文件 | 行数 | 作用 |
|---|---|---|
| `hub.mjs` | 630 | 中枢：HTTP 服务 + HTML 弹窗(md 渲染) + 续跑回写 + DSH 轮询 watcher |
| `claude-stop-reporter.mjs` | 115 | `Stop` hook 上报器：读 `last_assistant_message` / 解析 Claude 或 Copilot transcript → POST /report |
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

### 4.4 DSH RPC 合约（认证 + 端点 + 参数）

DSH 升级后这一层变了三处，hub 必须同时满足：**(a)** 每个 `/api/*` 请求带 `browser-session` cookie；
**(b)** 端点用斜杠命名；**(c)** 参数包在 `payload.args` 里，键名沿用描述符的形参名。

**（a）认证 cookie**（源码：`@deepseek-ai/dsh-client-connection` 的 `BrowserAuth`）：

```
name  = "dsh-auth-" + base64url(sha256(authority))      // authority = "host:port"
value = "v1." + base64url(JSON{version:1, authority, issuedAt, expiresAt})
              + "." + base64url(hmacSha256(secret, body))
```

签名密钥是**持久**的，落在 `$DSH_HOME/.credentials.yaml` 的
`records["client-connection/browser-session"].payload.secret`。hub 直接读它自签 cookie，
和浏览器交换 `?token=` 启动令牌后拿到的那枚完全等价（cookie 与 authority 绑定，
所以必须按当前 DSH 端口现签，不能开机签一次）。

**（b）（c）端点与信封**（均在 DSH 源码 `dsh-api-remotes` 描述符中确认）：

```json
POST /api/session/list                        POST /api/session/prompt
{ "type": "client-request",                   { "type": "client-request",
  "rpcId": "<uuid>",                            "rpcId": "<uuid>",
  "method": "session/list",                     "method": "session/prompt",
  "payload": { "args": {                        "payload": { "args": {
    "_request": {}                                "request": {
  } } }                                             "requestId": "<uuid>",
                                                    "sessionId": "...",
                                                    "mode": "queue",
                                                    "content": [{ "type": "text", "text": "下一步指令" }],
                                                    "clientTimeZone": "Asia/Shanghai"
                                                  }
                                                } } }
```

```json
POST /api/session/page
{ "type": "client-request", "rpcId": "<uuid>", "method": "session/page",
  "payload": { "args": { "request": {
    "address": { "kind": "session", "sessionId": "..." },
    "throughSeq": 621, "maxMessages": 20
  } } } }
```

响应信封仍是 `{ result: { ok: true, value: {...} } | { ok: false, error: {...} } }`。

要点：

| 用途 | 端点 | `payload.args` 键 | 关键输入 |
|---|---|---|---|
| 会话列表 / 完成检测 | `session/list` | `_request` | `{ cursor? }` |
| 拉最后回答 | `session/page` | `request` | `{ address:{kind:"session",sessionId}, throughSeq, maxMessages }` |
| 续跑 | `session/prompt` | `request` | `{ requestId, sessionId, mode, content, clientTimeZone? }` |

- `throughSeq` 取自 `session/list` 每项的 `projections.asOfSeq`；hub 在检测到
  `running→false` 的那一刻把该值一并传给 `session/page`，避免多拉一次列表。
- `session/page` 的 `records[].event` 里最后一条 `assistant/message` 的
  `data.message.content[]` 中 `type==="text"` 项拼接即 agent 回答。hub 会**向前跳过空文本**的
  `assistant/message`（流式占位），取最近一条真正有内容的回答。
- 认证失败时端点是 `401` + 纯文本 `unauthorized`；路由不存在是 `404` + `not found`；
  参数形状不对是 `200` + `gateway/arguments-invalid`。三者可据此快速区分故障层。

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

### 5.7 Copilot Chat 弹「无输出摘要」（核心 bug，已修复）

**现象**：VS Code 的 GitHub Copilot Chat 回答完能弹框，但正文是 `(无输出摘要)`，像空白。

**根因**：Copilot Chat 通过 Claude Code 兼容的 Stop hook 触发 `claude-stop-reporter.mjs`，`transcript_path`
指向的是 Copilot 的 transcript（`.../GitHub.copilot-chat/transcripts/<session>.jsonl`），其 JSONL 事件格式是
`{"type":"assistant.message","data":{"content":"字符串"}}`，而 reporter 只解析 Claude Code 的
`{"message":{"content":[...]}}` 结构，导致 `tail` 永远为空、落到 `(无输出摘要)` 兜底。

**修复**：`summarize()` 向后遍历最后几行 JSONL，同时识别两种格式——Claude 的 `message.content` 与
Copilot 的 `type==="assistant.message"` + `data.content`；并新增 `contentToText()` 统一处理字符串/数组内容。
检测到 Copilot 来源时标题改为「Copilot Chat 任务完成」。

### 5.8 DSH 端口随机变化导致 watcher 静默不弹框（已修复）

**现象**：DSH Web GUI 重启后换了随机端口，hub 仍用启动时探测到的旧端口轮询，一直 `session.list failed:
fetch failed`，回答完不再弹框。

**根因**：`DSH_URL` 是 `const`，只在 hub 启动那一刻 `autoDetectDshUrl()` 一次；DSH 端口变化后不会更新。

**修复**：`DSH_URL` 改 `let`；watcher 在连续 `TASKHUB_REDETECT_AFTER_FAILS`(默认 5) 次探测失败后，自动重新
`autoDetectDshUrl()` 并更新端口，自愈恢复弹框。

### 5.9 DSH API 加了认证围栏，hub 全线 401（核心 bug，已修复）

**现象**：hub 活着（`/health` 正常），但日志无限刷
`[hub][dsh-watch] session.list failed: fetch failed`，随后
`no live DSH port found`，任务跑完再也不弹框；`/health` 里 `dshUrl` 停在回落值 `51625`。

**排查**：`lsof` 显示 DSH Web GUI 实际在 `62025`；直接 `curl POST /api/session.list` 返回纯文本
`unauthorized`。也就是说：**不是端口探测失败，是 API 拒绝未认证请求**——而
`autoDetectDshUrl()` 的探针恰好把「不是 DSH」和「是 DSH 但没通过认证」都当成 `false`，
于是它也「找不到」端口，回落默认值，形成死循环；日志里的 `fetch failed` 掩盖了真实的 401。

**根因**：DSH 0.1.6-alpha 起给 Host API 加了 **browser-session 认证**：`/api/*` 必须携带
Web GUI 用启动令牌换来的签名 cookie（`dsh-auth-<hash>`，HMAC-SHA256 签名），否则
`401 unauthorized`（源码 `@deepseek-ai/dsh-client-connection` 的 `requestRejection`）。
hub 用的是裸 `fetch`，没有任何 cookie。

**修复**：新增 DSH 认证层——从 `$DSH_HOME/.credentials.yaml` 的
`client-connection/browser-session` 记录读出持久签名密钥，按当前 DSH `host:port` 现签同款
cookie 并附在每个 `/api/*` 请求上（见 4.4）。同时把探针改为三态
（`ok` / `auth` / `null`），让「是 DSH 但认证失败」单独报错并提示去查凭证文件，
不再伪装成「找不到端口」；收到 401 时清掉密钥缓存以便下一轮重读。

### 5.10 DSH RPC 端点改名成斜杠 + 参数包进 `args`（已修复）

**现象**：修好认证后，`/api/session.list` 不再 401，而是 **`404 not found`**。

**根因**：DSH 把 typert RPC 端点从点号命名改成 `<namespace>/<method>` 路径段，参数也从平铺
改成统一包一层 `payload.args`（键名为描述符形参名）：

| 旧 | 新 |
|---|---|
| `POST /api/session.list`，`payload:{sessionId,...}` | `POST /api/session/list`，`payload:{args:{_request:{...}}}` |
| `POST /api/session.prompt`，`payload:{sessionId,mode,content}` | `POST /api/session/prompt`，`payload:{args:{request:{requestId,sessionId,mode,content}}}` |
| `POST /api/session.history` → `value.events[]` | `POST /api/session/page`，`payload:{args:{request:{address,throughSeq,maxMessages}}}` → `value.records[].event` |

`session/page` 额外需要 `throughSeq` 游标，取自 `session/list` 的 `projections.asOfSeq`。

**修复**：hub 全部改走斜杠端点 + `args` 信封；新增 `dshRpcCall(baseUrl, endpoint, args)`
统一封装（认证头 + 信封 + 超时），`isDshPort` / `dshSessionList` / `fetchDshLastAnswer` /
`resumeDsh` 都复用它。排查时可用「401=认证 / 404=路由 / `gateway/arguments-invalid`=参数形状」
三分法一层层定位。

### 5.11 `cc` 第一次起会话，第一条消息模型没反应（已修复）

**现象**：新 tmux server（或新 tmux 会话）里第一次用 `cc` 启动 Claude Code 后，立刻打字
发消息，模型完全不回复；退出这个 tmux 会话、重新 `cc` 一次，对话就正常了——很像
"首次会话失效，第二次才生效"。

**排查**：用 `tmux capture-pane` 逐帧截取 `cc` 启动瞬间的终端画面，发现 claude 启动后
先短暂显示了一屏交互式的信任确认：

```
Quick safety check: Is this a project you created or one you trust?
❯ 1. Yes, I trust this folder
  2. No, exit
Enter to confirm · Esc to cancel
```

这一屏在真正的聊天输入框出现**之前**就已经在吃键盘输入了（只认 `1`/`2`/`Enter`/`Esc`）。
`cc` 用 `tmux send-keys "$CMD" Enter` 启动 claude 后立刻 `tmux attach-session`，用户看到
的终端本身就在刷新重绘，肉眼分不清这是"信任确认屏"还是"聊天界面"；这一刻打字发的第
一条消息，实际上打在了信任确认屏上——首字符把光标从选项 1 移开或触发菜单交互，其余
字符全部被这一屏吞掉，最后一个 Enter 只是把「1. Yes, 信任本目录」确认掉，消息文本从未
进到 claude 的聊天输入框，模型自然不会回复。退出重来为什么就好了？不是因为状态被修
好——此时 `~/.claude.json` 里该目录的 `hasTrustDialogAccepted` 其实仍是 `false`，下次
照样会弹；只是用户这次已经见过这个信任确认屏，会先按 Enter 点掉它再单独打字，消息才
真正落进聊天框。换句话说，第一次 `cc` 不是"坏了"，是被这个一次性信任门槛 + tmux 无提示
刷新一起钉住了，表现得像卡死/没响应。

**根因**：Claude Code 对任何"从未被信任过的目录"启动交互式会话时都会先弹这个信任确认，
状态记在 `~/.claude.json` 的 `projects[<realpath 目录>].hasTrustDialogAccepted`；`cc`
在把命令 `send-keys` 进 pane 之后没有等待、没有检测这一屏、也没有替用户点掉它，就直接
`attach` 交给用户，于是第一条消息有很大概率撞上这个窗口。

**修复**：`cc` 在起 claude 之前新增一步——直接把当前工作目录在 `~/.claude.json` 里的
`hasTrustDialogAccepted` 置为 `true`（等价于用户手动点过一次"1. Yes, I trust this
folder"）。`cc` 默认本来就用 `--dangerously-skip-permissions`（绕过全部工具权限确认），
信任确认只是比它更轻的子集，预置它不扩大 `cc`已经默许的权限范围。原子写入（写临时文件
再 `os.replace`），读取/解析失败时打印警告但不中断启动（claude 会照常弹出信任屏，只是
退回未修复前的行为）。想保留这道确认可用 `CC_SKIP_AUTOTRUST=1 cc ...` 关掉这一步。
用真实的冷 tmux server + 立即发消息复现并验证：修复前第一条消息必丢，模型不回复；
修复后同样的冷启动路径，第一条消息被正确接收并得到回复。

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
| `DSH_HOME` | `~/.dsh` | harness home；hub 从这里读 `.credentials.yaml` 的 `client-connection/browser-session` 密钥签发 API cookie |
| `TASKHUB_WATCH_DSH` | `1` | DSH watcher 开关 |
| `TASKHUB_DSH_POLL_MS` | `1500` | DSH 轮询间隔 |
| `TASKHUB_REDETECT_AFTER_FAILS` | `5` | DSH 探测连续失败多少次后重新 auto-detect 端口 |
| `TASKHUB_URL` | `http://127.0.0.1:51660/report` | Claude hook 上报地址 |
| `TASKHUB_DIALOG_TIMEOUT_MS` | `600000` | 弹窗等待超时 |

---

## 8. 已知边界与后续可改进

- [ ] **DSH watcher 白名单**：当前 watch 所有会话，会连"当前对话本身"也触发弹框。应加排除/白名单逻辑。
- [x] **DSH 认证与端点契约**：已支持——从 `$DSH_HOME/.credentials.yaml` 自签 `browser-session` cookie，走斜杠端点 + `args` 信封（见 4.4 / 踩坑 5.9、5.10）。**DSH 再升级此层可能再变，是首要排故障点**。
- [x] **多会话并行**：已支持——`cc <不同会话名>` 开多会话，每个 pane 注入唯一 `CLAUDE_TMUX_PANE`，续跑精确定位回本 pane（已验证隔离）。
- [x] **多端接入**：已支持三端——Claude Code / DSH / GitHub Copilot Chat（Copilot 复用 Stop hook 通道 + transcript 格式兼容）。
- [ ] **Copilot 续跑定位**：Copilot Chat 走 `source=claude` + `findClaudePane()` 兜底，无 tmux 会话时回写会失败（弹框本身正常）；可考虑给 Copilot 单独的回写通道。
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
