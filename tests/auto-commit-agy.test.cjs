// Offline tests for Antigravity (agy) host support, from lib.cjs over the
// install/status/uninstall CLIs to the hook and its message helper.
"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert");
const { spawnSync } = require("node:child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const LIB = path.join(ROOT, "auto-commit-hook", "scripts", "lib.cjs");
const INSTALL = path.join(ROOT, "auto-commit-hook", "scripts", "install.cjs");
const STATUS = path.join(ROOT, "auto-commit-hook", "scripts", "status.cjs");
const UNINSTALL = path.join(ROOT, "auto-commit-hook", "scripts", "uninstall.cjs");
const HELPER = path.join(ROOT, "auto-commit-hook", "hooks", "auto-commit-msg.cjs");
const HOOK = path.join(ROOT, "auto-commit-hook", "hooks", "auto-commit.sh");
const BASH = require(LIB).findBash("agy") || "bash";

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "auto-commit-agy-test-"));
after(() => {
  try { fs.rmSync(WORK, { recursive: true, force: true }); } catch {}
});

let seq = 0;
function tmp() {
  const dir = path.join(WORK, "case-" + (++seq));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(ANTHROPIC_|ANTIGRAVITY_|AGY_|AUTOCOMMIT_|CLAUDE|WORKBUDDY_|ZCODE_|CODEBUDDY_|QODER)/i.test(name)) {
      delete env[name];
    }
  }
  delete env.AI_AGENT;
  return { ...env, ...extra };
}

// Start from a host-free environment: ambient ZCode/Claude/... markers would
// otherwise outrank the case under test.
const MANAGED = /^(ANTHROPIC_|ANTIGRAVITY_|AGY_|AUTOCOMMIT_|CLAUDE|WORKBUDDY_|ZCODE_|CODEBUDDY_|QODER)/i;

