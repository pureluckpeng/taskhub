#!/usr/bin/env node
/**
 * taskhub — a tiny local "turn-complete → dialog → resume" hub.
 *
 * Bridges two agent surfaces over one dialog box:
 *   - deepseek-harness (web GUI): resume via POST /api/session.prompt
 *   - Claude Code (terminal, in tmux): resume via `tmux send-keys`
 *
 * Flow for every reported "turn complete":
 *   1. A hook (Claude `Stop` hook, or a DSH-side reporter) POSTs a JSON
 *      report to /report.
 *   2. This server pops a native macOS dialog (osascript `display dialog`)
 *      showing the result summary and an input field.
 *   3. Your input, on Enter, is routed back:
 *        source=dsh    → POST /api/session.prompt
 *        source=claude → tmux send-keys into the originating pane
 *
 * Zero runtime npm dependencies — Node built-ins only.
 *
 * Usage:
 *   node hub.mjs [--port N] [--dsh-url http://127.0.0.1:51625]
 */

import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function parseArgv() {
  const args = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--port" && argv[i + 1]) { args.port = argv[i + 1]; i++; }
    else if (a.startsWith("--port=")) { args.port = a.slice("--port=".length); }
    else if (a === "--dsh-url" && argv[i + 1]) { args.dshUrl = argv[i + 1]; i++; }
    else if (a.startsWith("--dsh-url=")) { args.dshUrl = a.slice("--dsh-url=".length); }
  }
  return args;
}

const _argv = parseArgv();

const PORT = Number(_argv.port ?? process.env.TASKHUB_PORT ?? 51660);
const HOST = process.env.TASKHUB_HOST ?? "127.0.0.1";

// --- DSH URL resolution ----------------------------------------------------
// Priority: argv --dsh-url  >  env TASKHUB_DSH_URL  >  auto-detect  >  default.
// The DSH web GUI binds a random local port on each launch (historically 51625,
// now frequently another port), so a hard-coded default goes stale and the
// watcher silently stops popping dialogs ("fetch failed" spam). Auto-detect
// finds the live DSH port by scanning LISTEN ports and probing session.list.
// ---------------------------------------------------------------------------

/** Return the LISTEN TCP ports bound to loopback by any process. */
function loopbackListenPorts() {
  try {
    const out = spawnSync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8", timeout: 3000 }).stdout ?? "";
    const ports = new Set();
    for (const line of out.split("\n")) {
      // Lines for loopback listeners look like:  ... TCP 127.0.0.1:52195 (LISTEN)
      const m = line.match(/TCP\s+(?:127\.0\.0\.1|localhost|\*):(\d+)\s+\(LISTEN\)/);
      if (m) ports.add(Number(m[1]));
    }
    return [...ports];
  } catch {
    return [];
  }
}

/** Probe a port to see whether it is the DSH web server. */
async function isDshPort(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/session.list`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "client-request", rpcId: randomUUID(), method: "session.list", payload: {} }),
      signal: AbortSignal.timeout(1500),
    });
    const data = await res.json().catch(() => ({}));
    return data?.type === "server-response" && data?.result?.ok === true;
  } catch {
    return false;
  }
}

/** Find the live DSH web server port, or null when none is reachable. */
async function autoDetectDshUrl() {
  const ports = loopbackListenPorts();
  // Probe a modest concurrency; DSH responds fast on the local loopback.
  const results = await Promise.all(ports.map(async (p) => ((await isDshPort(p)) ? p : null)));
  const hit = results.find((p) => p !== null);
  return hit ? `http://127.0.0.1:${hit}` : null;
}

const DSH_URL =
  _argv.dshUrl ??
  process.env.TASKHUB_DSH_URL ??
  (await autoDetectDshUrl()) ??
  "http://127.0.0.1:51625";

// ---------------------------------------------------------------------------
// Dialog helpers (macOS)
// ---------------------------------------------------------------------------

/**
 * Pop a native dialog with an editable text field. Resolves to the trimmed
 * user text, or null when cancelled. `message` is the body (result summary),
 * `title` is the dialog title, `defaultText` seeds the input field.
 */
