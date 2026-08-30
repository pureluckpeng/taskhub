#!/usr/bin/env bash
# tmux-launch-claude.sh — 在 tmux 会话里启动 Claude Code，便于 taskhub 注入续跑。
#
# 用法:
#   ./tmux-launch-claude.sh                 # 新建会话 "claude"，普通模式启动
#   ./tmux-launch-claude.sh my-session      # 用自定义会话名
#   ./tmux-launch-claude.sh my-session skip # 显式以 --dangerously-skip-permissions 启动
#
# 默认使用普通模式（`claude`），保持权限检查开启。
# 仅在明确传入 `skip` 时才会使用 --dangerously-skip-permissions。
#
# 可选环境变量 CLAUDE_TMUX_PANE 会导出给子进程，供 hook 显式定位 pane。

set -euo pipefail

SESSION="${1:-claude}"
MODE="${2:-}"

if ! command -v tmux >/dev/null 2>&1; then
  echo "错误: 未安装 tmux。请先: brew install tmux" >&2
  exit 1
fi

# 默认普通启动；仅当显式传入 `skip` 才跳过权限检查。
if [[ "$MODE" == "skip" ]]; then
  CMD="claude --dangerously-skip-permissions"
else
  CMD="claude"
fi

# 若会话已存在则 attach，否则新建。
if tmux has-session -t "$SESSION" 2>/dev/null; then
  tmux attach-session -t "$SESSION"
else
  tmux new-session -s "$SESSION" -d
  # 在该会话的 pane0 里运行 claude（默认普通模式）。
  tmux send-keys -t "$SESSION:0" "$CMD" Enter
  tmux attach-session -t "$SESSION"
fi
