#!/usr/bin/env node
// Auto-commit message generator, called by auto-commit.cjs.
//
// stdin  : Stop hook JSON payload; the agent's final reply comes from
//          last_assistant_message / lastAssistantMessage, from Kimi Code's
//          response_text, or from the last assistant text entry of
//          transcript_path / transcriptPath.
// stdout : the commit message, or nothing (the hook then writes its
//          file-list fallback).
// In     : --changed <file> (staged paths, NUL separated), --diff <file>
//          (staged diff).
// Out    : --sensitive <file> (staged paths to unstage), --ai-status <file>
//          (JSON record of how the message was produced; the hook embeds it
//          in last-run.json as "ai").
// AI calls use only the manually configured endpoint in config.json /
// AUTOCOMMIT_LLM_*: url, a key (literal or key file) and model are required.
// The hook reads no host session provider and runs no nested CLI. Details:
// references/environment.md and references/troubleshooting.md.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const TYPES = ["build", "chore", "ci", "docs", "feat", "fix", "perf", "refactor", "revert", "style", "test"];

// Shared wording keeps the "unavailable" note in last-run.json actionable.
const NO_ENDPOINT_NOTE =
  "no manual LLM endpoint configured (need url, key or key-file, and model: " +
  "config --url/--key-file/--model or AUTOCOMMIT_LLM_*)";

// User configuration — <skill-dir>/config.json, read-only here (only
// scripts/config.cjs writes it). This script ships standalone (the agent asset
// dir has no scripts/lib.cjs), so this reader duplicates the one in
// scripts/lib.cjs on purpose; keep the parsing and validation rules in sync.
const USER_CONFIG_BASENAME = "config.json";
const USER_CONFIG_MAX_BYTES = 64 * 1024;
const USER_CONFIG_MS_MIN = 1000;
const USER_CONFIG_MS_MAX = 3600000;
// A key file is a one-line secret; anything larger is not a key.
const KEY_FILE_MAX_BYTES = 8 * 1024;

function userConfigFile() {
  if (process.env.AUTOCOMMIT_CONFIG) return path.resolve(process.env.AUTOCOMMIT_CONFIG);
  return path.join(os.homedir(), ".agents", "skills", "auto-commit-hook", USER_CONFIG_BASENAME);
}

// fs does not expand `~`, and prompt-supplied paths often use it.
function readKeyFile(value, baseDir) {
  let file = String(value == null ? "" : value).trim();
  if (!file) return { key: "", error: "key file path is empty" };
  if (/^~(?=$|[\\/])/.test(file)) {
    file = path.join(os.homedir(), file.slice(1).replace(/^[\\/]/, ""));
  }
  file = nativePath(file);
  if (!path.isAbsolute(file) && baseDir) file = path.join(baseDir, file);
  file = path.resolve(file);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    return {
      key: "",
      error: "key file " + (err && err.code === "ENOENT" ? "not found" : "not readable") +
        ": " + file
    };
  }
  if (!stat.isFile()) return { key: "", error: "key file is not a regular file: " + file };
  if (stat.size > KEY_FILE_MAX_BYTES) {
    return { key: "", error: "key file is larger than 8 KiB: " + file };
  }
  try {
    const lines = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")
      .split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (!lines.length) return { key: "", error: "key file is empty: " + file };
    return { key: lines[0], error: "" };
  } catch {
    return { key: "", error: "key file not readable: " + file };
  }
}

// Never throws: a malformed or unreadable file is treated as absent (fail open).
function readUserConfig() {
  const file = userConfigFile();
  const result = { file, exists: false, data: {}, error: "" };
  let raw;
  try {
    if (fs.statSync(file).size > USER_CONFIG_MAX_BYTES) {
      result.error = "config.json is larger than 64 KiB: " + file;
      return result;
    }
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code !== "ENOENT") result.error = "config.json not readable: " + file;
    return result;
  }
  result.exists = true;
  if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
  if (!raw.trim()) return result;
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    result.error = "config.json is not valid JSON: " + file;
    return result;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    result.error = "config.json is not a JSON object: " + file;
    return result;
  }
  result.data = data;
  return result;
}

function normalizeModels(value) {
  const list = Array.isArray(value) ? value : String(value == null ? "" : value).split(",");
  return list.map(item => String(item).trim()).filter(Boolean);
}

function normalizeEnvBoolean(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return null;
  const value = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return null;
}

function parseMs(value) {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= USER_CONFIG_MS_MIN && value <= USER_CONFIG_MS_MAX
      ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const ms = Number(value.trim());
    return ms >= USER_CONFIG_MS_MIN && ms <= USER_CONFIG_MS_MAX ? ms : null;
  }
  return null;
}