// ---------------------------------------------------------------------------
// Minimal Markdown → HTML renderer (zero dependencies). Covers what agent
// answers actually emit: headings, bold/italic, inline code, fenced code
// blocks, unordered/ordered lists, links, blockquotes, and paragraphs.
// ---------------------------------------------------------------------------

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function inlineMd(s) {
  return s
    .replace(/`([^`]+)`/g, (_, c) => `<code>${escapeHtml(c)}</code>`)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/_([^_]+)_/g, "<em>$1</em>")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank">$1</a>');
}

function renderMarkdown(md) {
  const lines = String(md ?? "").split("\n");
  const out = [];
  let inCode = false;
  let codeBuf = [];
  let inList = null; // 'ul' | 'ol'

  const closeList = () => {
    if (inList === "ul") out.push("</ul>");
    if (inList === "ol") out.push("</ol>");
    inList = null;
  };

  const flush = (html) => {
    closeList();
    out.push(html);
  };

  // Parse a GFM table header row into cells (strip leading/trailing pipes).
  const splitRow = (line) =>
    line
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim());

  const isTableSep = (line) => /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/.test(line);

  let i = 0;
  while (i < lines.length) {
    const raw = lines[i];
    const line = raw.replace(/\r$/, "");

    // Fenced code block
    if (/^```/.test(line)) {
      if (!inCode) {
        closeList();
        inCode = true;
        codeBuf = [];
      } else {
        out.push(`<pre><code>${escapeHtml(codeBuf.join("\n"))}</code></pre>`);
        inCode = false;
        codeBuf = [];
      }
      i++;
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      i++;
      continue;
    }

    // Blank line → paragraph break
    if (line.trim() === "") {
      closeList();
      i++;
      continue;
    }

    // Table: a header row immediately followed by a |---| separator row.
    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1].replace(/\r$/, ""))) {
      closeList();
      const header = splitRow(line);
      const bodyRows = [];
      let j = i + 2;
      while (j < lines.length && lines[j].trim() !== "" && lines[j].includes("|") && !/^#{1,6}\s/.test(lines[j])) {
        bodyRows.push(splitRow(lines[j]));
        j++;
      }
      // Left-align is determined by the separator row (not used for now; render
      // uniform simple table). Build the HTML.
      let html = "<table><thead><tr>";
      for (const c of header) html += `<th>${inlineMd(c)}</th>`;
      html += "</tr></thead><tbody>";
      for (const row of bodyRows) {
        html += "<tr>";
        for (let k = 0; k < header.length; k++) {
          html += `<td>${inlineMd(row[k] ?? "")}</td>`;
        }
        html += "</tr>";
      }
      html += "</tbody></table>";
      out.push(html);
      i = j;
      continue;
    }

    // Headings
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      const lvl = Math.min(h[1].length, 6);
      flush(`<h${lvl}>${inlineMd(h[2])}</h${lvl}>`);
      i++;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      flush(`<blockquote>${inlineMd(line.replace(/^>\s?/, ""))}</blockquote>`);
      i++;
      continue;
    }

    // Unordered list
    const ul = line.match(/^[-*+]\s+(.*)$/);
    if (ul) {
      if (inList !== "ul") {
        closeList();
        out.push("<ul>");
        inList = "ul";
      }
      out.push(`<li>${inlineMd(ul[1])}</li>`);
      i++;
      continue;
    }

    // Ordered list
    const ol = line.match(/^\d+[.)]\s+(.*)$/);
    if (ol) {
      if (inList !== "ol") {
        closeList();
        out.push("<ol>");
        inList = "ol";
      }
      out.push(`<li>${inlineMd(ol[1])}</li>`);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^---+$/.test(line.trim())) {
      flush("<hr>");
      i++;
      continue;
    }

    // Paragraph / plain line
    closeList();
    out.push(`<p>${inlineMd(line)}</p>`);
    i++;
  }

  if (inCode) out.push(`<pre><code>${escapeHtml(codeBuf.join("\n"))}</code></pre>`);
  closeList();
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// HTML dialog (renders Markdown, has a real input box + buttons)
// ---------------------------------------------------------------------------

/** In-flight dialogs awaiting their reply, keyed by request id. */
const pendingDialogs = new Map(); // id -> { resolve, timer }

const DIALOG_BROWSER = process.env.TASKHUB_BROWSER ?? "Safari";

/**
 * Pop an HTML dialog: a self-contained page rendering `message` as Markdown,
 * with a textarea for the reply and "继续"/"取消" buttons. The page POSTs the
 * reply back to /reply?id=<id>; dialog() resolves with the user's text.
 */
