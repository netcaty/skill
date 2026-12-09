// Detection contract: one brand-specific variable per agent (Qoder needs two
// because hook and tool-shell envs differ). Extra host variables must not
// change the result.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const LIB = path.join(__dirname, "..", "auto-commit-hook", "scripts", "lib.cjs");
const lib = require(LIB);

const MANAGED =
  /^(ANTHROPIC_|ANTIGRAVITY_|AGY_|AUTOCOMMIT_|CLAUDE|WORKBUDDY_|ZCODE_|CODEBUDDY_|QODER)/i;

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

test("each agent has one unique detection variable", () => {
  const cases = [
    ["workbuddy", { WORKBUDDY_PRODUCT_NAME: "WorkBuddy" }],
    ["zcode", { ZCODE_SESSION_ID: "session-1" }],
    ["claude", { CLAUDECODE: "1" }],
    ["qoder", { QODER_PROJECT_DIR: "C:/src/project" }],
    ["qoder", { QODER_CLI: "1" }],
    ["agy", { ANTIGRAVITY_CONVERSATION_ID: "conversation-1" }]
  ];
  for (const [expected, env] of cases) {
    withEnv(env, () => {
      assert.strictEqual(lib.detectAgent(), expected, JSON.stringify(env));
    });
  }
});

test("secondary host variables do not select an agent", () => {
  const ignored = [
    { WORKBUDDY_APP_NAME: "WorkBuddy" },
    { WORKBUDDY_APP_PATH: "C:/Program Files/WorkBuddy/WorkBuddy.exe" },
    { WORKBUDDY_IS_PACKAGED: "1" },
    { ZCODE_PROJECT_DIR: "C:/src/project" },
    { ZCODE_NODE_FALLBACK_EXEC_PATH: "C:/ZCode/ZCode.exe" },
    { ZCODE_WINDOWS_APP_INSTALL_DIR: "C:/ZCode" },
    { CLAUDE_CODE_ENTRYPOINT: "cli" },
    { CLAUDE_CODE_SSE_PORT: "1234" },
    { QODER_HOOK_SOURCE: "cli" },
    { QODER_CONFIG_DIR: "C:/Users/test/.qoder" },
    { QODER_HOME: "C:/Users/test/.qoder" },
    { ANTIGRAVITY_AGENT: "1" },
    { AGY_CLI: "1" }
  ];
  for (const env of ignored) {
    withEnv(env, () => {
      assert.strictEqual(lib.detectAgent(), lib.FALLBACK_AGENT, JSON.stringify(env));
    });
  }
});

test("priority resolves two visible hosts", () => {
  withEnv({
    WORKBUDDY_PRODUCT_NAME: "WorkBuddy",
    ZCODE_SESSION_ID: "session-1",
    CLAUDECODE: "1"
  }, () => assert.strictEqual(lib.detectAgent(), "workbuddy"));

  withEnv({
    ZCODE_SESSION_ID: "session-1",
    CLAUDECODE: "1"
  }, () => assert.strictEqual(lib.detectAgent(), "zcode"));

  withEnv({
    CLAUDECODE: "1",
    QODER_PROJECT_DIR: "C:/src/project",
    ANTIGRAVITY_CONVERSATION_ID: "conversation-1"
  }, () => assert.strictEqual(lib.detectAgent(), "claude"));

  withEnv({
    QODER_PROJECT_DIR: "C:/src/project",
    ANTIGRAVITY_CONVERSATION_ID: "conversation-1"
  }, () => assert.strictEqual(lib.detectAgent(), "qoder"));
});
