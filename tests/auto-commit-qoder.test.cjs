// Offline tests for Qoder host support across lib.cjs, install/status/uninstall
// CLIs, auto-commit-msg.cjs and auto-commit.sh. Payload and env markers mirror
// the real capture in .qoder/hook-dump/last-stop.json.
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
const BASH = require(LIB).findBash("qoder") || "bash";

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "auto-commit-qoder-test-"));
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

function withEnv(patch, fn) {
  const keys = Object.keys(patch);
  const saved = {};
  for (const key of keys) {
    saved[key] = process.env[key];
    if (patch[key] === undefined) delete process.env[key];
    else process.env[key] = patch[key];
  }
  try {
    return fn();
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

const NO_QODER = {
  QODER_PROJECT_DIR: undefined,
  QODER_HOOK_SOURCE: undefined,
  QODER_CLI: undefined,
  QODER_CONFIG_DIR: undefined,
  QODER_HOME: undefined
};

test("detectAgent identifies qoder from QODER_* markers and yields to claude", () => {
  const lib = require(LIB);
  withEnv({
    ...NO_QODER,
    QODER_PROJECT_DIR: "C:/src/skill",
    CLAUDECODE: undefined,
    CLAUDE_PROJECT_DIR: "C:/src/skill",
    ZCODE_SESSION_ID: undefined,
    WORKBUDDY_APP_PATH: undefined,
    ANTIGRAVITY_CONVERSATION_ID: undefined
  }, () => {
    assert.strictEqual(lib.detectAgent(), "qoder");
  });

  // The tool-shell env has QODER_CLI/QODER_HOME but no QODER_PROJECT_DIR.
  withEnv({
    ...NO_QODER,
    QODER_CLI: "1",
    QODER_HOME: "C:/Users/test/.qoder",
    CLAUDECODE: undefined,
    ZCODE_SESSION_ID: undefined,
    WORKBUDDY_APP_PATH: undefined,
    ANTIGRAVITY_CONVERSATION_ID: undefined
  }, () => {
    assert.strictEqual(lib.detectAgent(), "qoder");
  });

  // A Claude session inside a Qoder terminal keeps CLAUDECODE; claude wins.
  withEnv({
    ...NO_QODER,
    QODER_HOME: "C:/Users/test/.qoder",
    CLAUDECODE: "1"
  }, () => {
    assert.strictEqual(lib.detectAgent(), "claude");
  });

  withEnv({
    ...NO_QODER,
    CLAUDECODE: undefined,
    CLAUDE_PROJECT_DIR: undefined,
    ZCODE_SESSION_ID: undefined,
    WORKBUDDY_APP_PATH: undefined,
    ANTIGRAVITY_CONVERSATION_ID: undefined
  }, () => {
    assert.strictEqual(lib.detectAgent(), lib.FALLBACK_AGENT);
  });
});

test("qoder configPaths target .qoder/settings.local.json and ~/.qoder/settings.json", () => {
  const lib = require(LIB);
  const project = path.join(WORK, "proj");
  assert.strictEqual(
    lib.configPath({ agent: "qoder", scope: "workspace", project }),
    path.join(project, ".qoder", "settings.local.json")
  );
  assert.strictEqual(
    lib.configPath({ agent: "qoder", scope: "user", project }),
    path.join(os.homedir(), ".qoder", "settings.json")
  );
  assert.deepStrictEqual(lib.mergedSettingsFiles("qoder", project), [
    path.join(os.homedir(), ".qoder", "settings.json"),
    path.join(project, ".qoder", "settings.json"),
    path.join(project, ".qoder", "settings.local.json")
  ]);
});

test("command-flat-claude schema installs, reports status, and uninstalls without touching sibling hooks", () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  const project = path.join(dir, "proj");
  const cfg = path.join(project, ".qoder", "settings.local.json");
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  // Existing sibling probe hook (like .qoder/settings.local.json in this repo).
  const sibling = {
    hooks: {
      Stop: [{
        hooks: [{
          type: "command",
          name: "qoder-hook-dump",
          command: "node C:/src/skill/.qoder/hook-dump/dump-hook.cjs",
          timeout: 10
        }]
      }]
    }
  };
  fs.writeFileSync(cfg, JSON.stringify(sibling, null, 2));

  const env = cleanEnv({
    USERPROFILE: home,
    HOME: home,
    QODER_PROJECT_DIR: project
  });

  const fakeBash = path.join(dir, process.platform === "win32" ? "bash.exe" : "bash");
  fs.writeFileSync(fakeBash, "");
  try { fs.chmodSync(fakeBash, 0o755); } catch {}
  env.AUTOCOMMIT_BASH = fakeBash;

  const inst = spawnSync(process.execPath, [
    INSTALL, "--agent", "qoder", "--scope", "workspace", "--project", project, "--config", cfg, "--json"
  ], { env, encoding: "utf8" });
  assert.strictEqual(inst.status, 0, inst.stderr);

  const installedJson = JSON.parse(fs.readFileSync(cfg, "utf8"));
  assert.deepStrictEqual(installedJson.hooks.Stop[0], sibling.hooks.Stop[0]);
  assert.strictEqual(installedJson.hooks.Stop.length, 2);
  const ours = installedJson.hooks.Stop[1].hooks[0];
  assert.strictEqual(ours.type, "command");
  assert.strictEqual(ours.timeout, 30);
  assert.match(ours.command, /auto-commit\.sh/);
  assert.strictEqual(installedJson.hooks.enabled, undefined, "qoder must not set hooks.enabled");

  // Re-install is idempotent.
  const inst2 = spawnSync(process.execPath, [
    INSTALL, "--agent", "qoder", "--scope", "workspace", "--project", project, "--config", cfg, "--json"
  ], { env, encoding: "utf8" });
  assert.strictEqual(inst2.status, 0, inst2.stderr);
  assert.strictEqual(JSON.parse(fs.readFileSync(cfg, "utf8")).hooks.Stop.length, 2);

  const st = spawnSync(process.execPath, [
    STATUS, "--agent", "qoder", "--project", project, "--scope", "workspace", "--json"
  ], { env, encoding: "utf8" });
  assert.strictEqual(st.status, 0, st.stderr);
  const stObj = JSON.parse(st.stdout);
  assert.strictEqual(stObj.installed, true);
  assert.strictEqual(stObj.hookCount, 1);
  assert.strictEqual(stObj.bashExists, true);
  assert.strictEqual(stObj.hook.type, "command");
  assert.strictEqual(stObj.hook.timeout, 30);

  const uninst = spawnSync(process.execPath, [
    UNINSTALL, "--agent", "qoder", "--scope", "workspace", "--project", project, "--config", cfg, "--purge", "--json"
  ], { env, encoding: "utf8" });
  assert.strictEqual(uninst.status, 0, uninst.stderr);
  const uninstObj = JSON.parse(uninst.stdout);
  assert.strictEqual(uninstObj.removed, 1);
  assert.strictEqual(uninstObj.purged, true);

  const afterJson = JSON.parse(fs.readFileSync(cfg, "utf8"));
  assert.deepStrictEqual(afterJson, sibling);
});

test("loadProvider for qoder reports qoder unavailable note without falling back to claude/zcode", () => {
  const helper = require(HELPER);
  const dir = tmp();
  const notes = [];
  withEnv({
    AUTOCOMMIT_AGENT: "qoder",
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
    assert.strictEqual(notes[0].source, "qoder");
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

// The real Qoder Stop payload shape (see .qoder/hook-dump/last-stop.json).
function qoderPayload(repo, extra) {
  return JSON.stringify({
    session_id: "046c3342-a6ac-4486-be6f-f9b30ea2845b",
    transcript_path: path.join(repo, "transcript.jsonl"),
    cwd: repo,
    hook_event_name: "Stop",
    workspace_dirs: [repo],
    model: "Qwen4-Max",
    permission_mode: "yolo",
    stop_hook_active: false,
    last_assistant_message: "Fixed the parsing bug.",
    ...extra
  });
}

test("auto-commit.sh commits from QODER_PROJECT_DIR when hook cwd differs", () => {
  const repo = initRepo();
  const hookCwd = tmp();
  const state = tmp();
  fs.writeFileSync(path.join(repo, "app.js"), "console.log(1);\n");

  const res = spawnSync(BASH, [HOOK], {
    cwd: hookCwd,
    encoding: "utf8",
    timeout: 30000,
    input: qoderPayload(repo),
    env: cleanEnv({
      AUTOCOMMIT_NODE: process.execPath,
      AUTOCOMMIT_STATE_DIR: state,
      AUTOCOMMIT_CONFIG: path.join(state, "missing-config.json"),
      QODER_PROJECT_DIR: repo,
      QODER_HOOK_SOURCE: "cli",
      CLAUDE_PROJECT_DIR: repo
    })
  });

  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), "", "success must stay silent on stdout");
  const subject = git(repo, ["log", "-1", "--format=%s"]).stdout.trim();
  assert.strictEqual(subject, "chore: update app.js");
  const lastRun = JSON.parse(fs.readFileSync(path.join(state, "last-run.json"), "utf8"));
  assert.strictEqual(lastRun.agent, "qoder");
  assert.strictEqual(lastRun.status, "ok");
});

test("auto-commit.sh skips stop_hook_active:true for qoder", () => {
  const repo = initRepo();
  const state = tmp();
  fs.writeFileSync(path.join(repo, "app.js"), "console.log(1);\n");

  const res = spawnSync(BASH, [HOOK], {
    cwd: tmp(),
    encoding: "utf8",
    timeout: 30000,
    input: qoderPayload(repo, { stop_hook_active: true }),
    env: cleanEnv({
      AUTOCOMMIT_NODE: process.execPath,
      AUTOCOMMIT_STATE_DIR: state,
      AUTOCOMMIT_CONFIG: path.join(state, "missing-config.json"),
      QODER_PROJECT_DIR: repo
    })
  });

  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), "");
  assert.strictEqual(git(repo, ["log", "--oneline"]).stdout.trim(), "");
});