function withEnv(patch, fn) {
  const saved = new Map();
  const remember = name => {
    if (!saved.has(name)) saved.set(name, process.env[name]);
  };
  for (const name of Object.keys(process.env)) {
    if (!MANAGED.test(name)) continue;
    remember(name);
    delete process.env[name];
  }
  for (const [key, value] of Object.entries(patch)) {
    remember(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("parseArgs takes an explicit --agent; agy markers are irrelevant to it", () => {
  const lib = require(LIB);
  withEnv({
    ANTIGRAVITY_CONVERSATION_ID: "91569646-15ae-4d21-b33f-776f190d795d"
  }, () => {
    assert.strictEqual(lib.parseArgs(["--agent", "agy"]).agent, "agy");
  });

  withEnv({
    ANTIGRAVITY_AGENT: "1",
    AGY_CLI: "1"
  }, () => {
    assert.throws(() => lib.parseArgs([]), /no --agent given/);
  });

  withEnv({
    ANTIGRAVITY_CONVERSATION_ID: "91569646-15ae-4d21-b33f-776f190d795d",
    CLAUDECODE: "1"
  }, () => {
    // The caller chooses, even when two hosts' markers are visible.
    assert.strictEqual(lib.parseArgs(["--agent", "claude"]).agent, "claude");
    assert.strictEqual(lib.parseArgs(["--agent", "agy"]).agent, "agy");
  });
});

test("agy configPaths target .agents/hooks.json and ~/.gemini/config/hooks.json", () => {
  const lib = require(LIB);
  const project = path.join(WORK, "proj");
  assert.strictEqual(
    lib.configPath({ agent: "agy", scope: "workspace", project }),
    path.join(project, ".agents", "hooks.json")
  );
  assert.strictEqual(
    lib.configPath({ agent: "agy", scope: "user", project }),
    path.join(os.homedir(), ".gemini", "config", "hooks.json")
  );
});

test("named-flat schema installs, reports status, and uninstalls without touching sibling hooks", () => {
  const lib = require(LIB);
  const dir = tmp();
  const home = path.join(dir, "home");
  const project = path.join(dir, "proj");
  const cfg = path.join(project, ".agents", "hooks.json");
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  // Existing sibling probe hook (like .agents/hooks.json in this repo).
  const sibling = {
    "hook-dump": {
      Stop: [{ type: "command", command: "node hook-dump/dump-hook.cjs", timeout: 10 }]
    },
    "hook-dump-lifecycle": {
      enabled: false,
      PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "node hook-dump/dump-hook.cjs", timeout: 10 }] }]
    }
  };
  fs.writeFileSync(cfg, JSON.stringify(sibling, null, 2));

  const env = cleanEnv({
    USERPROFILE: home,
    HOME: home,
    ANTIGRAVITY_CONVERSATION_ID: "conv-1"
  });

  const fakeBash = path.join(dir, process.platform === "win32" ? "bash.exe" : "bash");
  fs.writeFileSync(fakeBash, "");
  try { fs.chmodSync(fakeBash, 0o755); } catch {}
  env.AUTOCOMMIT_BASH = fakeBash;

  const inst = spawnSync(process.execPath, [
    INSTALL, "--agent", "agy", "--scope", "workspace", "--project", project, "--config", cfg, "--json"
  ], { env, encoding: "utf8" });
  assert.strictEqual(inst.status, 0, inst.stderr);

  const installedJson = JSON.parse(fs.readFileSync(cfg, "utf8"));
  assert.deepStrictEqual(installedJson["hook-dump"], sibling["hook-dump"]);
  assert.deepStrictEqual(installedJson["hook-dump-lifecycle"], sibling["hook-dump-lifecycle"]);
  assert.ok(installedJson["auto-commit"]);
  assert.strictEqual(installedJson["auto-commit"].Stop.length, 1);
  assert.strictEqual(installedJson["auto-commit"].Stop[0].type, "command");
  assert.strictEqual(installedJson["auto-commit"].Stop[0].timeout, 30);
  assert.match(installedJson["auto-commit"].Stop[0].command, /auto-commit\.sh/);
  assert.strictEqual(installedJson.hooks, undefined, "agy must not wrap hooks under top-level hooks");

  const inst2 = spawnSync(process.execPath, [
    INSTALL, "--agent", "agy", "--scope", "workspace", "--project", project, "--config", cfg, "--json"
  ], { env, encoding: "utf8" });
  assert.strictEqual(inst2.status, 0, inst2.stderr);
  assert.strictEqual(JSON.parse(fs.readFileSync(cfg, "utf8"))["auto-commit"].Stop.length, 1);

  const st = spawnSync(process.execPath, [
    STATUS, "--agent", "agy", "--project", project, "--scope", "workspace", "--json"
  ], { env, encoding: "utf8" });
  assert.strictEqual(st.status, 0, st.stderr);
  const stObj = JSON.parse(st.stdout);
  assert.strictEqual(stObj.installed, true);
  assert.strictEqual(stObj.enabled, true);
  assert.strictEqual(stObj.bashExists, true);
  assert.strictEqual(stObj.hook.type, "command");
  assert.strictEqual(stObj.hook.timeout, 30);

  installedJson["auto-commit"].enabled = false;
  fs.writeFileSync(cfg, JSON.stringify(installedJson, null, 2));
  assert.strictEqual(lib.namedHookEnabled(installedJson), false);

  const uninst = spawnSync(process.execPath, [
    UNINSTALL, "--agent", "agy", "--scope", "workspace", "--project", project, "--config", cfg, "--purge", "--json"
  ], { env, encoding: "utf8" });
  assert.strictEqual(uninst.status, 0, uninst.stderr);
  const uninstObj = JSON.parse(uninst.stdout);
  assert.strictEqual(uninstObj.removed, 1);
  assert.strictEqual(uninstObj.previousEnabled, null);
  assert.strictEqual(uninstObj.purged, true);

  const afterJson = JSON.parse(fs.readFileSync(cfg, "utf8"));
  assert.strictEqual(afterJson["auto-commit"], undefined);
  assert.deepStrictEqual(afterJson["hook-dump"], sibling["hook-dump"]);
  assert.deepStrictEqual(afterJson["hook-dump-lifecycle"], sibling["hook-dump-lifecycle"]);
});

test("parsePayload reads Antigravity transcriptPath and stops at USER_INPUT boundary", () => {
  const helper = require(HELPER);
  const dir = tmp();
  const transcript = path.join(dir, "transcript_full.jsonl");
  fs.writeFileSync(transcript, [
    JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "old" }),
    JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "old reply" }),
    JSON.stringify({ step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", content: "fix bug" }),
    JSON.stringify({ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file" }] }),
    JSON.stringify({ step_index: 4, source: "MODEL", type: "GENERIC", content: "tool output should be ignored" }),
    JSON.stringify({ step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", content: "Fixed the parsing bug." })
  ].join("\n") + "\n");

  const reply = helper.parsePayload(JSON.stringify({
    hookEventName: "Stop",
    transcriptPath: transcript
  }));
  assert.strictEqual(reply, "Fixed the parsing bug.");

  // If the current turn ended after USER_INPUT with only tool output and no
  // PLANNER_RESPONSE text, do not borrow the previous turn's reply.
  const aborted = path.join(dir, "aborted.jsonl");
  fs.writeFileSync(aborted, [
    JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "old" }),
    JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "old reply" }),
    JSON.stringify({ step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", content: "canceled" }),
    JSON.stringify({ step_index: 3, source: "MODEL", type: "GENERIC", content: "tool output" })
  ].join("\n") + "\n");
  assert.strictEqual(helper.parsePayload(JSON.stringify({ transcriptPath: aborted })), "");
});

