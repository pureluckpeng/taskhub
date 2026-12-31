#!/usr/bin/env node
/**
 * taskhub — a tiny local "turn-complete → dialog → resume" hub.
 *
 * Bridges agent surfaces over one dialog box:
 *   - deepseek-harness (web GUI): show the answer and leave the session waiting
 *   - Cursor: show the answer and leave the agent waiting
 *   - Claude Code (terminal, in tmux): resume via `tmux send-keys`
 *
 * Flow for every reported "turn complete":
 *   1. A hook (Claude `Stop` hook, or a DSH-side reporter) POSTs a JSON
 *      report to /report.
 *   2. This server pops a native macOS dialog (osascript `display dialog`)
 *      showing the result summary and an input field.
 *   3. What happens next depends on the source:
 *        source=dsh / cursor → show the content only; the client stays waiting
 *        source=claude       → tmux send-keys into the originating pane
 *
 * Zero runtime npm dependencies — Node built-ins only.
 *
 * Usage:
 *   node hub.mjs [--port N] [--dsh-url http://127.0.0.1:51625]
 */

import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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

// ---------------------------------------------------------------------------
// DSH API authentication (browser-session cookie)
// ---------------------------------------------------------------------------
// Since DSH 0.1.6-alpha the Host API is fenced: every /api/* request must carry
// the browser-session cookie the Web GUI mints after its `?token=` launch-token
// exchange. A bare fetch (what this hub used to do) gets a bare 401
// `unauthorized`, which is exactly what made the watcher spam
// `session.list failed: fetch failed` and stop popping dialogs.
//
// The signing secret is durable — it lives in the harness home's credentials
// file as the `client-connection/browser-session` record — so a local helper
// can mint byte-for-byte the same cookie the browser holds, instead of trying
// to scrape it out of Safari. Format (from @deepseek-ai/dsh-client-connection):
//
//   name  = "dsh-auth-" + base64url(sha256(authority))
//   value = "v1." + base64url(JSON{version,authority,issuedAt,expiresAt})
//                 + "." + base64url(hmacSha256(secret, body))
//
// The cookie is authority-bound (name and signed audience both derive from
// `host:port`), so it must be minted per DSH base URL, not once at boot — the
// GUI binds a fresh random port on every launch.
// ---------------------------------------------------------------------------

const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), ".dsh");

function b64url(buf) {
  return Buffer.from(buf).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function b64urlDecode(s) {
  const padded = s.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (s.length % 4)) % 4);
  return Buffer.from(padded, "base64");
}

/** Cached decoded signing secret; `undefined` = not read yet, `null` = unavailable. */
let _dshSecret;

