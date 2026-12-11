// Offline tests for Kimi Code and MiniMax Code host support: lib.cjs, the
// install/status/uninstall CLIs, the hook and its message helper. Payload and
// config shapes mirror what each app's own bundle validates.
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
const BASH = require(LIB).findBash("kimi") || "bash";

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "auto-commit-kimi-minimax-test-"));
after(() => {
  try { fs.rmSync(WORK, { recursive: true, force: true }); } catch {}
});

let seq = 0;
function tmp() {
  const dir = path.join(WORK, "case-" + (++seq));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const MANAGED =
  /^(ANTHROPIC_|ANTIGRAVITY_|AGY_|AUTOCOMMIT_|CLAUDE|WORKBUDDY_|ZCODE_|CODEBUDDY_|QODER|KIMI|MINIMAX|MAVIS)/i;

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (MANAGED.test(name)) delete env[name];
  }
  delete env.AI_AGENT;
  return { ...env, ...extra };
}

// Start from a host-free environment: ambient markers would outrank the case.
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

function fakeBash(dir) {
  const file = path.join(dir, process.platform === "win32" ? "bash.exe" : "bash");
  fs.writeFileSync(file, "");
  try { fs.chmodSync(file, 0o755); } catch {}
  return file;
}

function run(script, args, env) {
  return spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8" });
}

// --- detection ---------------------------------------------------------------

test("parseArgs takes an explicit --agent; kimi/minimax markers are irrelevant", () => {
  const lib = require(LIB);
  withEnv({ KIMI_CODE_SESSION_ID: "session-1" }, () => {
    assert.strictEqual(lib.parseArgs(["--agent", "kimi"]).agent, "kimi");
  });
  withEnv({ MINIMAX_PROJECT_DIR: "C:/src/project" }, () => {
    assert.strictEqual(lib.parseArgs(["--agent", "minimax"]).agent, "minimax");
  });

  // Secondary variables select nothing — and neither does their absence:
  // the caller states its identity on every command.
  for (const env of [
    { KIMI_CODE_HOME: "C:/Users/test/.kimi-code" },
    { KIMI_SHELL_PATH: "C:/Program Files/Git/bin/bash.exe" },
    { KIMI_CODE_WORKSPACE_ID: "wm_1" },
    { MINIMAX_DATA_DIR: "C:/Users/test/.minimax" },
    { MINIMAX_HOOKS_DIR: "C:/Users/test/.minimax" },
    { MINIMAX_API_KEY: "sk-test" }
  ]) {
    withEnv(env, () => {
      assert.throws(() => lib.parseArgs([]), /no --agent given/, JSON.stringify(env));
    });
  }
});

test("the caller picks kimi or claude explicitly when both markers are visible", () => {
  const lib = require(LIB);
  // A Claude session inside a Kimi terminal keeps CLAUDECODE; both choices
  // are valid and explicit.
  withEnv({ KIMI_CODE_SESSION_ID: "s1", CLAUDECODE: "1" }, () => {
    assert.strictEqual(lib.parseArgs(["--agent", "kimi"]).agent, "kimi");
    assert.strictEqual(lib.parseArgs(["--agent", "claude"]).agent, "claude");
  });
  // MiniMax hook env also carries CLAUDE_PROJECT_DIR, but never CLAUDECODE.
  withEnv({
    MINIMAX_PROJECT_DIR: "C:/src/project",
    CLAUDE_PROJECT_DIR: "C:/src/project"
  }, () => {
    assert.strictEqual(lib.parseArgs(["--agent", "minimax"]).agent, "minimax");
  });
  withEnv({ MINIMAX_PROJECT_DIR: "C:/src/project", CLAUDECODE: "1" }, () => {
    assert.strictEqual(lib.parseArgs(["--agent", "claude"]).agent, "claude");
  });
});