// Invalid values are skipped with a problem string, never thrown.
function runtimeSettings() {
  const read = readUserConfig();
  const data = read.data || {};
  const problems = [];
  if (read.error) problems.push(read.error);

  const envString = name => {
    const raw = process.env[name];
    return raw !== undefined && String(raw).trim() ? String(raw).trim() : "";
  };
  const cfgString = key =>
    typeof data[key] === "string" && data[key].trim() ? data[key].trim() : "";

  // Manual endpoint: env overrides win per key; the key may be literal or a
  // local file. A literal key always wins over a key file.
  const url = envString("AUTOCOMMIT_LLM_URL") || cfgString("url");
  let key = envString("AUTOCOMMIT_LLM_KEY") || cfgString("key");
  const keyFileEnv = envString("AUTOCOMMIT_LLM_KEY_FILE");
  const keyFile = keyFileEnv || cfgString("keyFile");
  // config.json paths are relative to config.json; env paths to the process cwd.
  const keyFileBase = keyFileEnv ? process.cwd() : path.dirname(read.file);
  if (key && keyFile) problems.push("both key and keyFile are set; key wins");
  if (!key && keyFile) {
    const loaded = readKeyFile(keyFile, keyFileBase);
    if (loaded.key) key = loaded.key;
    else problems.push(loaded.error);
  }
  let models = [];
  const envModel = envString("AUTOCOMMIT_LLM_MODEL");
  if (envModel) {
    models = envModel.split(",").map(s => s.trim()).filter(Boolean);
  } else if (data.model !== undefined) {
    models = normalizeModels(data.model);
    if (!models.length) problems.push("config.json model is empty or malformed");
  }
  const manual = url && key && models.length
    ? { url, key, models, kind: /\/messages(\/?)$/i.test(url) ? "anthropic" : undefined }
    : null;
  const manualIncomplete = !manual &&
    !!(data.url !== undefined || data.key !== undefined ||
      data.keyFile !== undefined || data.model !== undefined);

  const cfgBool = (key, envName) => {
    const envValue = normalizeEnvBoolean(envName);
    if (envValue !== null) return { value: envValue, source: "env" };
    if (typeof data[key] === "boolean") return { value: data[key], source: "config" };
    if (data[key] !== undefined) problems.push("config.json " + key + " is not a boolean");
    return { value: false, source: "default" };
  };
  const noAi = cfgBool("noAi", "AUTOCOMMIT_NO_AI");
  const noAiScreen = cfgBool("noAiScreen", "AUTOCOMMIT_NO_AI_SCREEN");

  const envMs = name => {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return null;
    const ms = parseMs(raw);
    if (ms === null) problems.push(name + " is not a valid millisecond budget; ignored");
    return ms;
  };
  const cfgMs = key => {
    if (data[key] === undefined) return null;
    const ms = parseMs(data[key]);
    if (ms === null) {
      problems.push("config.json " + key + " is not a valid millisecond budget; ignored");
    }
    return ms;
  };

  return {
    file: read.file,
    exists: read.exists,
    error: read.error,
    problems,
    manual,
    manualIncomplete,
    noAi,
    noAiScreen,
    aiTimeoutMs: envMs("AUTOCOMMIT_AI_TIMEOUT_MS") ?? cfgMs("aiTimeoutMs"),
    aiTotalMs: envMs("AUTOCOMMIT_AI_TOTAL_MS") ?? cfgMs("aiTotalMs")
  };
}

// The env reason string stays exactly "AUTOCOMMIT_NO_AI=1" (status output and tests rely on it).
function noAiReason(settings) {
  const resolved = settings || runtimeSettings();
  if (!resolved.noAi.value) return null;
  return resolved.noAi.source === "env"
    ? "AUTOCOMMIT_NO_AI=1"
    : "config.json noAi=true";
}

function noAiScreenReason(settings) {
  const resolved = settings || runtimeSettings();
  if (!resolved.noAiScreen.value) return null;
  return resolved.noAiScreen.source === "env"
    ? "AUTOCOMMIT_NO_AI_SCREEN=1"
    : "config.json noAiScreen=true";
}

