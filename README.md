# taskhub — 任务完成弹框 + 续跑中枢

把「任务跑完 → 弹框（Markdown 渲染 + 输入框）→ 你输入 → 继续」这套流程，接到 **deepseek-harness（Web）** 和 **Claude Code（terminal）** 两个客户端上。

## 它做什么

```
Claude Code (tmux pane) / DSH (Web 会话) 完成一轮
        │
        ▼  （Claude: Stop hook POST / DSH: 中枢轮询 session.list 检测 running→false）
        │
   Safari 弹窗：Markdown 渲染的 agent 回答 + 输入框 + 继续/取消按钮
        │  你输入 → 点「继续」(或 ⌘+Enter)
        ▼
  按来源回写续跑：
    Claude Code → tmux send-keys 注入回原 pane
    DSH        → POST /api/session.prompt 续跑该会话
```

一句话：它在多个 AI 客户端之间搭了一个统一的「任务完成 → 弹框 → 输入 → 续跑」闭环，纯 Node.js 内置模块实现，**零 npm 依赖**。

## 环境要求

| 依赖 | 版本要求 | 用途 | 安装方式 |
|---|---|---|---|
| macOS | 任一现代版本 | 运行平台（依赖 Safari / tmux / osascript / launchd） | — |
| Node.js | ≥ 18（建议 20+） | 运行中枢与 hook | `brew install node` |
| tmux | 任一版本 | 承载 Claude Code 终端会话，供续跑注入 | `brew install tmux` |
| Claude Code | ≥ 2.1.142（建议最新） | 终端侧 agent 客户端 | `npm i -g @anthropic-ai/claude-code` |
| deepseek-harness (DSH) | Web GUI 任一版本 | Web 侧 agent 客户端 | 自带 |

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
| `hub.mjs` | 中枢：HTTP 服务 + HTML 弹窗(md 渲染) + 续跑回写 + DSH 轮询 watcher |
| `claude-stop-reporter.mjs` | Claude Code `Stop` hook：把结果 POST 给中枢 |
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

中枢启动后自动轮询 `session.list`，检测到会话从 `running` 变 `false`（一轮跑完）就弹框；你输入后走 `session.prompt` 续跑，并把最后一条 `assistant/message` 的文本渲染进弹框。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `TASKHUB_PORT` | `51660` | 中枢 HTTP 端口 |
| `TASKHUB_HOST` | `127.0.0.1` | 中枢绑定地址 |
| `TASKHUB_DSH_URL` | 自动探测 / `http://127.0.0.1:51625` | DSH Web 服务的 /api 基地址 |
| `TASKHUB_WATCH_DSH` | `1` | 是否启用 DSH 会话轮询 watcher（`0` 关闭） |
| `TASKHUB_DSH_POLL_MS` | `1500` | DSH 轮询间隔 |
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

- DSH 侧用轮询（`session.list`）而非 WebSocket 推流，延迟 ≈ 轮询间隔（默认 1.5s）。
- 弹框是串行的：一次 pop 一个，等用户点掉才处理下一个。
- 弹窗用 Safari 打开本地 HTML，`file://` → `http://127.0.0.1` 的 fetch 已加 CORS 支持。
- DSH watcher 当前会 watch 所有会话（含当前对话本身），会反复弹框；如只想 watch 特定会话，见 `hub.mjs` 的 `WATCH_DSH` 逻辑可加白名单。
- 仅 macOS 可用。

## 许可

[MIT](./LICENSE)