test("kimi and minimax resolve their data directories from env or $HOME", () => {
  const lib = require(LIB);
  const home = path.join(WORK, "home");
  const project = path.join(WORK, "proj");
  withEnv({ KIMI_CODE_HOME: undefined, MINIMAX_DATA_DIR: undefined, MAVIS_DATA_DIR: undefined },
    () => {
      assert.strictEqual(
        lib.configPath({ agent: "kimi", scope: "user", project }),
        path.join(os.homedir(), ".kimi-code", "config.toml")
      );
      assert.strictEqual(
        lib.configPath({ agent: "minimax", scope: "user", project }),
        path.join(os.homedir(), ".minimax", "hooks.json")
      );
    });
  withEnv({ KIMI_CODE_HOME: home, MINIMAX_DATA_DIR: home }, () => {
    assert.strictEqual(
      lib.configPath({ agent: "kimi", scope: "user", project }),
      path.join(home, "config.toml")
    );
    assert.strictEqual(
      lib.configPath({ agent: "minimax", scope: "user", project }),
      path.join(home, "hooks.json")
    );
  });
  assert.strictEqual(
    lib.configPath({ agent: "minimax", scope: "workspace", project }),
    path.join(project, ".minimax", "hooks.json")
  );
});

// --- Kimi Code: TOML ---------------------------------------------------------

test("kimi install keeps every unrelated config.toml byte and is idempotent", () => {
  const lib = require(LIB);
  const dir = tmp();
  const home = path.join(dir, "home");
  const project = path.join(dir, "proj");
  const cfg = path.join(home, "config.toml");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });

  // A real Kimi config: providers, models and a foreign hook entry.
  const before = [
    'default_model = "magpie/workbuddy/hy4flash-free"',
    "",
    "[providers.magpie]",
    'type = "kimi"',
    'base_url = "http://127.0.0.1:3425/v1"',
    'api_key = "magpie"',
    "",
    '[models."magpie/group/deepseek-v4.1-flash"]',
    'provider = "magpie"',
    'model = "group/deepseek-v4.1-flash"',
    "max_context_size = 1000000",
    "",
    "[[hooks]]",
    'event = "SessionStart"',
    'command = "echo foreign"',
    ""
  ].join("\n");
  fs.writeFileSync(cfg, before);

  const env = cleanEnv({
    USERPROFILE: home,
    HOME: home,
    KIMI_CODE_HOME: home,
    AUTOCOMMIT_BASH: fakeBash(dir)
  });

  const inst = run(INSTALL, [
    "--agent", "kimi", "--scope", "user", "--project", project, "--config", cfg, "--json"
  ], env);
  assert.strictEqual(inst.status, 0, inst.stderr);

  const after = fs.readFileSync(cfg, "utf8");
  // Nothing outside the hooks array may change: providers and models are
  // re-serialized by Kimi itself, so a rewrite here would corrupt them.
  assert.ok(after.startsWith(before.slice(0, before.indexOf("[[hooks]]"))),
    "non-hook content must be preserved verbatim:\n" + after);
  assert.match(after, /event = "SessionStart"/);
  assert.match(after, /command = "echo foreign"/);

  const state = lib.readConfig(cfg, "toml").data._toml;
  assert.strictEqual(state.entries.length, 2, "foreign hook plus ours");
  const ours = state.entries[1].fields;
  // Kimi's hook schema is strict: only event/matcher/command/timeout are
  // allowed, and one extra key drops the whole array.
  assert.deepStrictEqual(ours.map(pair => pair[0]), ["event", "command", "timeout"]);
  assert.strictEqual(ours[0][1], "Stop");
  assert.strictEqual(ours[2][1], 30, "default 30000 ms becomes 30 whole seconds");
  assert.match(ours[1][1], /auto-commit\.sh/);
  assert.match(ours[1][1], /AUTOCOMMIT_AGENT=kimi/,
    "Kimi gives hook processes no session marker, so the command must export one");

  // A second install must replace our entry, not append a second one.
  const inst2 = run(INSTALL, [
    "--agent", "kimi", "--scope", "user", "--project", project, "--config", cfg, "--json"
  ], env);
  assert.strictEqual(inst2.status, 0, inst2.stderr);
  const state2 = lib.readConfig(cfg, "toml").data._toml;
  assert.strictEqual(state2.entries.length, 2);
  assert.strictEqual(lib.countOurHooks(lib.readConfig(cfg, "toml").data), 1);

  const st = run(STATUS, [
    "--agent", "kimi", "--scope", "user", "--project", project, "--config", cfg, "--json"
  ], env);
  assert.strictEqual(st.status, 0, st.stderr);
  const stObj = JSON.parse(st.stdout);
  assert.strictEqual(stObj.installed, true);
  assert.strictEqual(stObj.hookCount, 1);
  assert.strictEqual(stObj.hook.timeout, 30);
  assert.strictEqual(stObj.bashExists, true, "status must read the bash path past the env prefix");

  const uninst = run(UNINSTALL, [
    "--agent", "kimi", "--scope", "user", "--project", project, "--config", cfg, "--json"
  ], env);
  assert.strictEqual(uninst.status, 0, uninst.stderr);
  assert.strictEqual(JSON.parse(uninst.stdout).removed, 1);

  const restored = fs.readFileSync(cfg, "utf8");
  assert.match(restored, /event = "SessionStart"/, "the foreign hook must survive");
  assert.doesNotMatch(restored, /auto-commit\.sh/);
  assert.strictEqual(lib.countOurHooks(lib.readConfig(cfg, "toml").data), 0);
});

