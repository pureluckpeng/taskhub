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
 *   TASKHUB_URL            hub endpoint (default http://127.0.0.1:51660/report)
 *   CLAUDE_TMUX_PANE       explicit tmux pane; if unset, hub auto-discovers.
 *   TASKHUB_DENY_SESSIONS  (legacy) comma-separated blacklist patterns; any
 *                          match silences the report.
 *
 * Dialog rule (unified): pop ONLY for a real human interactive session.
 * Anything machine-driven — headless `claude -p`, or a plugin subprocess such
 * as claude-smart's reflexio self-learning loop (CLAUDE_SMART_INTERNAL=1) — is
 * silently ignored. No session-name allowlist to maintain.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const HUB = process.env.TASKHUB_URL ?? "http://127.0.0.1:51660/report";
const args = process.argv.slice(2);
const hookInputIdx = args.indexOf("--hook-input");
const stdinIdx = hookInputIdx >= 0 && args[hookInputIdx + 1] === "stdin";

async function readStdin() {
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

/** Normalize a content blob (string | array of {type,text}|string parts) to text. */
function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const b of content) {
      if (typeof b === "string") parts.push(b);
      else if (b?.type === "text" && b?.text) parts.push(b.text);
      else if (b?.text && typeof b.text === "string") parts.push(b.text);
    }
    return parts.join("\n");
  }
  return "";
}

function summarize(hook) {
  // 1) Claude Code Stop hook (v2.1.142+) carries `last_assistant_message` —
  //    the final assistant response text — no transcript parsing needed.
  //    Copilot Chat's Stop hook does NOT carry this field, so this branch is
  //    Claude-Code-only.
  const lastMsg = hook?.last_assistant_message;
  if (typeof lastMsg === "string" && lastMsg.trim()) {
    const short = lastMsg.length > 2400 ? lastMsg.slice(0, 2400) + "\n…(已截断)" : lastMsg;
    return {
      title: "Claude Code 任务完成",
      summary: short,
      sid: hook?.session_id ?? "",
      source: "claude",
    };
  }

  const tp = hook?.transcript_path;
  if (!tp) {
    const sid = hook?.session_id;
    return { title: "Claude Code 任务完成", summary: sid ? `(session ${sid})` : "(无摘要)", sid: sid ?? "", source: "claude" };
  }

  // transcript_path can point to one of two formats:
  //   a) Claude Code transcript:  {"message":{"content":[...text blocks...]}}
  //   b) GitHub Copilot Chat transcript: {"type":"assistant.message","data":{"content":"…"}}
  // Walk the last N lines backwards and collect the newest assistant text
  // from whichever format is present. Backwards walk matters so we stop at
  // the latest assistant answer (not an earlier turn's).
  let source = "claude";
  const texts = [];
  try {
    const lines = readFileSync(tp, "utf8").trim().split("\n");
    for (let i = lines.length - 1; i >= 0 && texts.length === 0; i--) {
      let m;
      try {
        m = JSON.parse(lines[i]);
      } catch {
        continue;
      }

      // (a) Claude Code: message.content
      const cc = m?.message?.content;
      if (cc !== undefined && cc !== null) {
        const t = contentToText(cc).trim();
        if (t) {
          texts.push(t);
          break;
        }
        continue;
      }

      // (b) Copilot Chat: assistant.message with data.content
      if (m?.type === "assistant.message") {
        source = "copilot";
        const t = contentToText(m?.data?.content).trim();
        if (t) {
          texts.push(t);
          break;
        }
        continue;
      }
    }
  } catch (e) {
    console.error("[claude-stop-reporter] transcript read error:", e?.message ?? e);
  }

  const tail = texts.join("\n").trim();
  const short = tail.length > 2400 ? tail.slice(-2400) : tail;
  return {
    title: source === "copilot" ? "Copilot Chat 任务完成" : "Claude Code 任务完成",
    summary: short || "(无输出摘要)",
    sid: hook?.session_id ?? "",
    source, // "claude" | "copilot"
  };
}

// ---------------------------------------------------------------------------
// Unified "should we pop a dialog?" decision.
//
// We pop ONLY for a real human interactive session, and silently ignore
// everything that is a machine-driven background invocation (headless
// `claude -p`, or a plugin/automation subprocess like claude-smart's reflexio
// self-learning loop).
//
// All background markers are collected in ONE place — isBackgroundInvocation()
// — so any future tool's headless signal is added there, never another
// scattered `if` in main(). No session-name allowlist to maintain: a new real
// session (inside tmux, not tagged as internal) is automatically allowed.
// ---------------------------------------------------------------------------

/**
 * claude-smart / reflexio spawns an internal `claude -p` subprocess (its
 * local-LLM provider) tagged CLAUDE_SMART_INTERNAL=1 to extract skills and
 * preferences. That's self-learning, not a user turn.
 */
function isClaudeSmartInternal() {
  return process.env.CLAUDE_SMART_INTERNAL === "1";
}

