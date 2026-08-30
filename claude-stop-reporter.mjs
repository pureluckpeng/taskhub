#!/usr/bin/env node
/**
 * claude-stop-reporter.mjs — Claude Code `Stop` hook.
 *
 * Reads the hook input JSON on stdin (Claude Code's Stop hook gives the
 * session transcript), extracts a compact result summary, and POSTs it to the
 * taskhub so the user gets a "turn complete" dialog.
 *
 * Wire into ~/.claude/settings.json under hooks.Stop:
 *   { "matcher": "*", "hooks": [{ "type": "command",
 *       "command": "node /path/to/taskhub/claude-stop-reporter.mjs --hook-input stdin" }] }
 *
 * Env vars (optional):
 *   TASKHUB_URL   hub endpoint (default http://127.0.0.1:51660/report)
 *   CLAUDE_TMUX_PANE  explicit tmux pane; if unset, hub auto-discovers.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const HUB = process.env.TASKHUB_URL ?? "http://127.0.0.1:51660/report";
const args = process.argv.slice(2);
const hookInputIdx = args.indexOf("--hook-input");
const stdinIdx = hookInputIdx >= 0 && args[hookInputIdx + 1] === "stdin";

async function readStdin() {
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

function summarize(hook) {
  // Claude Code Stop hook input (v2.1.142+) carries `last_assistant_message`
  // — the final assistant response text — so we don't need to parse the
  // transcript at all. Fall back to transcript_path tail parsing if absent.
  const lastMsg = hook?.last_assistant_message;
  if (typeof lastMsg === "string" && lastMsg.trim()) {
    const short = lastMsg.length > 2400 ? lastMsg.slice(0, 2400) + "\n…(已截断)" : lastMsg;
    return {
      title: "Claude Code 任务完成",
      summary: short,
      sid: hook?.session_id ?? "",
    };
  }

  const tp = hook?.transcript_path;
  if (!tp) {
    const sid = hook?.session_id;
    return { title: "Claude Code 任务完成", summary: sid ? `(session ${sid})` : "(无摘要)", sid: sid ?? "" };
  }
  let tail = "";
  try {
    const lines = readFileSync(tp, "utf8").trim().split("\n");
    const last = lines.slice(-6);
    const texts = [];
    for (const ln of last) {
      try {
        const m = JSON.parse(ln);
        const inner = m.message?.content;
        if (typeof inner === "string") texts.push(inner);
        else if (Array.isArray(inner)) {
          for (const b of inner) if (b?.type === "text" && b.text) texts.push(b.text);
        }
      } catch {}
    }
    tail = texts.join("\n").trim();
  } catch (e) {
    console.error("[claude-stop-reporter] transcript read error:", e?.message ?? e);
    tail = "";
  }
  const short = tail.length > 2400 ? tail.slice(-2400) : tail;
  return {
    title: "Claude Code 任务完成",
    summary: short || "(无输出摘要)",
    sid: hook?.session_id ?? "",
  };
}

async function main() {
  let hook = {};
  if (stdinIdx) {
    try {
      hook = JSON.parse((await readStdin()) || "{}");
    } catch {
      hook = {};
    }
  }
  // If not using --hook-input stdin, nothing to parse — still report.
  const { title, summary, sid } = summarize(hook);

  const payload = {
    source: "claude",
    title,
    summary,
    pane: process.env.CLAUDE_TMUX_PANE, // optional
    sessionLabel: sid,
  };

  try {
    const res = await fetch(HUB, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    // 202 = accepted; any 2xx is fine. This must exit 0 so it never blocks Claude.
    const ok = res.status >= 200 && res.status < 300;
    if (!ok) process.stderr.write(`[claude-stop-reporter] hub returned ${res.status}\n`);
  } catch (e) {
    // Never fail the user's session because the reporter/hub is down.
    process.stderr.write(`[claude-stop-reporter] hub unreachable: ${e?.message ?? e}\n`);
  }
  process.exit(0);
}

main();