// Only the tail of the file is read so a long session cannot balloon the hook runtime.
function lastAssistantFromTranscript(file) {
  const native = nativePath(file);
  let text = "";
  try {
    const size = fs.statSync(native).size;
    const tail = Math.min(size, 4 * 1024 * 1024);
    const fd = fs.openSync(native, "r");
    try {
      const buf = Buffer.alloc(tail);
      fs.readSync(fd, buf, 0, tail, size - tail);
      text = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || entry.isSidechain) continue;
    // Antigravity (agy) transcript_full.jsonl: stop at the user prompt boundary
    // so an aborted turn without a reply never borrows an earlier turn's text.
    if (entry.type === "USER_INPUT") break;
    if (entry.type === "PLANNER_RESPONSE" && entry.source === "MODEL") {
      const out = typeof entry.content === "string" ? entry.content : "";
      if (out.trim()) return out;
      continue;
    }
    if (entry.type !== "assistant") continue;
    const content = entry.message && entry.message.content;
    const out = Array.isArray(content)
      ? content.filter(b => b && b.type === "text" && typeof b.text === "string")
        .map(b => b.text).join("\n")
      : (typeof content === "string" ? content : "");
    if (out.trim()) return out;
  }
  return "";
}

function parsePayload(raw) {
  let payload = {};
  try { payload = JSON.parse(String(raw || "{}")) || {}; } catch {}
  const direct = String(payload.last_assistant_message || payload.lastAssistantMessage ||
    payload.response_text || "");
  if (direct) return direct.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  const transcript = payload.transcript_path || payload.transcriptPath;
  if (transcript) {
    return lastAssistantFromTranscript(String(transcript))
      .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  }
  return "";
}

function readPayload() {
  let raw = "";
  try { raw = fs.readFileSync(0, "utf8"); } catch {}
  return parsePayload(raw);
}

function cleanLine(line) {
  return line
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:已完成|完成|改动|变更|修改|更新|处理)\s*[:：]\s*/, "")
    .replace(/[：:;；,，.。]+$/, "");
}

function inferTypeFromText(text) {
  const lower = text.toLowerCase();
  const rules = [
    ["revert", /回滚|撤销|\brevert\b/],
    ["feat", /新增|添加|实现|支持|引入|增加|创建|\bfeat\b|\bfeature\b/],
    ["fix", /修复|修正|解决|纠正|故障|崩溃|报错|缺陷|\bbug\b|\bfix\b/],
    ["perf", /性能|加速|吞吐|延迟|\bperf\b/],
    ["refactor", /重构|重写|拆分|简化|提取|解耦|\brefactor\b/],
    ["docs", /文档|注释|\breadme\b|\bdocs?\b/],
    ["test", /测试|用例|\btests?\b|\bspecs?\b/],
    ["build", /构建|依赖|\blockfile\b|\bwebpack\b|\bvite\b|\brollup\b|\bdocker\b|\bbuild\b/],
    ["ci", /\bci\b|流水线|\bworkflow\b|github actions/],
    ["style", /格式|排版|缩进|\blint\b|\bprettier\b|\beslint\b|\bstyle\b/],
    ["chore", /杂项|清理|配置|脚本|\bchore\b/]
  ];
  let best = Infinity;
  let type = "";
  for (const [t, re] of rules) {
    const i = lower.search(re);
    if (i >= 0 && i < best) { best = i; type = t; }
  }
  if (!type && /优化[^，。；;\n]{0,10}(?:代码|结构|逻辑|实现|流程|架构|模块)/.test(lower)) {
    type = "refactor";
  }
  return type;
}

// NUL separated, so non-ASCII names, spaces and quotes survive (a
// newline-separated format could not represent them).
// File targets arrive as CLI arguments (--changed/--diff/--sensitive/
// --ai-status, written by the hook), not environment variables: the
// registration carries the agent id as arguments already.
function argValue(name) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : "";
}

function changedFiles() {
  const file = argValue("--changed");
  if (!file) return [];
  try {
    return fs.readFileSync(nativePath(file), "utf8").split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

function readDiff() {
  const file = argValue("--diff");
  if (!file) return "";
  try { return fs.readFileSync(nativePath(file), "utf8"); } catch { return ""; }
}

// Two sources feed SENSITIVE_OUT: a deterministic scan of added diff lines
// (runs even when the model is unavailable) and the model's own judgement.
// Every reported path is resolved against the exact staged list first.
const MAX_SENSITIVE = 50;

// Only high-confidence signatures. A deterministic hit unstages a file from
// every checkpoint, so generic `password = "..."`-style patterns would drop
// ordinary code and fixtures; judgement calls stay with the model.
const SENSITIVE_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bASIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  // Credentials in a URL, but not the placeholder passwords docs use
  // (`user:password@host`). Redis often leaves the user part empty.
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|amqps):\/\/[^\s:@/]*:(?!password\b|passwd\b|secret\b|changeme\b|example\b)[^\s@/]{8,}@/i
];

// The model may answer with Windows separators, a "./" prefix or different
// case; git always reports forward slashes and the recorded spelling.
function normalizeRepoPath(value) {
  return String(value == null ? "" : value)
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "");
}