/** Read + cache the browser-session signing secret from the harness credentials. */
function dshSigningSecret() {
  if (_dshSecret !== undefined) return _dshSecret;
  _dshSecret = null;
  for (const file of [join(DSH_HOME, ".credentials.yaml"), join(DSH_HOME, "credentials.yaml")]) {
    if (!existsSync(file)) continue;
    try {
      const text = readFileSync(file, "utf8");
      const m = text.match(/client-connection\/browser-session:[\s\S]*?secret:\s*["']?([A-Za-z0-9_-]+)["']?/);
      if (m) {
        _dshSecret = b64urlDecode(m[1]);
        break;
      }
    } catch {
      /* unreadable/malformed — fall through and report no secret */
    }
  }
  return _dshSecret;
}

/** Drop the cached secret so the next call re-reads it (used after a 401). */
function dshForgetSecret() {
  _dshSecret = undefined;
}

/** Mint the browser-session `Cookie` header value for one DSH authority. */
function dshCookieHeader(authority) {
  const secret = dshSigningSecret();
  if (!secret) return null;
  const name = "dsh-auth-" + b64url(createHash("sha256").update(authority).digest());
  const issuedAt = Date.now();
  const payload = { version: 1, authority, issuedAt, expiresAt: issuedAt + 7 * 24 * 3600 * 1000 };
  const body = b64url(Buffer.from(JSON.stringify(payload), "utf8"));
  const sig = b64url(createHmac("sha256", secret).update(body).digest());
  return `${name}=v1.${body}.${sig}`;
}

/**
 * POST one typert RPC envelope to a DSH base URL.
 *
 * Wire contract (current DSH): the endpoint is a `<namespace>/<method>` path
 * segment — `/api/session/list`, NOT the old `/api/session.list` — and every
 * parameter travels inside a single `args` object keyed by the descriptor's
 * parameter name (`_request` for session/list, `request` for session/prompt and
 * session/page).
 *
 * @returns {{ status: number, data: any }} — `data` is the parsed envelope, or
 *   `{}` when the body was not JSON.
 */
async function dshRpcCall(baseUrl, endpoint, args, timeoutMs = 5000) {
  const authority = new URL(baseUrl).host;
  const headers = { "content-type": "application/json" };
  const cookie = dshCookieHeader(authority);
  if (cookie) headers.cookie = cookie;
  const res = await fetch(`${baseUrl}/api/${endpoint}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ type: "client-request", rpcId: randomUUID(), method: endpoint, payload: { args } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

// --- DSH URL resolution ----------------------------------------------------
// Priority: argv --dsh-url  >  env TASKHUB_DSH_URL  >  auto-detect  >  default.
// The DSH web GUI binds a random local port on each launch (historically 51625,
// now frequently another port), so a hard-coded default goes stale and the
// watcher silently stops popping dialogs ("fetch failed" spam). Auto-detect
// finds the live DSH port by scanning LISTEN ports and probing session/list.
// ---------------------------------------------------------------------------

/** Return the LISTEN TCP ports bound to loopback by DSH node processes only (avoids blind-probing Python/bun/unrelated services like 3083 superagent-board). */
function loopbackListenPorts() {
  try {
    const psOut = spawnSync("ps", ["-ax", "-o", "pid=,args="], { encoding: "utf8", timeout: 3000 }).stdout ?? "";
    const dshPids = new Set();
    for (const line of psOut.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(.*)$/);
      if (!m) continue;
      const [, pid, cmd] = m;
      if (Number(pid) === process.pid) continue;
      if (/(?:^|\/)dsh(?:\s|$)/.test(cmd)) dshPids.add(pid);
    }
    const out = spawnSync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8", timeout: 3000 }).stdout ?? "";
    const ports = new Set();
    for (const line of out.split("\n")) {
      // Lines for loopback listeners look like: node 15770 user 24u IPv4 ... TCP 127.0.0.1:3082 (LISTEN)
      const cols = line.trim().split(/\s+/);
      const pid = cols[1];
      if (dshPids.size > 0 ? !dshPids.has(pid) : !/^node$/i.test(cols[0] ?? "")) continue;
      const m = line.match(/TCP\s+(?:127\.0\.0\.1|localhost|\*):(\d+)\s+\(LISTEN\)/);
      if (m) {
        const port = Number(m[1]);
        if (port !== PORT) ports.add(port);
      }
    }
    return [...ports];
  } catch {
    return [];
  }
}

/**
 * Probe a port to see whether it is the DSH web server.
 * @returns {"ok" | "auth" | null} — "ok" when the API answered with a success
 *   envelope, "auth" when it is DSH but our cookie was rejected (a real
 *   misconfiguration worth surfacing, not just "not this port"), else null.
 */
async function isDshPort(port) {
  try {
    const { status, data } = await dshRpcCall(`http://127.0.0.1:${port}`, "session/list", { _request: {} }, 1500);
    if (data?.type === "server-response" && data?.result?.ok === true) return "ok";
    if (status === 401 || status === 403) return "auth";
    return null;
  } catch {
    return null;
  }
}

/** Count sessions currently `running` on one DSH base; -1 when unreachable. */
async function dshRunningCount(baseUrl) {
  try {
    const { data } = await dshRpcCall(baseUrl, "session/list", { _request: {} }, 2500);
    if (data?.result?.ok !== true) return -1;
    const items = data.result.value?.items ?? [];
    return items.filter((it) => it?.running === true).length;
  } catch {
    return -1;
  }
}

/**
 * Find the live DSH web server port, or null when none is reachable.
 *
 * 同时可能活着不止一个 DSH 服务：你早些时候开过、没关掉的 `dsh web`，和你此刻
 * 正在用的那个 GUI。它们读同一份磁盘上的会话列表，所以「能答 session/list」根本
 * 区分不出谁是谁——那个早就没人用的实例照样回 200，787 个会话一条不差，只是每条
 * 都是 `running: false`，因为它一个进行中的 turn 都不拥有。真正可靠的判据只有运行
 * 态：在可达的 DSH 端口里挑 `running` 最多的那个（并列时留在当前 URL，否则取先探到
 * 的）。只按端口顺序取第一个，正是 watcher 盯着死实例一声不响的原因。
 */
async function autoDetectDshUrl(preferUrl = null) {
  const ports = loopbackListenPorts();
  // Probe a modest concurrency; DSH responds fast on the local loopback.
  const results = await Promise.all(ports.map((p) => isDshPort(p)));
  const okPorts = ports.filter((_, i) => results[i] === "ok").sort((a, b) => a - b);
  if (okPorts.length > 0) {
    if (okPorts.length === 1) return `http://127.0.0.1:${okPorts[0]}`;
    const scored = await Promise.all(
      okPorts.map(async (p) => {
        const url = `http://127.0.0.1:${p}`;
        return { url, running: await dshRunningCount(url) };
      }),
    );
    const live = scored.filter((s) => s.running > 0);
    if (live.length > 0) {
      const best = live.reduce((a, b) => (b.running > a.running ? b : a));
      const preferScore = preferUrl ? live.find((s) => s.url === preferUrl)?.running : undefined;
      const chosen = preferScore === best.running ? preferUrl : best.url;
      console.log(
        `[hub][dsh] ${okPorts.length} live DSH servers (${scored
          .map((s) => `${new URL(s.url).port}:${s.running < 0 ? "?" : s.running} running`)
          .join(", ")}); picking ${new URL(chosen).port}`,
      );
      return chosen;
    }
    // 谁都没在跑：别乱跳，留在已经在盯的活端口上。
    return preferUrl && scored.some((s) => s.url === preferUrl) ? preferUrl : scored[0].url;
  }
  // DSH found, but authentication failed: point at it anyway so the watcher
  // reports one clear auth error instead of an endless port hunt.
  const auth = results.findIndex((r) => r === "auth");
  if (auth !== -1) {
    console.error(`[hub][dsh] port ${ports[auth]} is a DSH server but it rejected the browser-session cookie`);
    console.error(`[hub][dsh] expected the signing secret in ${join(DSH_HOME, ".credentials.yaml")} (record client-connection/browser-session)`);
    return `http://127.0.0.1:${ports[auth]}`;
  }
  return null;
}

// `let` (not `const`): the DSH GUI binds a fresh random port on each launch,
// so the base URL can go stale mid-run. The watcher re-runs auto-detect and
// reassigns this when it detects the current base has died (see startDshWatcher).
let DSH_URL =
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
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function sanitizeHref(url) {
  const trimmed = String(url ?? "").trim();
  if (/^(?:https?:|mailto:|file:|#|\/)/i.test(trimmed)) return escapeHtml(trimmed);
  return "#";
}

/**
 * Render inline Markdown safely:
 *   1. Extract inline code spans FIRST into placeholders so underscores,
 *      asterisks, brackets, and HTML inside `code` are never touched.
 *   2. Escape raw HTML in non-code text so `<T>`, `a < b`, etc. survive.
 *   3. Protect backslash escapes (e.g. `\_`, `\*`, `\``) into placeholders.
 *   4. Extract Markdown links `[label](url)` before emphasis so underscores
 *      inside URLs are never turned into `<em>`.
 *   5. Apply GFM/CommonMark-safe emphasis: `_` and `__` never trigger inside
 *      word characters (so `snake_case`, `CODEMAKER_AIGW_APP_ID`, `__init__`,
 *      `07_平台_基建` stay intact).
 */
function inlineMd(s) {
  const tokens = [];
  const stash = (html) => {
    const idx = tokens.length;
    tokens.push(html);
    return `\uE000T${idx}\uE001`;
  };

  // 1. Inline code spans (double-backtick first, then single-backtick)
  let text = String(s ?? "")
    .replace(/``([\s\S]+?)``/g, (_, c) => stash(`<code>${escapeHtml(c.trim())}</code>`))
    .replace(/`([^`]+)`/g, (_, c) => stash(`<code>${escapeHtml(c)}</code>`));

  // 2. Escape raw HTML in non-code prose
  text = escapeHtml(text);

  // 3. Backslash escapes for common Markdown punctuation
  text = text.replace(/\\([\\`*_{}\[\]()#+\-.!|~])/g, (_, ch) => stash(ch));

  // 4. Markdown links [label](url) — protect URL from emphasis passes
  const applyEmphasis = (str) =>
    str
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(?<![\p{L}\p{N}_])__([^\s_](?:[^_]*?[^\s_])?)__(?![\p{L}\p{N}_])/gu, (m, inner) =>
        /^[A-Za-z][A-Za-z0-9]*$/.test(inner) ? m : `<strong>${inner}</strong>`,
      )
      .replace(/~~([^~]+)~~/g, "<del>$1</del>")
      .replace(/\*([^\s*](?:[^*]*?[^\s*])?)\*/g, "<em>$1</em>")
      .replace(/(?<![\p{L}\p{N}_])_([^\s_](?:[^_]*?[^\s_])?)_(?![\p{L}\p{N}_])/gu, "<em>$1</em>");

  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
    const renderedLabel = applyEmphasis(label);
    return stash(`<a href="${sanitizeHref(url)}" target="_blank" rel="noopener noreferrer">${renderedLabel}</a>`);
  });

  // 5. Emphasis on remaining text
  text = applyEmphasis(text);

  // 6. Restore stashed placeholders (handle nested placeholders e.g. code inside link label)
  let prev;
  do {
    prev = text;
    text = text.replace(/\uE000T(\d+)\uE001/g, (_, i) => tokens[Number(i)] ?? "");
  } while (text !== prev);

  return text;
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

  // Parse a GFM table row into cells without splitting pipes inside inline code or escaped `\|`.
  const splitRow = (line) => {
    const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
    const cells = [];
    let cur = "";
    let inTick = false;
    for (let idx = 0; idx < trimmed.length; idx++) {
      const ch = trimmed[idx];
      if (ch === "\\" && trimmed[idx + 1] === "|") {
        cur += "|";
        idx++;
        continue;
      }
      if (ch === "`") {
        inTick = !inTick;
        cur += ch;
        continue;
      }
      if (ch === "|" && !inTick) {
        cells.push(cur.trim());
        cur = "";
        continue;
      }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  };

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

    // Unordered list (supports optional leading indentation)
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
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

    // Ordered list (supports optional leading indentation)
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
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
 * When `readOnly` is true, there is no input box — just a "关闭" button; the
 * dialog shows the answer and tells the user to continue in the client itself.
 */
const ACTIVATE_DELAY_MS = Number(process.env.TASKHUB_ACTIVATE_DELAY_MS ?? 150);

function dialog({ title, message, defaultText = "", readOnly = false, readOnlyHint = "" }) {
  return new Promise((resolve) => {
    const id = randomUUID();
    const html = dialogHtml({ id, title, message, defaultText, readOnly, readOnlyHint });
    const file = join(tmpdir(), `taskhub-dialog-${id}.html`);
    writeFileSync(file, html, "utf8");

    // Open in Safari and bring it frontmost. `open -a Safari <file>` can tab-behind
    // when Safari already has a window, so nudge activation briefly after opening.
    const opener = spawn("open", ["-a", DIALOG_BROWSER, file], { stdio: "ignore" });
    opener.on("error", () => {
      spawn("open", [file], { stdio: "ignore" });
    });
    const actTimer = setTimeout(() => {
      const act = spawn("osascript", ["-e", `tell application "${DIALOG_BROWSER.replaceAll('"', '\\"')}" to activate`], { stdio: "ignore" });
      act.unref();
    }, ACTIVATE_DELAY_MS);
    actTimer.unref?.();

    // Read-only notices collect no reply — resolve immediately so watchers never
    // stall for up to 10 minutes waiting for the user to click "关闭".
    if (readOnly) {
      resolve(null);
      return;
    }

    // Resolve guard: if the user never interacts, time out safely.
    const timer = setTimeout(() => {
      pendingDialogs.delete(id);
      resolve(null);
    }, Number(process.env.TASKHUB_DIALOG_TIMEOUT_MS ?? 600000)); // 10 min

    pendingDialogs.set(id, { resolve, timer });
  });
}

function dialogHtml({ id, title, message, defaultText, readOnly = false, readOnlyHint = "" }) {
  const body = renderMarkdown(message);
  // readOnly mode: no input box, just a notice + a single "关闭" button.
  // `readOnlyHint` lets each notice-only source explain why there's no auto-resume.
  const hint = readOnlyHint || "此来源不支持从外部自动续跑，请回到原客户端继续。";
  const inputAndButtons = readOnly
    ? `<div class="hint">${escapeHtml(hint)}</div>
  <div class="buttons">
    <button id="ok" class="primary">关闭</button>
  </div>`
    : `<label for="reply">下一步指令：</label>
  <textarea id="reply" placeholder="输入下一步，点「继续」">${escapeHtml(defaultText)}</textarea>
  <div class="buttons">
    <button id="cancel">取消</button>
    <button id="ok" class="primary">继续</button>
  </div>`;

  const script = readOnly
    ? `<script>
  document.getElementById("ok").onclick = () => { window.close(); };
</script>`
    : `<script>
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
</script>`;

  return `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: -apple-system, "PingFang SC", "Segoe UI", sans-serif; margin: 0; padding: 0; background: #f6f8fa; color: #1f2328; }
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
  .content { max-height: 52vh; overflow: auto; margin-bottom: 20px; line-height: 1.55; }
  .hint { margin-top: 16px; padding: 12px 14px; border-left: 4px solid #f0ad4e; background: #fff8ee; border-radius: 6px; font-size: 14px; color: #7a5b1e; }
  label { display: block; font-weight: 600; margin-bottom: 6px; }
  textarea { width: 100%; box-sizing: border-box; min-height: 72px; font-family: inherit; font-size: 14px; padding: 10px; border: 1px solid #ccc; border-radius: 8px; resize: vertical; background: #fff; color: inherit; }
  .buttons { margin-top: 14px; display: flex; gap: 10px; justify-content: flex-end; }
  button { padding: 8px 18px; border-radius: 8px; border: 1px solid #ccc; background: #f6f8fa; color: inherit; font-size: 14px; cursor: pointer; }
  button.primary { background: #0969da; color: #fff; border-color: #0969da; }
  button:hover { filter: brightness(.96); }
  @media (prefers-color-scheme: dark) {
    body { background: #0d1117; color: #e6edf3; }
    .card { background: #161b22; border-color: #30363d; box-shadow: 0 8px 40px rgba(0,0,0,.45); }
    code { background: #21262d; color: #e6edf3; }
    blockquote { border-left-color: #484f58; color: #8b949e; }
    th, td { border-color: #30363d; }
    th { background: #21262d; }
    tr:nth-child(even) td { background: #1c2128; }
    a { color: #58a6ff; }
    hr { border-top-color: #30363d; }
    .hint { background: #2b2210; color: #f2cc60; border-left-color: #d29922; }
    textarea { background: #0d1117; border-color: #30363d; }
    button { background: #21262d; border-color: #30363d; }
  }
</style>
</head>
<body>
<div class="card">
  <h2 style="margin-top:0">${escapeHtml(title)}</h2>
  <div class="content">${body}</div>
  ${inputAndButtons}
</div>
${script}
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

/** Pull the last assistant/message text from a DSH session — this is the
 *  agent's most recent answer, shown in the dialog so the user knows what
 *  already happened before typing the next step.
 *
 *  History now travels through `session/page` (the old flat `session.history`
 *  endpoint is gone). It needs a `throughSeq` cursor, which the session list
 *  exposes as `projections.asOfSeq`; pass the one captured at the moment the
 *  turn finished, or let this fall back to a fresh list read. */
async function fetchDshSessionProjections(sessionId) {
  try {
    const { status, data } = await dshRpcCall(DSH_URL, "session/projections", {
      request: { sessionId },
    }, 5000);
    if (status === 401 || status === 403) {
      dshForgetSecret();
      return null;
    }
    if (data?.result?.ok !== true) return null;
    return data.result.value ?? null;
  } catch {
    return null;
  }
}

async function fetchDshLastAnswer(sessionId, throughSeq, maxChars = 2400) {
  try {
    let seq = throughSeq;
    let proj = null;
    if (!Number.isFinite(seq)) {
      proj = await fetchDshSessionProjections(sessionId);
      seq = proj?.asOfSeq;
    }
    if (!Number.isFinite(seq)) {
      const listed = await dshSessionList();
      seq = listed?.find((it) => it.sessionId === sessionId)?.throughSeq;
    }
    if (!Number.isFinite(seq)) return null;

    const req = {
      request: {
        address: { kind: "session", sessionId },
        throughSeq: seq,
        maxMessages: 60,
      },
    };
    // Prefer `session/events`; fall back to deprecated `session/page` on older DSH.
    let { status, data } = await dshRpcCall(DSH_URL, "session/events", req, 8000);
    if (status === 404 || (status === 200 && data?.result?.ok === false)) {
      ({ status, data } = await dshRpcCall(DSH_URL, "session/page", req, 8000));
    }
    if (status === 401 || status === 403) {
      dshForgetSecret();
      console.error("[hub][dsh] session/events unauthorized: could not mint a browser-session cookie");
      return null;
    }
    const records = data?.result?.value?.records ?? [];
    const events = records.map((r) => r?.event ?? r).filter(Boolean);
    // Walk backwards to the most recent assistant/message that actually carries
    // text; a finished turn's trailing message can still be an empty streaming
    // placeholder, so an empty hit is skipped rather than reported as the answer.
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev?.type !== "assistant/message") continue;
      const msg = ev?.data?.message;
      const content = Array.isArray(msg?.content) ? msg.content : [];
      const texts = content
        .filter((b) => b?.type === "text" && typeof b.text === "string" && b.text.trim() !== "")
        .map((b) => b.text);
      if (texts.length === 0) continue;
      let joined = texts.join("\n").trim();
      if (joined.length > maxChars) joined = joined.slice(0, maxChars) + "\n…(已截断)";
      return joined;
    }
    // Fallback: check turnOutline in session projections for tool-heavy turns
    // whose final assistant text was older than maxMessages.
    proj = proj ?? (await fetchDshSessionProjections(sessionId));
    const outline = proj?.values?.turnOutline;
    if (Array.isArray(outline)) {
      for (let i = outline.length - 1; i >= 0; i--) {
        const resp = outline[i]?.response;
        if (typeof resp === "string" && resp.trim() !== "") {
          let joined = resp.trim();
          if (joined.length > maxChars) joined = joined.slice(0, maxChars) + "\n…(已截断)";
          return joined;
        }
      }
    }
    return null; // no assistant message found
  } catch (e) {
    return null;
  }
}

/** Resume a DSH session via the first-class RPC. Returns {ok, detail}. */
async function resumeDsh({ sessionId, text }) {
  try {
    const { status, data } = await dshRpcCall(DSH_URL, "session/prompt", {
      request: {
        requestId: randomUUID(),
        sessionId,
        mode: "queue",
        content: [{ type: "text", text }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC",
      },
    }, 15000);
    if (status === 401 || status === 403) {
      dshForgetSecret();
      return { ok: false, detail: `HTTP ${status}: DSH rejected the browser-session cookie (check ${join(DSH_HOME, ".credentials.yaml")})` };
    }
    // server-response envelope: { result: { ok, value | error } }
    if (data?.result?.ok !== true) {
      const err = data?.result?.error ?? data;
      return { ok: false, detail: `HTTP ${status}: ${JSON.stringify(err)}` };
    }
    return { ok: true, detail: JSON.stringify(data.result.value ?? {}) };
  } catch (e) {
    return { ok: false, detail: String(e?.message ?? e) };
  }
}

/**
 * Copilot Chat has no reliable external injection channel:
 *   - `tmux send-keys` can't reach VS Code (not a terminal).
 *   - `code chat` (VS Code 1.135) creates an *independent* headless/MCP CLI
 *     session — it consumes the prompt but never writes it into the GUI chat
 *     panel, so the user sees nothing and the "resume" silently lands elsewhere.
 * Therefore Copilot reports are notice-only: show the answer, remind the user
 * to continue in VS Code, and do NOT pretend to route a reply anywhere.
 */
function resumeCopilot({ text }) {
  return { ok: true, detail: "Copilot Chat notice-only (no auto-resume)" };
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
    source, // "dsh" | "cursor" | "claude" | "copilot" | "clawhive"
    title = "任务完成",
    summary = "", // result summary to show in the dialog
    sessionId, // dsh: session id (kept for logs; judgment dialogs do not resume)
    pane, // claude: tmux pane id (optional; auto-discovered if omitted)
    defaultText = "",
  } = payload ?? {};

  if (source !== "dsh" && source !== "cursor" && source !== "claude" && source !== "copilot" && source !== "clawhive") {
    return { ok: false, detail: "report needs a `source` of 'dsh', 'cursor', 'claude', 'copilot', or 'clawhive'" };
  }

  // DSH and Cursor judgment waits are display-only. The popup shows what
  // needs a decision and does not collect a choice; the client stays paused
  // until the user continues there.
  if (source === "dsh" || source === "cursor") {
    const hint = source === "dsh"
      ? "这一轮已停住，等你判断。不用在这个弹窗里选择，回到 DeepSeek Harness 里继续即可。"
      : "这一轮已停住，等你判断。不用在这个弹窗里选择，回到 Cursor 里继续即可。";
    await dialog({
      title,
      message: summary || "(无结果摘要)",
      readOnly: true,
      readOnlyHint: hint,
    });
    const who = sessionId ? ` session=${sessionId}` : "";
    return { ok: true, detail: `${source} notice shown (left waiting, no popup choice)${who}` };
  }

  // Copilot is notice-only: no input box, no resume. Just show the answer and
  // remind the user to continue in VS Code.
  if (source === "copilot") {
    await dialog({
      title,
      message: summary || "(无结果摘要)",
      readOnly: true,
      readOnlyHint: "Copilot Chat 不支持从外部自动续跑，请在 VS Code 的 Copilot 聊天框里继续输入。",
    });
    return { ok: true, detail: "copilot notice shown (no auto-resume)" };
  }

  // ClawHive (蟹蟹) is notice-only too: show "任务完成" without an input box.
  if (source === "clawhive") {
    await dialog({
      title,
      message: summary || "(无结果摘要)",
      readOnly: true,
      readOnlyHint: "蟹蟹已完成本轮任务。此来源暂不做外部自动续跑，可回到 ClawHive / POPO 继续，或直接开始下一件事。",
    });
    return { ok: true, detail: "clawhive notice shown (no auto-resume)" };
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

  const result = resumeClaude({ pane: pane ?? findClaudePane(), text });

  if (result.ok) {
    notify("已继续", "消息已发回 Claude Code 会话");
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
// ClawHive watcher: the ClawHive app (蟹蟹, com.netease.clawhiveapp) runs a
// local OpenClaw gateway. It persists its state under
//   ~/Library/Application Support/ClawHiveApp/accounts/<acct>/tenants/<tnt>/openclaw/state
// with `agents/main/sessions/sessions.json` keyed by `agent:main:clawhive:<uuid>`.
// Each entry has `status` ∈ {running, done, timeout} and `sessionFile` pointing
// at a JSONL transcript. We poll sessions.json for status `running → done|timeout`
// transitions (a ClawHive turn finished) and pop a notice-only dialog. This is
// the same "poll a JSON store for completion" approach as the DSH watcher, but
// there is no clean external resume channel for ClawHive, so this is notice-only.
// ---------------------------------------------------------------------------

const WATCH_CLAWHIVE = process.env.TASKHUB_WATCH_CLAWHIVE !== "0"; // default on
const CLAWHIVE_POLL_MS = Number(process.env.TASKHUB_CLAWHIVE_POLL_MS ?? 2000);

/** Root the ClawHive gateway state dir lives under, by default. */
function clawhiveStateRoot() {
  return process.env.TASKHUB_CLAWHIVE_STATE ??
    join(process.env.HOME ?? "", "Library", "Application Support", "ClawHiveApp");
}

/**
 * Locate the gateway state dir by walking <root>/accounts/<acct>/tenants/<tnt>/
 * openclaw/state. Returns the first dir that contains `openclaw.json` and
 * `agents/main/sessions/sessions.json`, or null.
 */
function clawhiveStateDir() {
  const root = clawhiveStateRoot();
  let accountsDir, tenantsDirs;
  try {
    const entries = readdirSync(root, { withFileTypes: true });
    const accounts = entries.filter((e) => e.isDirectory() && e.name === "accounts");
    if (accounts.length === 0) return null;
    accountsDir = join(root, "accounts");
  } catch {
    return null;
  }
  try {
    let accts;
    try {
      accts = readdirSync(accountsDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch {
      return null;
    }
    for (const a of accts) {
      let tn;
      try {
        tn = readdirSync(join(accountsDir, a.name, "tenants"), { withFileTypes: true }).filter((e) => e.isDirectory());
      } catch {
        continue;
      }
      for (const t of tn) {
        const stateDir = join(accountsDir, a.name, "tenants", t.name, "openclaw", "state");
        try {
          const hasJson = existsSync(join(stateDir, "openclaw.json"));
          const hasSessions = existsSync(join(stateDir, "agents", "main", "sessions", "sessions.json"));
          if (hasJson && hasSessions) return stateDir;
        } catch {
          continue;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Read the ClawHive session list: an array of
 * { key, status, updatedAt, sessionFile, displayName } for the in-app chat
 * sessions (`agent:main:clawhive:*`), plus the POPO channel key prefix is
 * ignored. Returns null when the state dir/sessions.json isn't readable.
 */
function clawhiveSessionList() {
  const stateDir = clawhiveStateDir();
  if (!stateDir) return null;
  const file = join(stateDir, "agents", "main", "sessions", "sessions.json");
  try {
    const raw = readFileSync(file, "utf8");
    const data = JSON.parse(raw);
    const out = [];
    for (const [key, v] of Object.entries(data ?? {})) {
      if (!key.startsWith("agent:main:clawhive:")) continue;
      if (!v || typeof v !== "object") continue;
      out.push({
        key,
        status: String(v.status ?? ""),
        updatedAt: Number(v.updatedAt ?? 0),
        sessionFile: typeof v.sessionFile === "string" ? v.sessionFile : null,
        displayName: typeof v.displayName === "string" ? v.displayName : null,
      });
    }
    return out;
  } catch (e) {
    console.error(`[hub][clawhive-watch] sessions.json read failed: ${e?.message ?? e}`);
    return null;
  }
}

/**
 * Pull the last assistant text from a ClawHive session transcript (.jsonl).
 * Each line is a JSON object; message entries have `.message.role === "assistant"`
 * and `.message.content` as an array whose `type === "text"` parts carry the
 * answer. Returns a trimmed string, or null when nothing useful is found.
 */
function clawhiveLastAnswer(sessionFile, maxChars = 2400) {
  if (!sessionFile) return null;
  try {
    const raw = readFileSync(sessionFile, "utf8");
    const lines = raw.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      const msg = o?.message;
      if (!msg || msg.role !== "assistant") continue;
      const content = Array.isArray(msg.content) ? msg.content : [];
      const texts = content
        .filter((b) => b?.type === "text" && typeof b.text === "string" && b.text.trim())
        .map((b) => b.text.trim());
      if (texts.length === 0) continue;
      let joined = texts.join("\n").trim();
      if (joined.length > maxChars) joined = joined.slice(0, maxChars) + "\n…(已截断)";
      return joined;
    }
    return null;
  } catch {
    return null;
  }
}

const clawhiveWatchedStatus = new Map(); // key -> status string
let clawhiveBootstrapped = false;

async function startClawhiveWatcher() {
  console.log(`[hub][clawhive-watch] polling sessions.json every ${CLAWHIVE_POLL_MS}ms`);
  while (true) {
    const items = clawhiveSessionList();
    if (items === null) {
      // State dir not found yet: ClawHive app may have launched later, or the
      // account/tenant layout differs. Keep retrying quietly on a backoff.
      await new Promise((r) => setTimeout(r, Math.min(CLAWHIVE_POLL_MS * 4, 15000)));
      continue;
    }

    const seen = new Map(items.map((it) => [it.key, it]));
    if (!clawhiveBootstrapped) {
      for (const [key, it] of seen) clawhiveWatchedStatus.set(key, it.status);
      clawhiveBootstrapped = true;
      const running = [...seen.values()].filter((i) => i.status === "running").length;
      console.log(`[hub][clawhive-watch] baseline: ${seen.size} clawhive sessions (${running} running)`);
      await new Promise((r) => setTimeout(r, CLAWHIVE_POLL_MS));
      continue;
    }

    for (const [key, it] of seen) {
      const was = clawhiveWatchedStatus.get(key) ?? "";
      if (!clawhiveWatchedStatus.has(key)) {
        clawhiveWatchedStatus.set(key, it.status);
        continue;
      }
      // Finished transition: running → done | timeout.
      if (was === "running" && (it.status === "done" || it.status === "timeout")) {
        clawhiveWatchedStatus.set(key, it.status);
        if (WATCH_CLAWHIVE) {
          console.log(`[hub][clawhive-watch] session ${key} finished (${it.status})`);
          try {
            const answer = clawhiveLastAnswer(it.sessionFile);
            const name = it.displayName ? `「${it.displayName}」` : "";
            const summary = answer && answer !== ""
              ? `蟹蟹${name} 本轮已完成。\n\n【Agent 回答】\n${answer}\n\n—— 任务已结束，可继续推进其他工作。`
              : `蟹蟹${name} 本轮已完成（${it.status}）。可以继续推进其他工作了。`;
            const r = await handleReport({
              source: "clawhive",
              title: "ClawHive 任务完成",
              summary,
            });
            console.log("[hub][clawhive-watch] notice result:", JSON.stringify(r));
          } catch (e) {
            console.error("[hub][clawhive-watch] notice error:", e);
          }
        }
      } else {
        clawhiveWatchedStatus.set(key, it.status);
      }
    }

    // Tidy: drop sessions that vanished from the store.
    for (const key of clawhiveWatchedStatus.keys()) if (!seen.has(key)) clawhiveWatchedStatus.delete(key);

    await new Promise((r) => setTimeout(r, CLAWHIVE_POLL_MS));
  }
}

// ---------------------------------------------------------------------------
// DSH watcher: poll session/list. Two notices, both display-only:
//   - a still-unanswered ask_user_question (the choice itself, with options)
//   - running:true → running:false when that stop is not the open choice
// Polling is used because the /api/events.host stream is a WebSocket-upgrade
// carrier (426), not a plain SSE GET.
// ---------------------------------------------------------------------------

const WATCH_DSH = process.env.TASKHUB_WATCH_DSH !== "0"; // default on
const DSH_STREAM_ENABLED = process.env.TASKHUB_DSH_STREAM !== "0"; // default on (WebSocket /api/remote.mux)
const DSH_POLL_MS = Number(process.env.TASKHUB_DSH_POLL_MS ?? 1000);
// 连续多少轮「一台 running 都没有」之后，去别的 DSH 实例找活会话（30 × 1s ≈ 30s）。
const BLIND_REDETECT_POLLS = Number(process.env.TASKHUB_REDETECT_BLIND_POLLS ?? 30);
const watchedRunning = new Map(); // sessionId -> true while running
const watchedSeq = new Map(); // sessionId -> latest known asOfSeq
const watchedQuestions = new Map(); // sessionId -> userQuestions projection
const notifiedChoices = new Set(); // `${sessionId}:${callId}` already shown
const lastNotifiedTurn = new Map(); // sessionId -> { seq, at } dedup guard
const legacyChoiceCache = new Map(); // sessionId -> { seq, pending }
let bootstrapped = false;

function ts() {
  return new Date().toISOString();
}

/** Read the question batch out of an `ask_user_question` tool-call payload. */
function parseAskArguments(argumentsValue) {
  let parsed = argumentsValue;
  if (typeof argumentsValue === "string") {
    try {
      parsed = JSON.parse(argumentsValue);
    } catch {
      return null;
    }
  }
  const list = parsed?.questions;
  if (!Array.isArray(list) || list.length === 0) return null;
  const questions = [];
  for (const q of list) {
    if (!q || typeof q.question !== "string" || q.question.trim() === "") continue;
    const options = Array.isArray(q.options)
      ? q.options
        .filter((o) => o && typeof o.label === "string" && o.label.trim() !== "")
        .map((o) => ({
          label: o.label,
          ...(typeof o.description === "string" && o.description.trim() !== "" ? { description: o.description } : {}),
        }))
      : [];
    const multiSelect = q.multiSelect === true || q.multi_select === true;
    questions.push({
      id: typeof q.id === "string" ? q.id : "",
      question: q.question.trim(),
      ...(typeof q.header === "string" && q.header.trim() !== "" ? { header: q.header.trim() } : {}),
      ...(typeof q.detail === "string" && q.detail.trim() !== "" ? { detail: q.detail.trim() } : {}),
      ...(options.length ? { options } : {}),
      ...(multiSelect ? { multiSelect: true } : {}),
    });
  }
  return questions.length ? questions : null;
}

/** Unanswered `ask_user_question` calls in one page of session events. */
function pendingAsksFromEvents(events) {
  const open = new Map();
  for (const ev of events ?? []) {
    if (ev?.type === "tool/call" && ev?.data?.name === "ask_user_question") {
      const questions = parseAskArguments(ev.data.arguments);
      if (questions && ev.data.callId) open.set(String(ev.data.callId), questions);
    } else if (ev?.type === "tool/result") {
      const id = ev?.data?.message?.toolCallId;
      if (id) open.delete(String(id));
    }
  }
  return [...open.entries()].map(([callId, questions]) => ({ callId, questions }));
}

function formatChoiceSummary(questions) {
  const blocks = (questions ?? []).map((q) => {
    const head = q.header ? `${q.header}\n` : "";
    const detail = q.detail ? `\n${q.detail}` : "";
    const multi = q.multiSelect ? "（可多选）\n" : "";
    const opts = (q.options ?? []).map((o, n) => {
      const desc = o.description ? ` — ${o.description}` : "";
      return `${n + 1}. ${o.label}${desc}`;
    }).join("\n");
    const menu = opts ? `${multi}${opts}` : "没有预设选项，回到 DSH 里直接回答。";
    return `${head}${q.question}${detail}\n${menu}`;
  });
  let text = `【等你选择】\n${blocks.join("\n\n")}\n\n—— 弹窗只展示选项，不用在这里选。回到 DeepSeek Harness 里回答。`;
  if (text.length > 2400) text = text.slice(0, 2400) + "\n…(已截断)";
  return text;
}

function choiceKey(sessionId, callId) {
  return `${sessionId}:${callId}`;
}

function projectionChoices(it) {
  const active = it?.userQuestions?.active;
  if (!Array.isArray(active)) return [];
  return active
    .filter((q) => q?.callId && Array.isArray(q.questions) && q.questions.length)
    .map((q) => ({ callId: String(q.callId), questions: q.questions }));
}

/** Blocking (legacy) asks stay `running` and never enter `userQuestions`. */
async function legacyPendingChoices(it) {
  if (!it?.running || !Number.isFinite(it.throughSeq)) return [];
  const cached = legacyChoiceCache.get(it.sessionId);
  if (cached && cached.seq === it.throughSeq) return cached.pending;
  let pending = [];
  try {
    const { status, data } = await dshRpcCall(DSH_URL, "session/events", {
      request: {
        address: { kind: "session", sessionId: it.sessionId },
        throughSeq: it.throughSeq,
        maxMessages: 80,
      },
    }, 8000);
    if (status === 401 || status === 403) {
      dshForgetSecret();
      console.error("[hub][dsh-watch] choice scan unauthorized");
    } else {
      const records = data?.result?.value?.records ?? [];
      const events = records.map((r) => r?.event ?? r).filter(Boolean);
      pending = pendingAsksFromEvents(events);
    }
  } catch (e) {
    console.error("[hub][dsh-watch] choice scan failed:", e?.message ?? e);
  }
  legacyChoiceCache.set(it.sessionId, { seq: it.throughSeq, pending });
  return pending;
}

async function pendingChoices(it) {
  const fromProjection = projectionChoices(it);
  if (fromProjection.length || !it?.running) return fromProjection;
  return legacyPendingChoices(it);
}

function rememberChoices(sessionId, pending) {
  for (const q of pending) notifiedChoices.add(choiceKey(sessionId, q.callId));
}

function forgetSettledChoices(sessionId, pending) {
  const live = new Set(pending.map((q) => choiceKey(sessionId, q.callId)));
  const prefix = `${sessionId}:`;
  for (const key of notifiedChoices) {
    if (key.startsWith(prefix) && !live.has(key)) notifiedChoices.delete(key);
  }
}

/** Dispatch a choice popup asynchronously (never blocks the watcher loop/stream). */
function dispatchDshChoice(sessionId, q) {
  const key = choiceKey(sessionId, q.callId);
  if (notifiedChoices.has(key)) return;
  notifiedChoices.add(key);
  console.log(`[${ts()}][hub][dsh-watch] session ${sessionId} waiting on a choice`);
  handleReport({
    source: "dsh",
    title: "DeepSeek Harness 等你选择",
    summary: formatChoiceSummary(q.questions),
    sessionId,
  })
    .then((r) => console.log(`[${ts()}][hub][dsh-watch] choice result:`, JSON.stringify(r)))
    .catch((e) => console.error(`[${ts()}][hub][dsh-watch] choice error:`, e));
}

/** Dispatch a turn-finished popup asynchronously with dedup (never blocks watcher). */
function dispatchDshTurnFinished(sessionId, throughSeq) {
  const now = Date.now();
  const prev = lastNotifiedTurn.get(sessionId);
  if (prev && ((Number.isFinite(throughSeq) && prev.seq === throughSeq) || now - prev.at < 1500)) {
    return;
  }
  lastNotifiedTurn.set(sessionId, { seq: throughSeq, at: now });
  const t0 = performance.now();
  console.log(`[${ts()}][hub][dsh-watch] session ${sessionId} turn finished`);
  (async () => {
    try {
      const answer = await fetchDshLastAnswer(sessionId, throughSeq);
      const summary =
        answer && answer !== "(无文本回答)"
          ? `【Agent 回答】\n${answer}\n\n—— 本轮已停住，等你判断。弹窗只展示内容，不用在这里选择。`
          : `会话已停住，等你判断。弹窗只展示这一状态，不用在这里选择。`;
      const r = await handleReport({
        source: "dsh",
        title: "DeepSeek Harness 等你判断",
        summary,
        sessionId,
      });
      const elapsed = Math.round(performance.now() - t0);
      console.log(`[${ts()}][hub][dsh-watch] resume result (${elapsed}ms):`, JSON.stringify(r));
    } catch (e) {
      console.error(`[${ts()}][hub][dsh-watch] resume error:`, e);
    }
  })();
}

/** Fetch the current session list (returns array of {sessionId, running, throughSeq, title}). */
async function dshSessionList() {
  try {
    // 2500+ sessions can be ~3MB JSON and take ~0.5-2s; give it 15s so it does not spuriously time out.
    const { status, data } = await dshRpcCall(DSH_URL, "session/list", { _request: {} }, 15000);
    if (status === 401 || status === 403) {
      dshForgetSecret();
      console.error(`[hub][dsh-watch] session/list unauthorized: DSH requires a browser-session cookie and none could be minted — check ${join(DSH_HOME, ".credentials.yaml")} (record client-connection/browser-session)`);
      return null;
    }
    if (data?.result?.ok !== true) {
      console.error(`[hub][dsh-watch] session/list error: ${JSON.stringify(data?.result?.error ?? data)}`);
      return null;
    }
    const items = data.result.value?.items ?? [];
    return items.map((it) => ({
      sessionId: it?.sessionId,
      running: it?.running === true,
      throughSeq: it?.projections?.asOfSeq,
      title: it?.projections?.values?.title ?? it?.projections?.values?.sessionListMetadata ?? undefined,
      userQuestions: it?.projections?.values?.userQuestions ?? null,
    })).filter((it) => it.sessionId);
  } catch (e) {
    console.error(`[hub][dsh-watch] session/list failed: ${e?.message ?? e}`);
    return null;
  }
}

/**
 * Subscribe to DSH's real-time WebSocket stream carrier (`/api/remote.mux`)
 * using two multiplexed logical streams:
 *   - `$events`         → instant `api-session/status` ([sessionId, running])
 *   - `session/control` → live `asOfSeq` & `userQuestions` projection updates
 *
 * Resolves to `"closed"` if the socket later drops (so the caller can reconnect
 * or re-detect a new DSH port), or `"unsupported"` if the server rejects the
 * stream protocol (so the caller falls back to polling).
 */
function watchDshViaStream(baseUrl) {
  return new Promise((resolve) => {
    if (typeof WebSocket !== "function") return resolve("unsupported");
    const urlObj = new URL(baseUrl);
    const authority = urlObj.host;
    const cookie = dshCookieHeader(authority);
    const wsProto = urlObj.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${wsProto}//${authority}/api/remote.mux`;

    let settled = false;
    let opened = false;
    let readySeen = false;
    const finish = (reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      try { ws.close(); } catch {}
      resolve(reason);
    };

    const headers = { origin: urlObj.origin };
    if (cookie) headers.cookie = cookie;

    let ws;
    try {
      ws = new WebSocket(wsUrl, { headers });
    } catch {
      return resolve("unsupported");
    }

    const connectTimer = setTimeout(() => {
      if (!readySeen) finish("connect-timeout");
    }, 8000);

    const evtsId = randomUUID();
    const ctrlId = randomUUID();

    ws.addEventListener("open", () => {
      opened = true;
      ws.send(JSON.stringify({ type: "open", streamId: evtsId, endpoint: "$events", payload: { args: {} } }));
      ws.send(JSON.stringify({ type: "open", streamId: ctrlId, endpoint: "session/control", payload: { args: {} } }));
      // Seed currently running sessions once so turns already in flight at connect time are tracked.
      dshSessionList().then((items) => {
        if (!items || settled) return;
        let runningCount = 0;
        for (const it of items) {
          watchedRunning.set(it.sessionId, it.running);
          if (Number.isFinite(it.throughSeq)) watchedSeq.set(it.sessionId, it.throughSeq);
          if (it.userQuestions) watchedQuestions.set(it.sessionId, it.userQuestions);
          if (it.running) runningCount++;
          rememberChoices(it.sessionId, projectionChoices(it));
        }
        bootstrapped = true;
        console.log(`[${ts()}][hub][dsh-watch] stream connected to ${baseUrl} (${items.length} sessions, ${runningCount} running, ${notifiedChoices.size} open choices)`);
      });
    });

    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.type === "error") {
        console.error(`[${ts()}][hub][dsh-watch] stream error (${msg.streamId === evtsId ? "$events" : "session/control"}):`, JSON.stringify(msg.error));
        finish(readySeen ? "closed" : "unsupported");
        return;
      }
      if (msg.type !== "item") return;

      if (msg.streamId === evtsId) {
        const val = msg.value;
        if (val?.type === "ready") {
          readySeen = true;
          clearTimeout(connectTimer);
          return;
        }
        if (val?.type === "emit" && val.event === "api-session/status" && Array.isArray(val.args)) {
          const [sessionId, running] = val.args;
          if (!sessionId) return;
          const wasRunning = watchedRunning.get(sessionId) === true;
          watchedRunning.set(sessionId, running === true);
          if (wasRunning && running === false && WATCH_DSH) {
            const pending = projectionChoices({ userQuestions: watchedQuestions.get(sessionId) });
            if (pending.length === 0) {
              dispatchDshTurnFinished(sessionId, watchedSeq.get(sessionId));
            }
          }
        }
        return;
      }

      if (msg.streamId === ctrlId) {
        const frame = msg.value;
        if (frame?.type === "baseline") {
          const projs = frame.value?.projections ?? {};
          for (const [sid, p] of Object.entries(projs)) {
            if (Number.isFinite(p?.asOfSeq)) watchedSeq.set(sid, p.asOfSeq);
            if (p?.values?.userQuestions) {
              watchedQuestions.set(sid, p.values.userQuestions);
              rememberChoices(sid, projectionChoices({ userQuestions: p.values.userQuestions }));
            }
          }
          return;
        }
        if (frame?.type === "projection" && frame.sessionId) {
          const sid = frame.sessionId;
          if (Number.isFinite(frame.seq)) watchedSeq.set(sid, frame.seq);
          for (const ch of frame.changes ?? []) {
            if (ch?.key === "userQuestions") {
              watchedQuestions.set(sid, ch.val ?? null);
              const pending = projectionChoices({ userQuestions: ch.val });
              if (WATCH_DSH) {
                for (const q of pending) dispatchDshChoice(sid, q);
              }
              forgetSettledChoices(sid, pending);
            }
          }
        }
      }
    });

    ws.addEventListener("error", () => {
      finish(opened ? "closed" : "connect-failed");
    });

    ws.addEventListener("close", () => {
      finish(opened ? "closed" : "connect-failed");
    });
  });
}