function dialog({ title, message, defaultText = "" }) {
  return new Promise((resolve) => {
    const id = randomUUID();
    const html = dialogHtml({ id, title, message, defaultText });
    const file = join(tmpdir(), `taskhub-dialog-${id}.html`);
    writeFileSync(file, html, "utf8");

    // Resolve guard: if the user never interacts, time out safely.
    const timer = setTimeout(() => {
      pendingDialogs.delete(id);
      resolve(null);
    }, Number(process.env.TASKHUB_DIALOG_TIMEOUT_MS ?? 600000)); // 10 min

    pendingDialogs.set(id, { resolve, timer });

    // Open in Safari and force it frontmost. `open -a Safari <file>` silently
    // tabs-behind; do a deliberate two-phase: open, then (after a short delay
    // for Safari to materialize the window) activate it so it lands on top.
    const opener = spawn("open", ["-a", "Safari", file], { stdio: "ignore" });
    opener.on("error", () => {
      spawn("open", [file], { stdio: "ignore" });
    });
    setTimeout(() => {
      const act = spawn("osascript", ["-e", 'tell application "Safari" to activate'], { stdio: "ignore" });
      act.unref();
    }, 800);
  });
}

function dialogHtml({ id, title, message, defaultText }) {
  const body = renderMarkdown(message);
  return `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: -apple-system, "PingFang SC", "Segoe UI", sans-serif; margin: 0; padding: 0; background: transparent; }
  .card { max-width: 720px; margin: 40px auto; background: #fff; border: 1px solid #e2e2e2; border-radius: 12px; box-shadow: 0 8px 40px rgba(0,0,0,.12); padding: 28px 32px; }
  h1,h2,h3,h4,h5,h6 { margin: .6em 0 .3em; line-height: 1.3; }
  code { background: #f1f1f1; padding: .1em .35em; border-radius: 4px; font-family: ui-monospace, Menlo, monospace; font-size: .9em; }
  pre { background: #1e1e1e; color: #e6e6e6; padding: 14px 16px; border-radius: 8px; overflow: auto; }
  pre code { background: none; color: inherit; padding: 0; }
  blockquote { border-left: 3px solid #ccc; margin: .5em 0; padding: .2em 1em; color: #555; }
  table { border-collapse: collapse; margin: .8em 0; width: 100%; }
  th, td { border: 1px solid #d0d7de; padding: 6px 12px; text-align: left; font-size: 14px; }
  th { background: #f6f8fa; font-weight: 600; }
  tr:nth-child(even) td { background: #fafbfc; }
  a { color: #0969da; }
  hr { border: none; border-top: 1px solid #e2e2e2; margin: 1em 0; }
  .content { max-height: 52vh; overflow: auto; margin-bottom: 20px; }
  label { display: block; font-weight: 600; margin-bottom: 6px; }
  textarea { width: 100%; box-sizing: border-box; min-height: 72px; font-family: inherit; font-size: 14px; padding: 10px; border: 1px solid #ccc; border-radius: 8px; resize: vertical; }
  .buttons { margin-top: 14px; display: flex; gap: 10px; justify-content: flex-end; }
  button { padding: 8px 18px; border-radius: 8px; border: 1px solid #ccc; background: #f6f8fa; font-size: 14px; cursor: pointer; }
  button.primary { background: #0969da; color: #fff; border-color: #0969da; }
  button:hover { filter: brightness(.96); }
</style>
</head>
<body>
<div class="card">
  <h2 style="margin-top:0">${escapeHtml(title)}</h2>
  <div class="content">${body}</div>
  <label for="reply">下一步指令：</label>
  <textarea id="reply" placeholder="输入下一步，点「继续」">${escapeHtml(defaultText)}</textarea>
  <div class="buttons">
    <button id="cancel">取消</button>
    <button id="ok" class="primary">继续</button>
  </div>
</div>
<script>
  const id = ${JSON.stringify(id)};
  function reply(text) {
    fetch("http://127.0.0.1:${PORT}/reply?id=" + encodeURIComponent(id), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text })
    }).catch(() => {}).finally(() => window.close());
  }
  document.getElementById("ok").onclick = () => reply(document.getElementById("reply").value.trim());
  document.getElementById("cancel").onclick = () => { window.close(); };
  document.getElementById("reply").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      document.getElementById("ok").click();
    }
  });
  document.getElementById("reply").focus();
</script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Notification helpers (fallback / no-input quick notify)
// ---------------------------------------------------------------------------
function notify(title, message) {
  const esc = (s) => String(s ?? "").replaceAll('"', '\\"').replaceAll("\\", "\\\\");
  const script = `display notification "${esc(message)}" with title "${esc(title)}" sound name "Glass"`;
  spawn("osascript", ["-e", script], { stdio: "ignore" });
}

// ---------------------------------------------------------------------------
// Resume backends
// ---------------------------------------------------------------------------

/** Resume a DSH session via the first-class RPC. Returns {ok, detail}. */
/** Pull the last assistant/message text from a DSH session's history — this is
 *  the agent's most recent answer, shown in the dialog so the user knows what
 *  already happened before typing the next step. */
async function fetchDshLastAnswer(sessionId, maxChars = 2400) {
  try {
    const res = await fetch(`${DSH_URL}/api/session.history`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "client-request",
        rpcId: randomUUID(),
        method: "session.history",
        payload: { sessionId, maxMessages: 4 },
      }),
    });
    const data = await res.json().catch(() => ({}));
    const events = data?.result?.value?.events ?? [];
    // Walk backwards to the last assistant/message, then gather its text parts.
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]?.event ?? events[i];
      if (ev?.type !== "assistant/message") continue;
      const msg = ev?.data?.message;
      const content = Array.isArray(msg?.content) ? msg.content : [];
      const texts = content
        .filter((b) => b?.type === "text" && typeof b.text === "string")
        .map((b) => b.text);
      if (texts.length === 0) return "(无文本回答)";
      let joined = texts.join("\n").trim();
      if (joined.length > maxChars) joined = joined.slice(0, maxChars) + "\n…(已截断)";
      return joined;
    }
    return null; // no assistant message found
  } catch (e) {
    return null;
  }
}

async function resumeDsh({ sessionId, text }) {
  const body = {
    type: "client-request",
    rpcId: randomUUID(),
    method: "session.prompt",
    payload: {
      sessionId,
      mode: "queue",
      content: [{ type: "text", text }],
    },
  };
  try {
    const res = await fetch(`${DSH_URL}/api/session.prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    // server-response envelope: { result: { ok, value | error } }
    if (!res.ok || data.result?.ok === false) {
      const err = data.result?.error ?? data;
      return { ok: false, detail: `HTTP ${res.status}: ${JSON.stringify(err)}` };
    }
    return { ok: true, detail: JSON.stringify(data.result?.value ?? data.result ?? {}) };
  } catch (e) {
    return { ok: false, detail: String(e?.message ?? e) };
  }
}