test("loadProvider for agy uses only the manual endpoint and ignores ANTHROPIC_*", () => {
  const helper = require(HELPER);
  const dir = tmp();
  const notes = [];
  withEnv({
    AUTOCOMMIT_AGENT: "agy",
    AUTOCOMMIT_CONFIG: path.join(dir, "missing.json"),
    AUTOCOMMIT_NO_AI: undefined,
    AUTOCOMMIT_LLM_URL: undefined,
    AUTOCOMMIT_LLM_KEY: undefined,
    AUTOCOMMIT_LLM_MODEL: undefined,
    ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
    ANTHROPIC_AUTH_TOKEN: "ignored-token",
    ANTHROPIC_MODEL: "ignored-model"
  }, () => {
    const provider = helper.loadProvider(notes, helper.runtimeSettings());
    assert.strictEqual(provider, null);
    assert.strictEqual(notes.length, 1);
    assert.strictEqual(notes[0].source, "manual");
    assert.match(notes[0].reason, /no manual LLM endpoint configured/);
  });
});

function git(repo, args) {
  return spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
}

function initRepo() {
  const repo = tmp();
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "test"]);
  return repo;
}

test("auto-commit.sh handles agy Stop payload from non-repo hook cwd and emits allow JSON", () => {
  const repo = initRepo();
  const hookCwd = tmp();
  const state = tmp();
  fs.writeFileSync(path.join(repo, "app.js"), "console.log(1);\n");

  const payload = JSON.stringify({
    conversationId: "91569646-15ae-4d21-b33f-776f190d795d",
    workspacePaths: [repo],
    cwd: repo,
    hookEventName: "Stop",
    continuationActive: false,
    terminationReason: "NO_TOOL_CALL"
  });

  const res = spawnSync(BASH, [HOOK], {
    cwd: hookCwd,
    encoding: "utf8",
    timeout: 30000,
    input: payload,
    env: cleanEnv({
      AUTOCOMMIT_AGENT: "agy",
      AUTOCOMMIT_NODE: process.execPath,
      AUTOCOMMIT_STATE_DIR: state,
      ANTIGRAVITY_CONVERSATION_ID: "91569646-15ae-4d21-b33f-776f190d795d"
    })
  });

  assert.strictEqual(res.status, 0, res.stderr);
  assert.deepStrictEqual(JSON.parse(res.stdout.trim()), { decision: "allow" });
  const subject = git(repo, ["log", "-1", "--format=%s"]).stdout.trim();
  assert.strictEqual(subject, "chore: update app.js");
  const lastRun = JSON.parse(fs.readFileSync(path.join(state, "last-run.json"), "utf8"));
  assert.strictEqual(lastRun.agent, "agy");
  assert.strictEqual(lastRun.status, "ok");
});

test("auto-commit.sh skips continuationActive:true and still emits allow JSON for agy", () => {
  const repo = initRepo();
  const state = tmp();
  fs.writeFileSync(path.join(repo, "app.js"), "console.log(1);\n");

  const res = spawnSync(BASH, [HOOK], {
    cwd: tmp(),
    encoding: "utf8",
    timeout: 30000,
    input: JSON.stringify({
      cwd: repo,
      workspacePaths: [repo],
      hookEventName: "Stop",
      continuationActive: true
    }),
    env: cleanEnv({
      AUTOCOMMIT_AGENT: "agy",
      AUTOCOMMIT_NODE: process.execPath,
      AUTOCOMMIT_STATE_DIR: state,
      ANTIGRAVITY_CONVERSATION_ID: "conv-cont"
    })
  });

  assert.strictEqual(res.status, 0, res.stderr);
  assert.deepStrictEqual(JSON.parse(res.stdout.trim()), { decision: "allow" });
  assert.strictEqual(git(repo, ["log", "--oneline"]).stdout.trim(), "");
});
