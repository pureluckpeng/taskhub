#!/usr/bin/env node
/**
 * cursor-stop-reporter.mjs — Cursor `stop` hook.
 *
 * When a Cursor agent turn ends, POST the last assistant text to taskhub.
 * The hub shows that text in a display-only window and does not collect a
 * choice. This script never returns `followup_message`, so the agent stays
 * paused until the user continues in Cursor.
 *
 * Wire into ~/.cursor/hooks.json under hooks.stop:
 *   { "command": "node /path/to/taskhub/cursor-stop-reporter.mjs" }
 *
 * Env:
 *   TASKHUB_URL   hub endpoint (default http://127.0.0.1:51660/report)
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HUB = process.env.TASKHUB_URL ?? "http://127.0.0.1:51660/report";
const DEDUPE_FILE = join(tmpdir(), "taskhub-cursor-last-generation");

async function readStdin() {
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

/** Read the tail of a transcript so a long jsonl does not stall the stop hook. */
function readTail(path, maxBytes = 512 * 1024) {
  const size = statSync(path).size;
  if (size <= maxBytes) return readFileSync(path, "utf8");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    readSync(fd, buf, 0, maxBytes, size - maxBytes);
    const text = buf.toString("utf8");
    const nl = text.indexOf("\n");
    return nl === -1 ? "" : text.slice(nl + 1);
  } finally {
    closeSync(fd);
  }
}

/** Last assistant prose in a Cursor transcript (.jsonl). Tool-only turns are skipped. */
function lastAssistantText(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return "";
  let raw = "";
  try {
    raw = readTail(transcriptPath);
  } catch {
    return "";
  }
  const lines = raw.trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const role = row?.role ?? row?.message?.role;
    if (role !== "assistant") continue;
    const text = contentToText(row?.message?.content ?? row?.content).trim();
    if (text) return text;
  }
  return "";
}

function alreadyReported(generationId) {
  if (!generationId) return false;
  try {
    const prev = readFileSync(DEDUPE_FILE, "utf8").trim();
    return prev === generationId;
  } catch {
    return false;
  }
}

function rememberGeneration(generationId) {
  if (!generationId) return;
  try {
    writeFileSync(DEDUPE_FILE, generationId, "utf8");
  } catch {
    /* a duplicate popup is preferable to failing the hook */
  }
}

function textCachePath(generationId) {
  return join(tmpdir(), `taskhub-cursor-text-${generationId}`);
}

function clip(text, max = 2400) {
  const trimmed = String(text ?? "").trim();
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max) + "\n…(已截断)";
}

async function main() {
  let hook = {};
  try {
    hook = JSON.parse((await readStdin()) || "{}");
  } catch {
    process.stdout.write("{}\n");
    return;
  }

  // User cancelled the turn themselves; no "please decide" notice.
  if (hook.status === "aborted") {
    process.stdout.write("{}\n");
    return;
  }

  // afterAgentResponse carries the assistant text; stop often does not.
  // Cache it so the stop hook can show the message that just finished.
  if (hook.hook_event_name === "afterAgentResponse") {
    const text = typeof hook.text === "string" ? hook.text.trim() : "";
    if (text && hook.generation_id) {
      try {
        writeFileSync(textCachePath(hook.generation_id), text, "utf8");
      } catch {
        /* missing cache falls back to the transcript */
      }
    }
    process.stdout.write("{}\n");
    return;
  }

  if (alreadyReported(hook.generation_id)) {
    process.stdout.write("{}\n");
    return;
  }

  let cached = "";
  if (hook.generation_id) {
    try {
      cached = readFileSync(textCachePath(hook.generation_id), "utf8");
    } catch {
      cached = "";
    }
  }
  const fromHook = typeof hook.text === "string" ? hook.text : "";
  const fromTranscript = lastAssistantText(hook.transcript_path);
  const answer = clip(fromHook || cached || fromTranscript);
  const statusNote = hook.status === "error" ? "本轮以错误结束。" : "本轮已停住，等你判断。";
  const summary = answer
    ? `${answer}\n\n—— ${statusNote}弹窗只展示内容，不用在这里选择。`
    : `${statusNote}弹窗只展示这一状态，不用在这里选择。`;

  rememberGeneration(hook.generation_id);

  try {
    await fetch(HUB, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: "cursor",
        title: "Cursor 等你判断",
        summary,
      }),
      signal: AbortSignal.timeout(2000),
    });
  } catch (e) {
    console.error("[cursor-stop-reporter] report failed:", e?.message ?? e);
  }

  // Empty object: do not send followup_message, so Cursor stays paused.
  process.stdout.write("{}\n");
}

await main();