function pathKey(file) {
  const p = normalizeRepoPath(file);
  return process.platform === "win32" ? p.toLowerCase() : p;
}

// Unmatched entries are only counted, so a separator/case mismatch shows up
// as a diagnostic instead of looking like "nothing sensitive".
function matchStaged(values) {
  const staged = new Map();
  for (const file of changedFiles()) {
    const key = pathKey(file);
    if (!staged.has(key)) staged.set(key, file);
  }
  const seen = new Set();
  const files = [];
  const unmatched = [];
  for (const value of (Array.isArray(values) ? values : [])) {
    const raw = String(value == null ? "" : value).trim();
    if (!raw) continue;
    // The path itself wins; a model that saw a rename diff may instead answer
    // "old -> new", so both sides are tried as a fallback.
    const arrow = raw.indexOf("->");
    const candidates = arrow >= 0
      ? [raw, raw.slice(0, arrow), raw.slice(arrow + 2)]
      : [raw];
    let hit = "";
    for (const candidate of candidates) {
      hit = staged.get(pathKey(candidate)) || "";
      if (hit) break;
    }
    if (!hit) {
      if (unmatched.length < 20) unmatched.push(clip(raw, 200));
      continue;
    }
    const key = pathKey(hit);
    if (seen.has(key)) continue;
    seen.add(key);
    files.push(hit);
  }
  return { files, unmatched };
}

function collectSensitive(obj) {
  return matchStaged(obj && obj.sensitiveFiles);
}

// Split a unified diff into per-file lists of added lines. A `+++` line is a
// header only directly after its `---` pair, and `+` lines count only inside a
// hunk, so added content beginning with "+++ " is not mistaken for a header.
function parseDiffAdditions(diff) {
  const files = [];
  let current = null;
  let inHunk = false;
  let minusHeader = false;
  for (const line of String(diff || "").split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      minusHeader = false;
      current = null;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith("@@")) { inHunk = true; minusHeader = false; continue; }
      if (line.startsWith("--- ")) { minusHeader = true; continue; }
      if (line.startsWith("+++ ") && minusHeader) {
        const header = line.slice(4).replace(/\t$/, "");
        current = null;
        if (header !== "/dev/null") {
          current = { path: header.replace(/^b\//, ""), lines: [] };
          files.push(current);
        }
      }
      minusHeader = false;
      continue;
    }
    if (current && line.startsWith("+")) current.lines.push(line.slice(1));
  }
  return files;
}

function scanSensitiveDiff(diff) {
  const hits = [];
  for (const file of parseDiffAdditions(diff)) {
    if (file.lines.some(line => SENSITIVE_PATTERNS.some(re => re.test(line)))) {
      hits.push(file.path);
    }
  }
  return matchStaged(hits).files;
}

// Model screening input: added lines only, grouped by file, so the prompt
// budget covers far more files than the raw diff. Paths with no added lines
// (deletions, pure renames, binaries) are absent; the screen can still flag
// them by name from FILE_LIST.
const SCREEN_VIEW_CAP = 12000;

function addedLinesView(diff, cap) {
  const limit = cap || SCREEN_VIEW_CAP;
  const blocks = [];
  let used = 0;
  let truncated = false;
  for (const file of parseDiffAdditions(diff)) {
    if (!file.lines.length) continue;
    const block = "文件: " + file.path + "\n" +
      file.lines.map(line => "  " + line).join("\n");
    if (used + block.length > limit) {
      const room = limit - used;
      if (room > 80) blocks.push(block.slice(0, room) + "\n…");
      truncated = true;
      break;
    }
    blocks.push(block);
    used += block.length + 1;
  }
  return { text: blocks.join("\n\n"), truncated };
}

function writeSensitive(files) {
  const out = argValue("--sensitive");
  if (!out || !files.length) return;
  try { fs.writeFileSync(out, files.join("\n") + "\n", "utf8"); } catch {}
}

// modelResult is null when the screening call was disabled, unavailable or failed.
function recordSensitive(modelResult, screenInfo) {
  const model = modelResult && Array.isArray(modelResult.files) ? modelResult.files : [];
  const merged = [];
  const seen = new Set();
  for (const file of [...localSensitive, ...model]) {
    const key = pathKey(file);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(file);
  }
  const capped = merged.slice(0, MAX_SENSITIVE);
  scanState = {
    screened: modelResult ? "model+local" : "local",
    local: localSensitive.length,
    model: model.length,
    unmatched: modelResult && Array.isArray(modelResult.unmatched)
      ? modelResult.unmatched.length : 0,
    truncated: merged.length > MAX_SENSITIVE,
    excluded: capped.length,
    screen: screenInfo || { status: "pending" }
  };
  writeSensitive(capped);
  // The message call may have written its status before the screening call
  // finished (they run concurrently); rewrite it with the completed summary.
  if (lastAiStatus) writeAiStatus(lastAiStatus);
  return capped;
}