async function startDshWatcher() {
  if (DSH_STREAM_ENABLED && typeof WebSocket === "function") {
    console.log(`[${ts()}][hub][dsh-watch] using real-time WebSocket stream (/api/remote.mux) with polling fallback`);
    let streamFailures = 0;
    while (true) {
      const reason = await watchDshViaStream(DSH_URL);
      if (reason === "unsupported") {
        console.log(`[${ts()}][hub][dsh-watch] stream unsupported by ${DSH_URL}; falling back to polling`);
        break;
      }
      streamFailures = reason === "closed" ? 1 : streamFailures + 1;
      console.log(`[${ts()}][hub][dsh-watch] stream disconnected (${reason}); re-detecting / reconnecting...`);
      const redetected = await autoDetectDshUrl(DSH_URL);
      if (redetected && redetected !== DSH_URL) {
        console.log(`[${ts()}][hub][dsh-watch] DSH base changed (${DSH_URL} -> ${redetected})`);
        DSH_URL = redetected;
      }
      const waitMs = Math.min(1000 * Math.pow(2, Math.min(streamFailures - 1, 4)), 15000);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  console.log(`[${ts()}][hub][dsh-watch] polling session/list every ${DSH_POLL_MS}ms`);
  let consecutiveFailures = 0;
  let backoff = DSH_POLL_MS;
  let blindPolls = 0;
  while (true) {
    const items = await dshSessionList();
    if (items === null) {
      consecutiveFailures++;
      if (consecutiveFailures >= Number(process.env.TASKHUB_REDETECT_AFTER_FAILS ?? 5)) {
        const redetected = await autoDetectDshUrl(DSH_URL);
        if (redetected && redetected !== DSH_URL) {
          console.log(`[${ts()}][hub][dsh-watch] DSH base went stale (${DSH_URL}); re-detected ${redetected}`);
          DSH_URL = redetected;
        } else if (redetected) {
          console.log(`[${ts()}][hub][dsh-watch] DSH base still ${DSH_URL} but unreachable; keeping`);
        } else {
          console.log(`[${ts()}][hub][dsh-watch] no live DSH port found; will retry (fail #${consecutiveFailures}, backoff ${backoff}ms)`);
        }
        consecutiveFailures = 0;
      }
      backoff = Math.min(backoff * 2, 30000);
      await new Promise((r) => setTimeout(r, backoff));
      continue;
    }
    consecutiveFailures = 0;
    backoff = DSH_POLL_MS;

    const seen = new Map(items.map((it) => [it.sessionId, it]));
    const allIds = new Set(seen.keys());

    if (!bootstrapped) {
      for (const [id, it] of seen) {
        watchedRunning.set(id, it.running);
        rememberChoices(id, await pendingChoices(it));
      }
      bootstrapped = true;
      console.log(`[${ts()}][hub][dsh-watch] baseline: ${seen.size} sessions (${[...seen.values()].filter((i) => i.running).length} running, ${notifiedChoices.size} open choices)`);
      await new Promise((r) => setTimeout(r, DSH_POLL_MS));
      continue;
    }

    const runningNow = items.filter((it) => it.running === true).length;
    if (runningNow === 0) {
      blindPolls++;
      if (blindPolls >= BLIND_REDETECT_POLLS) {
        blindPolls = 0;
        const redetected = await autoDetectDshUrl(DSH_URL);
        if (redetected && redetected !== DSH_URL && (await dshRunningCount(redetected)) > 0) {
          console.log(`[${ts()}][hub][dsh-watch] base ${DSH_URL} is alive but owns no live runs; switching to ${redetected}`);
          DSH_URL = redetected;
        }
      }
    } else {
      blindPolls = 0;
    }

    for (const [id, it] of seen) {
      const wasRunning = watchedRunning.get(id) === true;
      const pending = await pendingChoices(it);
      if (WATCH_DSH) {
        for (const q of pending) dispatchDshChoice(id, q);
      }
      forgetSettledChoices(id, pending);

      if (wasRunning && !it.running && pending.length === 0 && WATCH_DSH) {
        dispatchDshTurnFinished(id, it.throughSeq);
      }
      watchedRunning.set(id, it.running);
    }

    for (const id of watchedRunning.keys()) {
      if (allIds.has(id)) continue;
      watchedRunning.delete(id);
      watchedSeq.delete(id);
      watchedQuestions.delete(id);
      legacyChoiceCache.delete(id);
      const prefix = `${id}:`;
      for (const key of notifiedChoices) if (key.startsWith(prefix)) notifiedChoices.delete(key);
    }

    await new Promise((r) => setTimeout(r, DSH_POLL_MS));
  }
}

function runningAsMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fileURLToPath(import.meta.url) === entry;
  } catch {
    return false;
  }
}