/**
 * Most reliable signal (mirrored from claude-smart's own internal_call.py):
 * Claude Code stamps CLAUDE_CODE_ENTRYPOINT on every process it spawns.
 *
 *   - Interactive sessions  → "cli", "claude-desktop", "claude-vscode",
 *                             "claude-jetbrains"
 *   - Headless `claude -p` / SDK-driven (plugin backends, reflexio's own
 *     local-LLM provider `claude -p`, claude-mem extraction, …) → "sdk-cli"
 *     or other non-interactive values.
 *
 * When the variable is present and is NOT a known interactive value, it is
 * definitively a background invocation — stronger than the TMUX heuristic
 * below, which headless children can leak into via `setsid` from a tmux pane.
 */
const _INTERACTIVE_ENTRYPOINTS = new Set([
  "cli",
  "claude-desktop",
  "claude-vscode",
  "claude-jetbrains",
]);

function isDefinitivelyBackgroundViaEntrypoint() {
  const ep = process.env.CLAUDE_CODE_ENTRYPOINT;
  if (!ep) return null; // unknown — fall through to the other signals
  return !_INTERACTIVE_ENTRYPOINTS.has(ep);
}

/**
 * True when this Claude process runs inside a tmux session. Interactive Claude
 * Code is launched via tmux-launch-claude.sh and inherits TMUX. Headless
 * `claude -p` (and most other non-interactive tooling) runs WITHOUT tmux.
 *
 * Caveat: a plugin backend spawned from *inside* a tmux session (claude-smart's
 * reflexio backend via `setsid`) can still inherit TMUX even though its
 * `claude -p` child is headless — that leak leaks past this check, which is why
 * the CLAUDE_SMART_INTERNAL marker is also checked in isBackgroundInvocation().
 */
function isInteractiveClaudeSession() {
  return Boolean(process.env.TMUX);
}

/**
 * Unified background detector. Returns true when this Stop event is NOT a
 * human interactive turn and must stay silent.
 *
 * Add any newly-discovered background marker as a new `if` here — this is the
 * single integration point.
 */
function isBackgroundInvocation() {
  // Order matters: most reliable signal first, heuristics as fallback.
  //
  // 1) CLAUDE_CODE_ENTRYPOINT is definitive when present — an interactive
  //    session carries a known interactive value; anything else (e.g.
  //    "sdk-cli" from headless `claude -p`) is a background invocation.
  const viaEntrypoint = isDefinitivelyBackgroundViaEntrypoint();
  if (viaEntrypoint !== null) return viaEntrypoint;

  // 2) Plugin self-learning marker (claude-smart / reflexio).
  if (isClaudeSmartInternal()) return true;

  // 3) TMUX heuristic: a real human session is launched via tmux; a headless
  //    `claude -p` runs without it (may leak TMUX via setsid, hence last).
  if (!isInteractiveClaudeSession()) return true;

  // Not background: a real human interactive turn.
  return false;
}

/** Convert a `*` glob pattern into a RegExp. `*` matches any run of chars. */
function globToRegex(glob) {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`);
}

/** Resolve the tmux session name this process belongs to, or null. */
function currentTmuxSessionName() {
  try {
    if (!process.env.TMUX) return null;
    const r = spawnSync("tmux", ["display-message", "-p", "#{session_name}"], {
      encoding: "utf8",
      timeout: 1500,
    });
    if (r.status !== 0) return null;
    const name = (r.stdout ?? "").trim();
    return name || null;
  } catch {
    return null;
  }
}

/**
 * Legacy deny-rule support (kept for back-compat): an explicit blacklist of
 * sessions to silence, matched against tmux name / session_id / pane / cwd.
 * Independent of the background detector; still honoured if set.
 */
function isBlacklisted(sessionId = "") {
  const raw = process.env.TASKHUB_DENY_SESSIONS ?? "";
  const patterns = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (patterns.length === 0) return false;
  const regexes = patterns.map(globToRegex);
  const sessionName = currentTmuxSessionName();
  const candidates = [
    sessionName,
    sessionId,
    process.env.CLAUDE_TMUX_PANE ?? null,
    process.env.PWD ?? null,
    process.cwd?.() ?? null,
  ].filter(Boolean);
  return candidates.some((c) => regexes.some((re) => re.test(c)));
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

  const { title, summary, sid, source } = summarize(hook);

  // Unified dialog gate (claude-only; copilot is handled separately and the
  // DSH session flows through the DSH watcher, not this hook).
  //
  // Pop a dialog ONLY for a real human session. Silence anything that is a
  // background/headless invocation (headless `claude -p`, claude-smart's
  // reflexio self-learning subprocess, …). Legacy deny rules still win.
  if (source === "claude") {
    if (isBackgroundInvocation()) process.exit(0);
    if (isBlacklisted(sid)) process.exit(0);
  }

  const payload = {
    // Copilot Chat and Claude Code share the Stop-hook channel, but resume
    // routes differently: Claude Code → tmux send-keys, Copilot → `code chat`.
    source,
    title,
    summary,
    pane: source === "claude" ? process.env.CLAUDE_TMUX_PANE : undefined, // optional; copilot doesn't use tmux
    sessionLabel: sid,
  };

  try {
    const res = await fetch(HUB, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      // 3s 超时兜底：hub 短暂不可达时，宁可漏报弹窗也不卡住 Claude 的 spinner。
      signal: AbortSignal.timeout(3000),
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