// The AI status record stays free of secrets: only identities, endpoints
// (query stripped), timings and error messages go in; never API keys, tokens
// or the model's response text.
let aiStatusWritten = false;
// Last message-status object, kept so a screening result that lands after the
// message finished can re-embed the final scanState into the same record.
let lastAiStatus = null;

// Set by main() before the model calls. The embedded summary carries counts
// only (never paths or content): "found nothing" is not "never screened".
let localSensitive = [];
let scanState = null;

function clip(value, max) {
  const text = String(value == null ? "" : value)
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-…")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1…")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "…")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join("") + "…" : text;
}

// Endpoints can carry credentials in userinfo or a query string; record only
// origin + path.
function safeUrl(value) {
  const raw = String(value || "");
  try {
    const u = new URL(raw);
    return u.origin + u.pathname;
  } catch {
    return raw.replace(/[?#].*$/, "");
  }
}

function writeAiStatus(obj) {
  aiStatusWritten = true;
  lastAiStatus = obj;
  const out = argValue("--ai-status");
  if (!out) return;
  let json;
  try {
    json = JSON.stringify(scanState ? { ...obj, sensitive: scanState } : obj);
  } catch { return; }
  if (json.length > 4000) {
    json = JSON.stringify({
      status: obj.status,
      reason: "diagnostic record omitted (too large)",
      sensitive: scanState || undefined
    });
  }
  try { fs.writeFileSync(out, json + "\n", "utf8"); } catch {}
}

function addNote(notes, source, reason) {
  if (Array.isArray(notes)) notes.push({ source, reason: clip(reason, 200) });
}

function describeFetchError(err, timeoutMs) {
  const cause = err && err.cause;
  const text = String((err && (err.message || err.name)) ||
    (cause && cause.message) || "request failed");
  const aborted = (err && err.name === "AbortError") ||
    /\babort(?:ed)?\b/i.test(text) ||
    !!(cause && /\babort(?:ed)?\b/i.test(String(cause.message || "")));
  if (aborted) return "timeout after " + timeoutMs + " ms";
  let msg = text;
  if (cause) {
    const bits = [];
    if (cause.code) bits.push(String(cause.code));
    if (cause.message && cause.message !== msg) bits.push(String(cause.message));
    if (bits.length) msg += " (" + bits.join(": ") + ")";
  }
  return clip(msg, 200);
}

async function httpErrorDetail(res) {
  let detail = "";
  try {
    const body = (await res.text()).trim();
    if (body) {
      try {
        const parsed = JSON.parse(body);
        const err = parsed && (parsed.error || parsed);
        detail = (err && typeof err === "object" && (err.message || err.type)) ||
          (typeof err === "string" ? err : "") || body;
      } catch {
        detail = body;
      }
    }
  } catch {}
  detail = clip(detail, 200);
  return "HTTP " + res.status + (res.statusText ? " " + res.statusText : "") +
    (detail ? ": " + detail : "");
}

function pushAttempt(attempts, attempt) {
  if (attempts.length < 12) attempts.push(attempt);
}

// Windows node cannot stat Git-Bash style /c/... paths, which hand-written
// payloads and prompt-supplied key paths sometimes use; real agent payloads
// send native paths.
function nativePath(file) {
  let out = String(file || "");
  if (process.platform === "win32") {
    const m = /^\/([a-z])\/(.*)$/i.exec(out);
    const cyg = /^\/cygdrive\/([a-z])\/(.*)$/i.exec(out);
    if (m) out = m[1].toUpperCase() + ":/" + m[2];
    else if (cyg) out = cyg[1].toUpperCase() + ":/" + cyg[2];
    else if (out === "/tmp" || out.startsWith("/tmp/")) {
      out = path.join(os.tmpdir(), out.slice(5).replace(/^[\\/]/, ""));
    }
  }
  return out;
}

// The only model transport: a manually configured endpoint. A settings-only or
// partial config records one diagnostic; without url + key (or key-file) +
// model no request is made.
function loadManualProvider(notes, settings) {
  const resolved = settings || runtimeSettings();
  if (resolved.manual) return { ...resolved.manual, source: "manual" };
  for (const problem of resolved.problems) addNote(notes, "manual", problem);
  if (resolved.manualIncomplete) {
    addNote(notes, "manual",
      "config.json has an incomplete manual endpoint (need url, key or key-file, and model): " +
      resolved.file);
  } else {
    addNote(notes, "manual", NO_ENDPOINT_NOTE);
  }
  return null;
}

function loadProvider(notes, settings) {
  return loadManualProvider(notes, settings);
}

// A bounded file list for prompts; the whitelist that validates the model's
// answer always covers every staged path, not just the listed ones.
function promptFileList(limit) {
  const files = changedFiles();
  const listed = files.slice(0, limit);
  const lines = listed.slice();
  if (files.length > listed.length) {
    lines.push("…另有 " + (files.length - listed.length) + " 个文件未列出");
  }
  return lines;
}

// Message prompt: only the agent's final reply and the staged file names. The
// diff is deliberately absent (it exists for screening, which has its own call).
function buildMessagePrompt(text) {
  const clipped = Array.from(text).slice(0, 12000).join("");
  const files = promptFileList(200);
  const prompt = [
    "根据下面的 AGENT_FINAL_MESSAGE（agent 本轮最终回复）生成一条 git 提交信息。要求：",
    "1. type 只能是：" + TYPES.join(", ") + "。",
    "2. subject：使用与 AGENT_FINAL_MESSAGE 相同的主语言概括本轮改动，不超过 40 个字符，不加句号，不要以 type 开头。",
    "3. body：2-5 条要点，每条一句话，概括本轮实际改动和结果；不要复述执行过程；不要输出文件数量、增删行数等 diffstat；不要编造消息中没有的信息。",
    '4. 只输出一个 JSON 对象，不要 markdown 代码块：{"type":"fix","subject":"...","body":["..."]}'
  ];
  if (files.length) prompt.push("", "CHANGED_FILES（本轮暂存的文件路径）:", files.join("\n"));
  prompt.push("", "AGENT_FINAL_MESSAGE:", "<<<", clipped, ">>>");
  return {
    systemText: "你是 git 提交信息生成器，只输出 JSON 对象。",
    userText: prompt.join("\n")
  };
}

// Screening prompt: staged paths plus a compact added-lines view, with a
// recall-biased policy. A false positive costs one file in a checkpoint; a
// false negative leaks a secret. The whitelist bounds what a wrong answer can
// unstage, so "when in doubt, flag it" is safe.
function buildScreenPrompt() {
  const files = promptFileList(200);
  const view = addedLinesView(readDiff());
  const prompt = [
    "检查下面的 FILE_LIST 和 ADDED_LINES（本轮暂存文件的新增行），找出含敏感信息的文件：",
    "API key、access token、私钥/证书、密码或口令、数据库/消息队列连接串、云服务凭据等。",
    "规则：",
    "- 路径必须逐字来自 FILE_LIST，最多 10 个。",
    "- 有疑问就标记：漏报的代价高于误报；无法确定时也放进结果。",
    "- 新增行为空时也可以仅凭文件名判断（例如 .env、id_rsa、credentials.json）。",
    "- 只输出一个 JSON 对象，不要 markdown 代码块：{\"sensitiveFiles\":[]}",
    ""
  ];
  prompt.push("FILE_LIST:", files.length ? files.join("\n") : "(empty)");
  prompt.push("", "ADDED_LINES（仅新增行，可能截断）:", "<<<", view.text || "(none)", ">>>");
  if (view.truncated) prompt.push("（新增行视图已截断，靠后的文件未显示）");
  return {
    systemText: "你是敏感信息筛查器，只输出 JSON 对象。",
    userText: prompt.join("\n")
  };
}

// Reasoning is disabled on every model call. Anthropic takes `thinking`;
// OpenAI-compatible providers disagree on the switch (`reasoning_effort`,
// `enable_thinking`, `thinking`), so the strongest set is tried first and a
// 400/422 that names one of them is retried with a narrower body.
function requestBodies(anthropic, base) {
  if (anthropic) {
    return [
      { ...base, thinking: { type: "disabled" } },
      base
    ];
  }
  return [
    { ...base, reasoning_effort: "none", enable_thinking: false, thinking: { type: "disabled" } },
    { ...base, reasoning_effort: "none" },
    base
  ];
}

function reasoningFieldRejected(status, detail) {
  return (status === 400 || status === 422) &&
    /reasoning|thinking|unknown|unsupported|unrecognized|unexpected|additional/i.test(detail);
}

// Never throws: a failure comes back as { error } so the caller can record it per attempt.
async function httpCall(provider, model, prompt, opts, signal) {
  const anthropic = provider.kind === "anthropic";
  const messages = [
    { role: "system", content: prompt.systemText },
    { role: "user", content: prompt.userText }
  ];
  const headers = { "Content-Type": "application/json" };
  if (anthropic) {
    // Anthropic Messages API; Bearer is sent alongside x-api-key because
    // local proxies differ in which one they check.
    headers["x-api-key"] = provider.key;
    headers["Authorization"] = "Bearer " + provider.key;
    headers["anthropic-version"] = "2023-06-01";
  } else {
    headers["Authorization"] = "Bearer " + provider.key;
  }
  // Anthropic endpoints: disable thinking explicitly. A no-op for the official
  // API (opt-in there), but GLM/Kimi/DeepSeek-style endpoints think by default
  // and burn the time budget before the JSON comes back.
  const base = anthropic
    ? {
        model: model,
        max_tokens: opts.maxTokens,
        temperature: 0.2,
        system: messages[0].content,
        messages: [{ role: "user", content: messages[1].content }]
      }
    : {
        model: model,
        messages,
        temperature: 0.2,
        max_tokens: opts.maxTokens
      };
  const bodies = requestBodies(anthropic, base);
  let failure = "";
  try {
    for (let i = 0; i < bodies.length; i++) {
      const res = await fetch(provider.url, {
        method: "POST",
        headers,
        body: JSON.stringify(bodies[i]),
        signal
      });
      if (!res.ok) {
        failure = await httpErrorDetail(res);
        if (i < bodies.length - 1 && reasoningFieldRejected(res.status, failure)) continue;
        return { error: failure };
      }
      const content = anthropic
        ? ((data => Array.isArray(data && data.content)
            ? data.content.filter(b => b && b.type === "text" && typeof b.text === "string").map(b => b.text).join("")
            : "")(await res.json()))
        : ((data => data && data.choices && data.choices[0] &&
            data.choices[0].message && data.choices[0].message.content)(await res.json()));
      if (typeof content !== "string" || !content.trim()) return { error: "empty response" };
      return { content };
    }
    return { error: failure || "request failed" };
  } catch (err) {
    return { error: describeFetchError(err, opts.timeoutMs) };
  }
}

async function runHttpModels(provider, prompt, opts, accept) {
  const attempts = [];
  const tried = new Set();
  let budgetStopped = false;
  for (const model of provider.models) {
    if (!model || tried.has(model)) continue;
    tried.add(model);
    const budget = opts.deadline - Date.now();
    if (budget < 1000) { budgetStopped = true; break; }
    const attempt = { model };
    const attemptStart = Date.now();
    const timeoutMs = Math.min(opts.perAttemptMs, budget);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await httpCall(provider, model, prompt,
        { maxTokens: opts.maxTokens, timeoutMs }, controller.signal);
      if (res.error) {
        attempt.error = res.error;
      } else {
        const value = accept(parseModelJson(res.content));
        if (value) {
          attempt.ms = Date.now() - attemptStart;
          pushAttempt(attempts, attempt);
          return { value, model, attempts };
        }
        attempt.error = opts.unusable;
      }
    } finally {
      clearTimeout(timer);
    }
    attempt.ms = Date.now() - attemptStart;
    pushAttempt(attempts, attempt);
  }
  return { value: null, model: "", attempts, budgetStopped };
}

function parseModelJson(content) {
  let s = String(content).trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

function validate(obj, fallback) {
  if (!obj || typeof obj !== "object") return null;

  let type = String(obj.type || "").toLowerCase().trim();
  let subject = cleanLine(String(obj.subject || ""));
  subject = subject.replace(new RegExp("^(?:" + TYPES.join("|") + ")(?:\\([^)]*\\))?\\s*[:：]\\s*", "i"), "");
  const chars = Array.from(subject);
  if (chars.length > 60) subject = chars.slice(0, 60).join("") + "…";
  if (!subject) return null;
  if (!TYPES.includes(type)) type = inferTypeFromText(subject) || fallback.type;

  const seen = new Set();
  const body = (Array.isArray(obj.body) ? obj.body : [])
    .map(x => cleanLine(String(x)))
    .filter(x => x && !/files? changed|insertions?\(|deletions?\(|\bdiffstat\b/i.test(x))
    .filter(x => {
      const k = x.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, 5);

  return { type, subject, body };
}

// Per-task model budget: env > config.json > HTTP default. Each task gets the
// full budget; the two tasks run concurrently, so wall-clock is ~1x.
function modelBudget(started, maxTokens, unusable, settings) {
  const perAttemptMs = (settings && settings.aiTimeoutMs) || 8000;
  const totalMs = (settings && settings.aiTotalMs) || 13000;
  return {
    perAttemptMs, totalMs, started, maxTokens, unusable,
    deadline: started + totalMs
  };
}

function modelFailureReason(run) {
  return run.budgetStopped
    ? "total time budget exhausted (AUTOCOMMIT_AI_TOTAL_MS)"
    : "every model attempt failed";
}

function runPrompt(provider, prompt, opts, accept) {
  return runHttpModels(provider, prompt, opts, accept);
}

// A missing or unusable answer prints nothing; the shell hook then writes the
// file-list placeholder.
async function aiDraft(text, settings) {
  const disabled = noAiReason(settings);
  if (disabled) {
    writeAiStatus({ status: "disabled", reason: disabled });
    return null;
  }
  if (!text.trim()) {
    writeAiStatus({ status: "skipped", reason: "empty agent final message" });
    return null;
  }
  const notes = [];
  const provider = loadProvider(notes, settings);
  if (!provider) {
    writeAiStatus({
      status: "unavailable",
      reason: "no manual LLM endpoint configured",
      agent: String(process.env.AUTOCOMMIT_AGENT || "unknown"),
      checked: notes
    });
    return null;
  }

  const started = Date.now();
  const opts = modelBudget(started, 600,
    "response was not usable commit JSON", settings);
  const run = await runPrompt(provider, buildMessagePrompt(text), opts,
    raw => validate(raw, { type: "chore" }));
  const base = {
    source: provider.source,
    transport: "http",
    url: safeUrl(provider.url)
  };
  if (run.value) {
    writeAiStatus({
      status: "ok", ...base, model: run.model,
      ms: Date.now() - started, attempts: run.attempts
    });
    return run.value;
  }
  writeAiStatus({
    status: "error", reason: modelFailureReason(run), ...base,
    ms: Date.now() - started, attempts: run.attempts
  });
  return null;
}

// A failure here leaves the message task and the deterministic scan untouched.
async function aiScreen(settings) {
  try {
    const started = Date.now();
    const disabled = noAiReason(settings);
    if (disabled) {
      recordSensitive(null, { status: "disabled", reason: disabled });
      return;
    }
    const screenDisabled = noAiScreenReason(settings);
    if (screenDisabled) {
      recordSensitive(null, { status: "disabled", reason: screenDisabled });
      return;
    }
    if (!changedFiles().length) {
      recordSensitive(null, { status: "skipped", reason: "no staged files" });
      return;
    }
    const provider = loadProvider([], settings);
    if (!provider) {
      recordSensitive(null, {
        status: "unavailable",
        reason: "no manual LLM endpoint configured"
      });
      return;
    }
    const opts = modelBudget(started, 200,
      "response was not usable screening JSON", settings);
    const run = await runPrompt(provider, buildScreenPrompt(), opts,
      raw => (raw && Array.isArray(raw.sensitiveFiles) ? collectSensitive(raw) : null));
    const base = { transport: "http", ms: Date.now() - started };
    if (run.value) {
      recordSensitive(run.value, { status: "ok", model: run.model, ...base });
    } else {
      recordSensitive(null, {
        status: "error",
        reason: modelFailureReason(run),
        attempts: run.attempts,
        ...base
      });
    }
  } catch (err) {
    recordSensitive(null, {
      status: "error",
      reason: "screening crashed: " + clip((err && err.message) || err, 200)
    });
  }
}

function formatMessage(draft) {
  const lines = [draft.type + ": " + draft.subject];
  if (draft.body && draft.body.length) {
    lines.push("");
    for (const item of draft.body) lines.push("- " + item);
  }
  return lines.join("\n") + "\n";
}

async function main() {
  const text = readPayload();
  // Resolve env/config once so both model tasks share the same settings and
  // budget instead of reading the file twice concurrently.
  const settings = runtimeSettings();
  // The deterministic screen runs independently of the model calls, so an
  // unavailable, disabled or timed-out model cannot turn the screening off.
  localSensitive = scanSensitiveDiff(readDiff());
  recordSensitive(null, { status: "pending" });
  // Start the screen first so the two calls overlap; neither can make the
  // other fail.
  const screen = aiScreen(settings);
  const draft = await aiDraft(text, settings);
  await screen;
  // No draft means no stdout: the shell builds the fallback after both
  // exclusion layers, so the message can never name a file the gate removed.
  if (draft) process.stdout.write(formatMessage(draft));
}

if (require.main === module) {
  // Never fail the hook: any unexpected error falls back to the shell's generic
  // subject. The failure still goes into the AI status record so last-run.json
  // can explain the placeholder.
  main().catch(err => {
    if (!aiStatusWritten) {
      writeAiStatus({
        status: "error",
        reason: "message helper crashed: " + clip((err && err.message) || err, 200)
      });
    }
  });
}

module.exports = {
  parsePayload, loadProvider, runtimeSettings, noAiReason, noAiScreenReason,
  collectSensitive
};