test("kimi refuses a config it cannot edit safely instead of guessing", () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  const project = path.join(dir, "proj");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const env = cleanEnv({
    USERPROFILE: home,
    HOME: home,
    KIMI_CODE_HOME: home,
    AUTOCOMMIT_BASH: fakeBash(dir)
  });

  // An inline array is valid TOML for Kimi but cannot be edited textually.
  const inline = path.join(home, "inline.toml");
  fs.writeFileSync(inline, 'hooks = [{ event = "Stop", command = "echo x" }]\n');
  const inlineRes = run(INSTALL, [
    "--agent", "kimi", "--scope", "user", "--project", project, "--config", inline
  ], env);
  assert.notStrictEqual(inlineRes.status, 0);
  assert.match(inlineRes.stderr, /inline array/);
  assert.strictEqual(fs.readFileSync(inline, "utf8"),
    'hooks = [{ event = "Stop", command = "echo x" }]\n', "the file must be untouched");

  // A multi-line value inside a block would be silently mangled by a rewrite.
  const multi = path.join(home, "multi.toml");
  const multiBefore = "[[hooks]]\nevent = \"Stop\"\ncommand = \"\"\"\necho a\necho b\n\"\"\"\n";
  fs.writeFileSync(multi, multiBefore);
  const multiRes = run(INSTALL, [
    "--agent", "kimi", "--scope", "user", "--project", project, "--config", multi
  ], env);
  assert.notStrictEqual(multiRes.status, 0);
  assert.match(multiRes.stderr, /refusing to modify it/);
  assert.strictEqual(fs.readFileSync(multi, "utf8"), multiBefore);

  // Kimi's project config only understands workspace.additional_dir.
  const ws = run(INSTALL, [
    "--agent", "kimi", "--scope", "workspace", "--project", project
  ], env);
  assert.notStrictEqual(ws.status, 0);
  assert.match(ws.stderr, /no project-level hook configuration/);
});

test("kimi clamps an out-of-range timeout into the 1..600 s its schema accepts", () => {
  const lib = require(LIB);
  const dir = tmp();
  const home = path.join(dir, "home");
  const cfg = path.join(home, "config.toml");
  fs.mkdirSync(home, { recursive: true });
  const env = cleanEnv({
    USERPROFILE: home,
    HOME: home,
    KIMI_CODE_HOME: home,
    AUTOCOMMIT_BASH: fakeBash(dir)
  });

  const inst = run(INSTALL, [
    "--agent", "kimi", "--scope", "user", "--project", dir, "--config", cfg,
    "--timeout", "900000", "--json"
  ], env);
  assert.strictEqual(inst.status, 0, inst.stderr);
  const result = JSON.parse(inst.stdout);
  assert.strictEqual(result.timeoutMs, 900000);
  assert.strictEqual(result.registeredTimeoutMs, 600000, "Kimi rejects anything above 600 s");
  const entries = lib.readConfig(cfg, "toml").data._toml.entries;
  assert.strictEqual(entries[0].fields.find(pair => pair[0] === "timeout")[1], 600);
});

// --- MiniMax Code: hooks.json ------------------------------------------------