/** Resume a Claude Code session by injecting text+Enter into its tmux pane. */
function resumeClaude({ pane, text }) {
  if (!pane) return { ok: false, detail: "no tmux pane assigned to this report" };
  // send-keys (NOT -l) so Enter and other control chars are interpreted as
  // key presses. Multi-line text: each line is a literal paste; a single
  // trailing Enter submits. We send text literal with -l, then a real Enter.
  // (We keep -l for the text body to avoid tmux re-parsing special chars like
  // semicolons, then append a genuine Enter key press separately.)
  const sendLiteral = spawnSync("tmux", ["send-keys", "-t", pane, "-l", "--", text], { encoding: "utf8" });
  const sendEnter = spawnSync("tmux", ["send-keys", "-t", pane, "Enter"], { encoding: "utf8" });
  if (sendLiteral.status !== 0) {
    const err = (sendLiteral.stderr || sendLiteral.stdout || "unknown").toString().trim();
    return { ok: false, detail: `tmux send-keys text failed: ${err}` };
  }
  if (sendEnter.status !== 0) {
    const err = (sendEnter.stderr || sendEnter.stdout || "unknown").toString().trim();
    return { ok: false, detail: `tmux send-keys Enter failed: ${err}` };
  }
  return { ok: true, detail: `injected into tmux pane ${pane}` };
}

// ---------------------------------------------------------------------------
// tmux pane discovery (for Claude Code reports without an explicit pane)
// ---------------------------------------------------------------------------

/** List tmux panes as [{paneId, session, cmd, title, pid}]. */
function listTmuxPanes() {
  // NOTE: tmux's -F format does NOT interpret `\t` as a tab (it yields empty
  // output). Use `|` as a delimiter — unlikely to appear in pane titles.
  const r = spawnSync(
    "tmux",
    ["list-panes", "-a", "-F", "#{pane_id}|#{session_name}|#{pane_current_command}|#{pane_title}|#{pane_pid}"],
    { encoding: "utf8" }
  );
  if (r.status !== 0) return [];
  return r.stdout.split("\n").filter(Boolean).map((line) => {
    const [paneId, session, cmd, title, pid] = line.split("|");
    return { paneId, session, cmd, title, pid };
  });
}

