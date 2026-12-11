#!/usr/bin/env node
// Agent Stop hook (ZCode, WorkBuddy, ...): commit workspace changes once per
// agent turn; see references/safety.md and references/troubleshooting.md for
// the message fallback, the sensitive-file gate and failure reporting.
// Nothing else is written to stdout: hook stdout is parsed as strict JSON, and
// non-zero exits are recorded as hook failures. The host id is passed
// explicitly (`--agent <id>`, baked into the registration by install.cjs); a
// run without it has no identity and exits silently.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const WIN = process.platform === "win32";

// Convert Git-Bash style POSIX paths (/c/..., /tmp/...) to native form on
// Windows; other platforms pass through unchanged.
function nativePath(p) {
  if (!WIN || typeof p !== "string") return p;
  let m = /^\/cygdrive\/([a-zA-Z])\/(.*)$/.exec(p);
  if (m) return m[1].toUpperCase() + ":\\" + m[2].replace(/\//g, "\\");
  m = /^\/([a-zA-Z])\/(.*)$/.exec(p);
  if (m) return m[1].toUpperCase() + ":\\" + m[2].replace(/\//g, "\\");
  if (p === "/tmp" || p.startsWith("/tmp/")) {
    return path.join(os.tmpdir(), p.slice(4).replace(/\//g, "\\"));
  }
  return p;
}

// --- Host agent -------------------------------------------------------------
// Identity comes from the registration, not the environment: install.cjs bakes
// `--agent <id>` into the registered command, so the id here is authoritative
// even when the parent environment carries another host's markers. Manual hook
// runs may pass it by hand. No id means no identity — exit silently rather
// than guess.
function agentFromArgv(argv) {
  const i = argv.indexOf("--agent");
  if (i !== -1 && argv[i + 1]) return argv[i + 1];
  const inline = /^--agent=(.+)$/.exec(argv[0] || "");
  return inline ? inline[1] : "";
}
const agent = agentFromArgv(process.argv.slice(2));
if (!agent) process.exit(0);

// Antigravity (agy) requires every Stop hook invocation — including early
// no-ops and failures — to emit valid JSON ({"decision":"allow"}) on stdout.
// A single exit hook releases our lock (if held) and emits that response once.
let heldLock = "";
let agyAllowEmitted = 0;
process.on("exit", () => {
  if (heldLock) {
    try { fs.rmSync(heldLock, { recursive: true, force: true }); } catch {}
  }
  if (agent === "agy" && !agyAllowEmitted) {
    process.stdout.write('{"decision":"allow"}\n');
  }
});

const scriptDir = __dirname;

// --- Paused: exit before any git or state work ---------------------------------
if (fs.existsSync(path.join(scriptDir, "disabled.json"))) process.exit(0);

// --- Failure visibility ------------------------------------------------------
// The hook must never block the turn, so it always exits 0; real failures are
// reported through last-run.json and auto-commit.log instead. AUTOCOMMIT_STATE_DIR
// is a test/debug override; installed hooks use their own asset directory.
let stateDir = process.env.AUTOCOMMIT_STATE_DIR || scriptDir;
try { fs.mkdirSync(stateDir, { recursive: true }); } catch { stateDir = scriptDir; }
const stateFile = path.join(stateDir, "last-run.json");
const logFile = path.join(stateDir, "auto-commit.log");

const jsonEscape = v =>
  String(v)
    .replace(/[\r\n\t]/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .slice(0, 500)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');

let notifyStdout = agent === "claude" || agent === "qoder" ? 1 : 0;
if (process.env.AUTOCOMMIT_NOTIFY_STDOUT === "1") notifyStdout = 1;
if (process.env.AUTOCOMMIT_NOTIFY_STDOUT === "0") notifyStdout = 0;

// ISO 8601 timestamp in local time with its UTC offset, e.g.
// 2026-11-25T21:49:20+08:00; a plain UTC time would read hours off the clock.
function isoNow() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const absOff = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(absOff / 60))}:${pad(absOff % 60)}`;
}

function recordRun(status, stage = "", detail = "", ai = "", skipped = "") {
  const ts = isoNow();
  const skipJson = skipped ? `,"skipped":"${jsonEscape(skipped)}"` : "";
  let json;
  if (status === "ok") {
    json = `{"at":"${ts}","status":"ok","agent":"${jsonEscape(agent)}"${skipJson}${ai}}`;
  } else {
    json = `{"at":"${ts}","status":"error","agent":"${jsonEscape(agent)}","stage":"${jsonEscape(stage)}","detail":"${jsonEscape(detail)}"${ai}}`;
  }
  try {
    const tmp = `${stateFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, json + "\n");
    fs.renameSync(tmp, stateFile);
  } catch {}
}

function reportFailure(stage, detail, ai = "") {
  const ts = isoNow();
  try {
    fs.appendFileSync(logFile, `${ts} [${agent}] ${stage}: ${jsonEscape(detail)}\n`);
    const lines = fs.readFileSync(logFile, "utf8").split("\n");
    if (lines.length > 200) {
      const tmp = `${logFile}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, lines.slice(-200).join("\n"));
      fs.renameSync(tmp, logFile);
    }
  } catch {}
  recordRun("error", stage, detail, ai);
  if (notifyStdout) {
    process.stdout.write(`{"systemMessage":"${jsonEscape(`⚠ auto-commit failed (${stage}): ${detail}`)}","suppressOutput":true}\n`);
    agyAllowEmitted = 1;
  }
}

const reportSuccess = (ai = "", skipped = "") => recordRun("ok", "", "", ai, skipped);

// Run git; returns { status, stdout } like spawnSync but with errors captured.
function git(args, opts = {}) {
  const res = spawnSync("git", args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    ...opts
  });
  return {
    status: res.status === null ? 1 : res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || ""
  };
}

// A missing git binary is a real failure. "Not a git work tree" is an expected
// skip: user-scope hooks also run in projects that are not repositories.
{
  const probe = spawnSync("git", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    reportFailure("git", "git not found on PATH");
    process.exit(0);
  }
}

// Read the Stop hook payload (JSON on stdin); a TTY means it was run by hand.
let hookInput = "";
if (!process.stdin.isTTY) {
  try { hookInput = fs.readFileSync(0, "utf8"); } catch {}
}

let payload = null;
if (hookInput) {
  try { payload = JSON.parse(hookInput); } catch {}
}

// A host re-enters Stop after another Stop hook blocked the turn and marks the
// payload stop_hook_active: true (Claude Code/WorkBuddy) or continuationActive:
// true (Antigravity); such an event would checkpoint work that is still in
// flight. The check is field-driven, so hosts that omit it are unaffected.
if (payload && (payload.stop_hook_active === true || payload.continuationActive === true)) {
  process.exit(0);
}

// Resolve the agent's workspace directory: desktop hosts export *_PROJECT_DIR,
// but Antigravity (agy) starts the hook in the hooks.json folder and passes the
// agent's cwd and workspacePaths in the stdin payload instead. Kimi Code
// exports no project variable to hook processes at all, so it always takes the
// payload path (its cwd is the workspace either way).
let projectDir = "";
if (agent !== "agy" && agent !== "kimi") {
  projectDir = process.env.ZCODE_PROJECT_DIR ||
    process.env.WORKBUDDY_PROJECT_DIR ||
    process.env.CODEBUDDY_PROJECT_DIR ||
    process.env.QODER_PROJECT_DIR ||
    process.env.CLAUDE_PROJECT_DIR ||
    process.env.MINIMAX_PROJECT_DIR || "";
}
if (!projectDir && payload) {
  projectDir = (typeof payload.cwd === "string" && payload.cwd) ||
    (Array.isArray(payload.workspacePaths) &&
      typeof payload.workspacePaths[0] === "string" && payload.workspacePaths[0]) || "";
}
projectDir = nativePath(projectDir || process.cwd());
try {
  process.chdir(projectDir);
} catch {
  reportFailure("project directory", `cannot enter ${projectDir}`);
  process.exit(0);
}
if (git(["rev-parse", "--is-inside-work-tree"]).status !== 0) process.exit(0);

// Never interfere with an in-progress merge/rebase/am or unresolved conflicts.
const gitRes = git(["rev-parse", "--git-dir"]);
if (gitRes.status !== 0) process.exit(0);
const gitdir = gitRes.stdout.trim();
for (const marker of [
  path.join(gitdir, "MERGE_HEAD"),
  path.join(gitdir, "rebase-merge"),
  path.join(gitdir, "rebase-apply")
]) {
  if (fs.existsSync(marker)) process.exit(0);
}
if (git(["ls-files", "-u"]).stdout.trim()) process.exit(0);
// A detached HEAD would leave the checkpoint unreferenced once HEAD moves on.
if (git(["symbolic-ref", "-q", "HEAD"]).status !== 0) process.exit(0);

if (git(["diff", "--quiet", "HEAD"]).status === 0 &&
    !git(["ls-files", "--others", "--exclude-standard"]).stdout.trim()) {
  process.exit(0);
}

// --- serialize concurrent Stops ---------------------------------------------
// Two sessions in the same repository (or a second Stop while the first is
// still committing) must not race on the index. mkdir is atomic; the pid lets a
// later run reclaim a lock left by a hook that was killed, e.g. by its timeout.
const lockdir = path.join(gitdir, "auto-commit.lock");
function acquireLock() {
  try { fs.mkdirSync(lockdir); return true; } catch {}
  let lockpid = "";
  try { lockpid = fs.readFileSync(path.join(lockdir, "pid"), "utf8").trim(); } catch {}
  if (lockpid) {
    // kill(pid, 0) throws ESRCH for a dead pid on Windows too, so a try/catch
    // probes liveness the same way `kill -0` does in bash.
    try { process.kill(Number(lockpid), 0); return false; } catch (e) {
      if (e.code === "EPERM") return false;
    }
  }
  try { fs.rmSync(lockdir, { recursive: true, force: true }); } catch { return false; }
  try { fs.mkdirSync(lockdir); return true; } catch { return false; }
}
if (!acquireLock()) process.exit(0);
try { fs.writeFileSync(path.join(lockdir, "pid"), String(process.pid) + "\n"); } catch {}
heldLock = lockdir;

let addRes = git(["add", "-A"]);
if (addRes.status !== 0) {
  // A parallel git process can hold index.lock briefly; retry once before
  // treating the stage step as a real failure.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  addRes = git(["add", "-A"]);
}
if (addRes.status !== 0) {
  reportFailure("git add", (addRes.stderr || addRes.stdout).trim());
  process.exit(0);
}
// git diff --quiet exits 0 for "no staged changes" and 1 for "changes staged";
// anything above 1 is an error worth reporting.
const diffRes = git(["diff", "--cached", "--quiet"]);
if (diffRes.status === 0) process.exit(0);  // nothing stageable changed
if (diffRes.status > 1) {
  reportFailure("git diff --cached", `exit ${diffRes.status}: ${(diffRes.stderr || diffRes.stdout).trim()}`);
  process.exit(0);
}

// --- sensitive-file gate, layer 1 --------------------------------------------
// Unstage obvious secret files by name. GIT_LITERAL_PATHSPECS keeps file names
// with glob metacharacters from matching more than themselves.
// Paths come from `-z` output: git's default C-style quoting turns a non-ASCII
// name into an escaped, quoted string that neither the regexes nor `git reset`
// can match, so such a secret file used to slip through silently.
let gateFailed = "";

// `git reset` exits 0 even when the pathspec matched nothing, so confirm the
// path actually left the index before reporting it as excluded - otherwise a
// name git cannot resolve would be listed as excluded while staying staged.
function unstagePath(f) {
  const r1 = git(["reset", "-q", "--", f], {
    env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" }
  });
  if (r1.status !== 0) return false;
  return git(["diff", "--cached", "--quiet", "--", f], {
    env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" }
  }).status === 0;
}

const sensitiveNameRes = git(["diff", "--cached", "--name-only", "-z"]);
const stagedNames = sensitiveNameRes.stdout.split("\0").filter(Boolean);
const sensitivePatterns = [
  /(^|\/)\.env($|\.)/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)($|\.)/i,
  /(^|\/)(credentials?|secrets?)\.(json|ya?ml|toml|ini|txt)$/i,
  /(^|\/)service[-_]?account[-_0-9]*\.json$/i,
  /(^|\/)\.(npmrc|pypirc|netrc)$/i
];
const allowPatterns = [/(^|\/)\.env\.(example|sample|template|dist|defaults)$/i];
const sensitiveNames = stagedNames.filter(f =>
  sensitivePatterns.some(re => re.test(f)) &&
  !allowPatterns.some(re => re.test(f)));
for (const f of sensitiveNames) {
  if (!unstagePath(f)) gateFailed += f + "\n";
}
// Record the run with the skip reason instead of leaving an older outcome in last-run.json.
const remaining = git(["diff", "--cached", "--name-only", "-z"]).stdout;
if (!remaining.split("\0").filter(Boolean).length) {
  reportSuccess("", "sensitive");
  process.exit(0);
}

// --- helper invocation -------------------------------------------------------
const helper = path.join(scriptDir, "auto-commit-msg.cjs");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-commit-hook-"));
const msgfile = path.join(tmpDir, "msg.txt");
const difffile = path.join(tmpDir, "diff.txt");
const sensitiveOut = path.join(tmpDir, "sensitive.txt");
const aiStatus = path.join(tmpDir, "ai-status.json");
const changedFile = path.join(tmpDir, "changed.txt");

fs.writeFileSync(changedFile, git(["diff", "--cached", "--name-only", "-z"]).stdout);
// Layer 2 input: the staged diff (HEAD vs index), capped at 256 KB for the
// helper's deterministic scan (the model prompt is clipped again inside it).
// core.quotePath=false keeps non-ASCII paths in the +++ headers raw, so a hit
// resolves against the exact staged name.
{
  const d = git(["-c", "core.quotePath=false", "diff", "--cached", "--no-color", "--no-textconv", "--no-ext-diff"]);
  fs.writeFileSync(difffile, (d.stdout || "").slice(0, 262144));
}

let helperOk = 0;
if (fs.existsSync(helper)) {
  const run = spawnSync(process.execPath, [
    helper,
    "--changed", changedFile,
    "--diff", difffile,
    "--sensitive", sensitiveOut,
    "--ai-status", aiStatus
  ], {
    encoding: "utf8",
    input: hookInput,
    maxBuffer: 32 * 1024 * 1024,
    // ELECTRON_RUN_AS_NODE is already part of this process's environment when
    // the hook itself runs under an Electron runtime; a real node ignores it.
    env: process.env
  });
  // The helper writes ai_status last, so a non-empty record means it ran to
  // completion; helper_ok keeps stray stdout out of the message.
  try {
    if (fs.statSync(aiStatus).size > 0) helperOk = 1;
  } catch {}
  if (run.stdout) fs.writeFileSync(msgfile, run.stdout);
} else {
  fs.writeFileSync(aiStatus, '{"status":"unavailable","reason":"auto-commit-msg.cjs not found next to the hook"}\n');
}
try {
  if (!fs.statSync(aiStatus).size) {
    fs.writeFileSync(aiStatus, '{"status":"error","reason":"message helper produced no output"}\n');
  }
} catch {
  fs.writeFileSync(aiStatus, '{"status":"error","reason":"message helper produced no output"}\n');
}

// The helper already bounds and scrubs the "ai" record: only a shape check is
// needed, and a malformed record is dropped instead of corrupting last-run.json.
let aiField = "";
try {
  const raw = fs.readFileSync(aiStatus, "utf8").replace(/[\r\n]/g, "").slice(0, 4096);
  if (/^\{.*\}$/.test(raw)) aiField = `,"ai":${raw}`;
} catch {}

// Layer 2 results; the helper already resolved every path against the staged list.
try {
  const content = fs.readFileSync(sensitiveOut, "utf8");
  for (let f of content.split("\n")) {
    f = f.replace(/\r/g, "");
    if (!f) continue;
    if (!unstagePath(f)) gateFailed += f + "\n";
  }
} catch {}
// Committing anyway would leak it: abort, unstage everything, and surface the failure.
if (gateFailed) {
  reportFailure("sensitive gate", `could not unstage: ${gateFailed.replace(/\n/g, " ").trim()}`, aiField);
  git(["reset", "-q"]);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(0);
}
// Keep the run visible: otherwise last-run.json would still describe an earlier turn.
if (git(["diff", "--cached", "--quiet"]).status === 0) {
  reportSuccess(aiField, "sensitive");
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(0);
}
// No usable model draft: describe what remains in the index. Both exclusion
// layers have run by now, so the message never names a file the gate removed.
try { if (!fs.statSync(msgfile).size) throw new Error("empty"); } catch {
  const listed = git(["-c", "core.quotePath=false", "diff", "--cached", "--name-only"]).stdout;
  const names = listed.split("\n").filter(Boolean).slice(0, 200);
  const count = git(["diff", "--cached", "--name-only", "-z"]).stdout.split("\0").filter(Boolean).length;
  const shown = names.slice(0, 2).map(n => n.replace(/^.*[\\/]/, ""));
  const rest = count > 2 ? count - 2 : 0;
  const more = rest === 1 ? " and 1 more file" : rest > 1 ? ` and ${rest} more files` : "";
  const body = shown.length
    ? `chore: update ${shown.join(", ")}${more}\n`
    : "chore: update workspace\n";
  fs.writeFileSync(msgfile, body);
}

const commitRes = git(["-c", "commit.gpgsign=false", "commit", "-F", msgfile, "--no-verify"]);
if (commitRes.status === 0) {
  reportSuccess(aiField);
} else {
  const commitOutput = (commitRes.stderr || commitRes.stdout).trim();
  if (!/nothing to commit|nothing added to commit|no changes added to commit/.test(commitOutput)) {
    reportFailure("git commit", commitOutput, aiField);
  }
}
try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
process.exit(0);