test("minimax install writes a schema-valid handler and enables the document", () => {
  const lib = require(LIB);
  const dir = tmp();
  const home = path.join(dir, "home");
  const project = path.join(dir, "proj");
  const cfg = path.join(home, "hooks.json");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });

  const sibling = {
    hooks: {
      UserPromptSubmit: [{
        hooks: [{ type: "command", name: "log-prompt", command: "echo prompt", timeout: 5 }]
      }]
    }
  };
  fs.writeFileSync(cfg, JSON.stringify(sibling, null, 2));

  const env = cleanEnv({
    USERPROFILE: home,
    HOME: home,
    MINIMAX_DATA_DIR: home,
    AUTOCOMMIT_BASH: fakeBash(dir)
  });

  const inst = run(INSTALL, [
    "--agent", "minimax", "--scope", "user", "--project", project, "--config", cfg, "--json"
  ], env);
  assert.strictEqual(inst.status, 0, inst.stderr);
  const result = JSON.parse(inst.stdout);
  assert.strictEqual(result.timeoutMs, 30000);
  assert.strictEqual(result.registeredTimeoutMs, 10000,
    "MiniMax rejects a timeout outside 1..10 s, so 30 s must be clamped");

  const data = JSON.parse(fs.readFileSync(cfg, "utf8"));
  assert.strictEqual(data.enabled, true, "the user file runs nothing without it");
  assert.deepStrictEqual(data.hooks.UserPromptSubmit, sibling.hooks.UserPromptSubmit);
  assert.strictEqual(data.hooks.Stop.length, 1);
  const handler = data.hooks.Stop[0].hooks[0];
  assert.strictEqual(handler.type, "command");
  assert.strictEqual(handler.timeout, 10);
  assert.ok(Number.isInteger(handler.timeout) && handler.timeout >= 1 && handler.timeout <= 10);
  assert.strictEqual(handler.statusMessage, undefined,
    "MiniMax's handler schema has no statusMessage");
  assert.strictEqual(handler.shell, undefined, "shell is rejected outside the Claude format");
  assert.match(handler.command, /auto-commit\.sh/);

  const inst2 = run(INSTALL, [
    "--agent", "minimax", "--scope", "user", "--project", project, "--config", cfg, "--json"
  ], env);
  assert.strictEqual(inst2.status, 0, inst2.stderr);
  assert.strictEqual(JSON.parse(fs.readFileSync(cfg, "utf8")).hooks.Stop.length, 1);

  const st = run(STATUS, [
    "--agent", "minimax", "--scope", "user", "--project", project, "--config", cfg, "--json"
  ], env);
  assert.strictEqual(st.status, 0, st.stderr);
  const stObj = JSON.parse(st.stdout);
  assert.strictEqual(stObj.installed, true);
  assert.strictEqual(stObj.enabled, true);
  assert.strictEqual(stObj.hook.timeout, 10);

  const uninst = run(UNINSTALL, [
    "--agent", "minimax", "--scope", "user", "--project", project, "--config", cfg, "--json"
  ], env);
  assert.strictEqual(uninst.status, 0, uninst.stderr);
  const uninstObj = JSON.parse(uninst.stdout);
  assert.strictEqual(uninstObj.removed, 1);
  assert.strictEqual(uninstObj.previousEnabled, "missing");

  const after = JSON.parse(fs.readFileSync(cfg, "utf8"));
  assert.strictEqual(after.enabled, undefined,
    "uninstall must remove the switch it added, not leave it on");
  assert.strictEqual(after.hooks.Stop, undefined);
  assert.deepStrictEqual(after.hooks.UserPromptSubmit, sibling.hooks.UserPromptSubmit);
});

test("minimax uninstall restores a switch the user had already turned on", () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  const project = path.join(dir, "proj");
  const cfg = path.join(home, "hooks.json");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ enabled: false, hooks: {} }, null, 2));

  const env = cleanEnv({
    USERPROFILE: home,
    HOME: home,
    MINIMAX_DATA_DIR: home,
    AUTOCOMMIT_BASH: fakeBash(dir)
  });

  assert.strictEqual(run(INSTALL, [
    "--agent", "minimax", "--scope", "user", "--project", project, "--config", cfg
  ], env).status, 0);
  assert.strictEqual(JSON.parse(fs.readFileSync(cfg, "utf8")).enabled, true);

  const uninst = run(UNINSTALL, [
    "--agent", "minimax", "--scope", "user", "--project", project, "--config", cfg, "--json"
  ], env);
  assert.strictEqual(uninst.status, 0, uninst.stderr);
  assert.strictEqual(JSON.parse(uninst.stdout).previousEnabled, false);
  assert.strictEqual(JSON.parse(fs.readFileSync(cfg, "utf8")).enabled, false,
    "the user's own value must come back");
});