if (runningAsMain()) server.listen(PORT, HOST, () => {
  console.log(`[hub] taskhub listening on http://${HOST}:${PORT}`);
  const dshSrc = _argv.dshUrl ? "argv" : process.env.TASKHUB_DSH_URL ? "env" : DSH_URL === "http://127.0.0.1:51625" ? "default (auto-detect FAILED)" : "auto-detected";
  console.log(`[hub] DSH RPC base: ${DSH_URL} (${dshSrc})`);
  console.log(`[hub] tmux available: ${listTmuxPanes().length ? listTmuxPanes().length + " panes" : "no (tmux not running / no panes)"}`);
  if (WATCH_DSH) {
    startDshWatcher();
  } else {
    console.log("[hub] DSH watcher disabled (TASKHUB_WATCH_DSH=0)");
  }
  if (WATCH_CLAWHIVE) {
    startClawhiveWatcher();
  } else {
    console.log("[hub] ClawHive watcher disabled (TASKHUB_WATCH_CLAWHIVE=0)");
  }
});

export { handleReport, dialog, dialogHtml, renderMarkdown, inlineMd, escapeHtml, notify, dshRpcCall, resumeDsh, resumeClaude, resumeCopilot, findClaudePane, listTmuxPanes, fetchDshLastAnswer, clawhiveStateDir, clawhiveSessionList, clawhiveLastAnswer, parseAskArguments, formatChoiceSummary, pendingAsksFromEvents };