/** Heuristic: find the pane most likely running `claude`. */
function findClaudePane() {
  const panes = listTmuxPanes();
  // Prefer a pane whose current command is claude; then any pane whose title
  // mentions claude.
  const cmdHit = panes.find((p) => /claude/i.test(p.cmd));
  if (cmdHit) return cmdHit.paneId;
  const titleHit = panes.find((p) => /claude/i.test(p.title));
  if (titleHit) return titleHit.paneId;
  // Fallback: the most recently active pane in the most recent session.
  return panes.length ? panes[panes.length - 1].paneId : null;
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 5_000_000) req.destroy();
    });
    req.on("end", () => resolve(data));
    req.on("error", () => resolve(null));
  });
}

async function handleReport(payload) {
  const {
    source, // "dsh" | "claude"
    title = "任务完成",
    summary = "", // result summary to show in the dialog
    sessionId, // dsh: session id
    pane, // claude: tmux pane id (optional; auto-discovered if omitted)
    defaultText = "",
  } = payload ?? {};

  if (source !== "dsh" && source !== "claude") {
    return { ok: false, detail: "report needs a `source` of 'dsh' or 'claude'" };
  }

  // Pop the dialog and block until the user answers.
  const text = await dialog({
    title,
    message: summary || "(无结果摘要)",
    defaultText,
  });

  if (text === null) {
    return { ok: false, detail: "cancelled by user" };
  }

  let result;
  if (source === "dsh") {
    if (!sessionId) return { ok: false, detail: "dsh report needs sessionId" };
    result = await resumeDsh({ sessionId, text });
  } else {
    result = resumeClaude({ pane: pane ?? findClaudePane(), text });
  }

  if (result.ok) {
    notify("已继续", `消息已发回 ${source === "dsh" ? "DeepSeek Harness" : "Claude Code"} 会话`);
  } else {
    notify("继续失败", result.detail);
  }
  return result;
}

const server = createServer(async (req, res) => {
  const send = (code, obj, extraHeaders = {}) => {
    res.writeHead(code, { "content-type": "application/json", ...extraHeaders });
    res.end(JSON.stringify(obj));
  };

  // CORS: the dialog page is served from file:// (origin "null"), so its
  // fetch back to http://127.0.0.1 needs permissive CORS + preflight handling.
  const corsHeaders = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
  };
  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders);
    return res.end();
  }

  if (req.method === "GET" && req.url === "/health") {
    return send(200, { ok: true, dshUrl: DSH_URL, tmuxPanes: listTmuxPanes() });
  }

  if (req.method === "POST" && req.url.startsWith("/reply")) {
    const q = new URL(req.url, `http://${HOST}`).searchParams;
    const id = q.get("id");
    const raw = await readBody(req);
    let text = "";
    try {
      text = (JSON.parse(raw || "{}").text ?? "").trim();
    } catch {}
    const pending = pendingDialogs.get(id);
    if (pending) {
      clearTimeout(pending.timer);
      pendingDialogs.delete(id);
      // Reply must be non-empty to count; empty is treated as cancel.
      pending.resolve(text === "" ? null : text);
    }
    return send(200, { ok: true }, corsHeaders);
  }

  if (req.method === "POST" && req.url === "/report") {
    const raw = await readBody(req);
    if (raw === null) return send(413, { ok: false, error: "body too large" });
    let payload;
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      return send(400, { ok: false, error: "invalid JSON" });
    }
    // Don't hold the HTTP request open for the whole dialog: acknowledge
    // receipt first, then run the dialog+resume out of band.
    send(202, { ok: true, accepted: true });
    try {
      const r = await handleReport(payload);
      console.log("[hub] resume result:", JSON.stringify(r));
    } catch (e) {
      console.error("[hub] handleReport error:", e);
    }
    return;
  }

  return send(404, { ok: false, error: "not found" });
});

// ---------------------------------------------------------------------------
// DSH watcher: poll session.list on an interval and pop the dialog whenever a
// session transitions running:true → running:false (a turn finished). Resume
// it via session.prompt when the user replies. Polling is used because the
// /api/events.host stream is a WebSocket-upgrade carrier (426), not a plain SSE
// GET — polling session.list is the dependency-free, confirmed-working path.
// ---------------------------------------------------------------------------