test("minimax project scope installs but says the user must enable it", () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  const project = path.join(dir, "proj");
  const cfg = path.join(project, ".minimax", "hooks.json");
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const env = cleanEnv({
    USERPROFILE: home,
    HOME: home,
    MINIMAX_DATA_DIR: home,
    AUTOCOMMIT_BASH: fakeBash(dir)
  });

  const inst = run(INSTALL, [
    "--agent", "minimax", "--scope", "workspace", "--project", project
  ], env);
  assert.strictEqual(inst.status, 0, inst.stderr);
  assert.match(inst.stdout, /Settings -> Hooks -> Project/);
  const data = JSON.parse(fs.readFileSync(cfg, "utf8"));
  assert.strictEqual(data.hooks.Stop.length, 1);
  // The project file ignores the top-level switch; MiniMax gates it in its own
  // enablement state, so writing "enabled" there would be meaningless.
  assert.strictEqual(data.enabled, undefined);
});

// --- payload -----------------------------------------------------------------

test("parsePayload reads Kimi's response_text and still prefers explicit fields", () => {
  const helper = require(HELPER);
  assert.strictEqual(
    helper.parsePayload(JSON.stringify({
      hook_event_name: "Stop",
      cwd: "C:/src/skill",
      response_text: "Added the Kimi host profile.",
      stop_hook_active: false
    })),
    "Added the Kimi host profile."
  );
  // MiniMax and Claude keep the explicit field, which must win.
  assert.strictEqual(
    helper.parsePayload(JSON.stringify({
      last_assistant_message: "explicit reply",
      response_text: "ignored"
    })),
    "explicit reply"
  );
  assert.strictEqual(
    helper.parsePayload(JSON.stringify({ response_text: null, transcript_path: undefined })),
    ""
  );
});

// --- the hook itself ---------------------------------------------------------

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

test("auto-commit.sh commits from a Kimi payload cwd when no project variable is set", () => {
  const repo = initRepo();
  const hookCwd = tmp();
  const state = tmp();
  fs.writeFileSync(path.join(repo, "kimi.txt"), "hello\n");

  const res = spawnSync(BASH, [HOOK], {
    cwd: hookCwd,
    encoding: "utf8",
    timeout: 30000,
    input: JSON.stringify({
      hook_event_name: "Stop",
      session_id: "session-1",
      cwd: repo,
      response_text: "Add a Kimi note",
      transcript_path: null,
      stop_hook_active: false
    }),
    env: cleanEnv({
      AUTOCOMMIT_AGENT: "kimi",
      AUTOCOMMIT_NODE: process.execPath,
      AUTOCOMMIT_STATE_DIR: state,
      AUTOCOMMIT_NO_AI: "1",
      KIMI_CODE_SESSION_ID: "session-1"
    })
  });

  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), "", "Kimi must not receive stray stdout");
  assert.strictEqual(git(repo, ["log", "-1", "--format=%s"]).stdout.trim(),
    "chore: update kimi.txt");
  const lastRun = JSON.parse(fs.readFileSync(path.join(state, "last-run.json"), "utf8"));
  assert.strictEqual(lastRun.agent, "kimi");
  assert.strictEqual(lastRun.status, "ok");
});

test("auto-commit.sh skips a Kimi stop-hook continuation turn", () => {
  const repo = initRepo();
  const state = tmp();
  fs.writeFileSync(path.join(repo, "kimi.txt"), "hello\n");

  const res = spawnSync(BASH, [HOOK], {
    cwd: repo,
    encoding: "utf8",
    timeout: 30000,
    input: JSON.stringify({
      hook_event_name: "Stop",
      cwd: repo,
      response_text: "still working",
      stop_hook_active: true
    }),
    env: cleanEnv({
      AUTOCOMMIT_AGENT: "kimi",
      AUTOCOMMIT_NODE: process.execPath,
      AUTOCOMMIT_STATE_DIR: state,
      KIMI_CODE_SESSION_ID: "session-1"
    })
  });

  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(git(repo, ["log", "--oneline"]).stdout.trim(), "");
});

