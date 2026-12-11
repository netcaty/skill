// Agent selection contract: no environment auto-detection — parseArgs
// requires an explicit --agent flag naming the calling host, and rejects
// unknown ids. Host variables in the environment are irrelevant to it.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const LIB = path.join(__dirname, "..", "auto-commit-hook", "scripts", "lib.cjs");
const lib = require(LIB);

const MANAGED =
  /^(ANTHROPIC_|ANTIGRAVITY_|AGY_|AUTOCOMMIT_|CLAUDE|WORKBUDDY_|ZCODE_|CODEBUDDY_|QODER|KIMI|MINIMAX|MAVIS)/i;

// Start from a host-free environment, then apply the case.
function withEnv(extra, fn) {
  const saved = new Map();
  const remember = name => {
    if (!saved.has(name)) saved.set(name, process.env[name]);
  };
  for (const name of Object.keys(process.env)) {
    if (!MANAGED.test(name)) continue;
    remember(name);
    delete process.env[name];
  }
  for (const [name, value] of Object.entries(extra)) {
    remember(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("--agent is required, whatever the environment says", () => {
  // Every host marker set at once still means: state your own identity.
  const everyMarker = {
    WORKBUDDY_PRODUCT_NAME: "WorkBuddy",
    ZCODE_SESSION_ID: "session-1",
    CLAUDECODE: "1",
    QODER_PROJECT_DIR: "C:/src/project",
    ANTIGRAVITY_CONVERSATION_ID: "conversation-1",
    KIMI_CODE_SESSION_ID: "session-1",
    MINIMAX_PROJECT_DIR: "C:/src/project"
  };
  withEnv(everyMarker, () => {
    assert.throws(
      () => lib.parseArgs([]),
      /no --agent given/
    );
  });
});

test("--agent accepts every supported id and keeps scope defaults", () => {
  withEnv({}, () => {
    for (const agent of lib.AGENTS) {
      const opts = lib.parseArgs(["--agent", agent]);
      assert.strictEqual(opts.agent, agent);
      assert.strictEqual(opts.scope, "user");
    }
  });
});

test("unknown agent ids are rejected with the valid list", () => {
  withEnv({}, () => {
    assert.throws(
      () => lib.parseArgs(["--agent", "minixmax"]),
      /--agent must be one of/
    );
  });
});

test("workspace scope is refused for user-scope-only hosts", () => {
  withEnv({}, () => {
    assert.throws(
      () => lib.parseArgs(["--agent", "kimi", "--scope", "workspace"]),
      /no project-level hook configuration/
    );
    // The same flag set is fine for a host with both scopes.
    assert.strictEqual(
      lib.parseArgs(["--agent", "minimax", "--scope", "workspace"]).scope,
      "workspace"
    );
  });
});

test("every registration command passes --agent <id> explicitly", () => {
  withEnv({}, () => {
    const script = "C:/tmp/auto-commit.cjs";
    for (const agent of lib.AGENTS) {
      const cmd = lib.hookCommandForAgent(agent, script);
      assert.match(
        cmd,
        new RegExp(`--agent ${agent}(?:\\s|"|$)`),
        `${agent}: command must carry the agent id as an argument`
      );
      assert.match(cmd, /auto-commit\.cjs/, `${agent}: command must run the script`);
      assert.match(cmd, /\.exe"|\/node$/, `${agent}: command must start with the node path`);
    }
  });
});