const WATCH_DSH = process.env.TASKHUB_WATCH_DSH !== "0"; // default on
const DSH_POLL_MS = Number(process.env.TASKHUB_DSH_POLL_MS ?? 1500);
const watchedRunning = new Map(); // sessionId -> true while running
let bootstrapped = false;

/** Fetch the current session list (returns array of {sessionId, running, title}). */
async function dshSessionList() {
  try {
    const res = await fetch(`${DSH_URL}/api/session.list`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "client-request", rpcId: randomUUID(), method: "session.list", payload: {} }),
    });
    const data = await res.json().catch(() => ({}));
    const items = data?.result?.value?.items ?? [];
    return items.map((it) => ({
      sessionId: it?.sessionId,
      running: it?.running === true,
      title: it?.projections?.values?.title ?? it?.projections?.values?.sessionListMetadata ?? undefined,
    })).filter((it) => it.sessionId);
  } catch (e) {
    console.error(`[hub][dsh-watch] session.list failed: ${e?.message ?? e}`);
    return null;
  }
}

async function startDshWatcher() {
  console.log(`[hub][dsh-watch] polling session.list every ${DSH_POLL_MS}ms`);
  while (true) {
    const items = await dshSessionList();
    if (items === null) {
      // Transient failure — back off and retry.
      await new Promise((r) => setTimeout(r, DSH_POLL_MS * 2));
      continue;
    }

    const seen = new Map(items.map((it) => [it.sessionId, it]));
    const allIds = new Set(seen.keys());

    if (!bootstrapped) {
      // First poll: record current state, do NOT pop dialogs for anything
      // already settled. Only establish the baseline.
      for (const [id, it] of seen) watchedRunning.set(id, it.running);
      bootstrapped = true;
      console.log(`[hub][dsh-watch] baseline: ${seen.size} sessions (${[...seen.values()].filter((i) => i.running).length} running)`);
      await new Promise((r) => setTimeout(r, DSH_POLL_MS));
      continue;
    }

    // Detect transitions and new sessions.
    for (const [id, it] of seen) {
      const wasRunning = watchedRunning.get(id) === true;
      if (!watchedRunning.has(id)) {
        // New session appeared; record state. A brand-new running session is
        // not "finished", so just baseline it.
        watchedRunning.set(id, it.running);
        continue;
      }
      // Finished transition.
      if (wasRunning && !it.running) {
        watchedRunning.set(id, false);
        if (WATCH_DSH) {
          console.log(`[hub][dsh-watch] session ${id} turn finished`);
          try {
            const answer = await fetchDshLastAnswer(id);
            const summary =
              answer && answer !== "(无文本回答)"
                ? `【Agent 回答】\n${answer}\n\n—— 请在输入框写下一步指令，点 Continue 继续。`
                : `会话 ${id} 本轮已结束。输入下一步指令，Continue 继续。`;
            const r = await handleReport({
              source: "dsh",
              title: "DeepSeek Harness 任务完成",
              summary,
              sessionId: id,
            });
            console.log("[hub][dsh-watch] resume result:", JSON.stringify(r));
          } catch (e) {
            console.error("[hub][dsh-watch] resume error:", e);
          }
        }
      } else {
        watchedRunning.set(id, it.running);
      }
    }

    // Tidy: drop sessions that vanished.
    for (const id of watchedRunning.keys()) if (!allIds.has(id)) watchedRunning.delete(id);

    await new Promise((r) => setTimeout(r, DSH_POLL_MS));
  }
}

server.listen(PORT, HOST, () => {
  console.log(`[hub] taskhub listening on http://${HOST}:${PORT}`);
  const dshSrc = _argv.dshUrl ? "argv" : process.env.TASKHUB_DSH_URL ? "env" : DSH_URL === "http://127.0.0.1:51625" ? "default (auto-detect FAILED)" : "auto-detected";
  console.log(`[hub] DSH RPC base: ${DSH_URL} (${dshSrc})`);
  console.log(`[hub] tmux available: ${listTmuxPanes().length ? listTmuxPanes().length + " panes" : "no (tmux not running / no panes)"}`);
  if (WATCH_DSH) {
    startDshWatcher();
  } else {
    console.log("[hub] DSH watcher disabled (TASKHUB_WATCH_DSH=0)");
  }
});

export { handleReport, dialog, notify, resumeDsh, resumeClaude, findClaudePane, listTmuxPanes, fetchDshLastAnswer };