test("the registered Kimi command wins over a foreign host marker", () => {
  const repo = initRepo();
  const hookCwd = tmp();
  const state = tmp();
  fs.writeFileSync(path.join(repo, "kimi.txt"), "hello\n");

  // Kimi exports no marker to hook processes, so the installer writes
  // AUTOCOMMIT_AGENT into the command. A terminal that still carries a ZCode
  // marker must not turn that registration into a different host.
  const res = spawnSync(BASH, [HOOK], {
    cwd: hookCwd,
    encoding: "utf8",
    timeout: 30000,
    input: JSON.stringify({
      hook_event_name: "Stop",
      cwd: repo,
      response_text: "Add a Kimi note",
      stop_hook_active: false
    }),
    env: cleanEnv({
      AUTOCOMMIT_NODE: process.execPath,
      AUTOCOMMIT_STATE_DIR: state,
      AUTOCOMMIT_NO_AI: "1",
      AUTOCOMMIT_AGENT: "kimi",
      ZCODE_SESSION_ID: "foreign-session"
    })
  });

  assert.strictEqual(res.status, 0, res.stderr);
  const lastRun = JSON.parse(fs.readFileSync(path.join(state, "last-run.json"), "utf8"));
  assert.strictEqual(lastRun.agent, "kimi");
  assert.strictEqual(lastRun.status, "ok");
  assert.strictEqual(git(repo, ["log", "-1", "--format=%s"]).stdout.trim(),
    "chore: update kimi.txt",
    "the workspace must come from the payload cwd, not ZCODE_PROJECT_DIR");
});

test("auto-commit.sh commits from MINIMAX_PROJECT_DIR and records the agent", () => {
  const repo = initRepo();
  const hookCwd = tmp();
  const state = tmp();
  fs.writeFileSync(path.join(repo, "minimax.txt"), "hello\n");

  const res = spawnSync(BASH, [HOOK], {
    cwd: hookCwd,
    encoding: "utf8",
    timeout: 30000,
    input: JSON.stringify({
      hook_event_name: "Stop",
      session_id: "session-1",
      cwd: hookCwd,
      last_assistant_message: "Add a MiniMax note",
      stop_hook_active: false
    }),
    env: cleanEnv({
      AUTOCOMMIT_AGENT: "minimax",
      AUTOCOMMIT_NODE: process.execPath,
      AUTOCOMMIT_STATE_DIR: state,
      AUTOCOMMIT_NO_AI: "1",
      // What MiniMax's runner injects: both project variables, no CLAUDECODE.
      MINIMAX_PROJECT_DIR: repo,
      CLAUDE_PROJECT_DIR: repo
    })
  });

  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(git(repo, ["log", "-1", "--format=%s"]).stdout.trim(),
    "chore: update minimax.txt");
  const lastRun = JSON.parse(fs.readFileSync(path.join(state, "last-run.json"), "utf8"));
  assert.strictEqual(lastRun.agent, "minimax");
  assert.strictEqual(lastRun.status, "ok");
});

test("auto-commit.sh defaults MiniMax AI budgets under its 10 s handler cap", () => {
  const repo = initRepo();
  const state = tmp();
  fs.writeFileSync(path.join(repo, "minimax.txt"), "hello\n");
  // An unreachable endpoint: without the cap the helper would sit in its 13 s
  // budget, which is longer than MiniMax allows for one handler.
  const res = spawnSync(BASH, [HOOK], {
    cwd: repo,
    encoding: "utf8",
    timeout: 60000,
    input: JSON.stringify({
      hook_event_name: "Stop",
      cwd: repo,
      last_assistant_message: "note",
      stop_hook_active: false
    }),
    env: cleanEnv({
      AUTOCOMMIT_AGENT: "minimax",
      AUTOCOMMIT_NODE: process.execPath,
      AUTOCOMMIT_STATE_DIR: state,
      AUTOCOMMIT_LLM_URL: "http://127.0.0.1:9/v1/chat/completions",
      AUTOCOMMIT_LLM_KEY: "test-key",
      AUTOCOMMIT_LLM_MODEL: "test-model",
      MINIMAX_PROJECT_DIR: repo
    })
  });

  assert.strictEqual(res.status, 0, res.stderr);
  const lastRun = JSON.parse(fs.readFileSync(path.join(state, "last-run.json"), "utf8"));
  assert.strictEqual(lastRun.status, "ok", "the commit itself must still succeed");
  // Both model tasks run concurrently under one 6 s total budget.
  assert.ok(lastRun.ai.ms < 10000,
    "the helper must finish inside MiniMax's 10 s handler timeout, took " + lastRun.ai.ms + " ms");
});
