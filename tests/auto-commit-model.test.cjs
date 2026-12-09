// Offline tests for the explicit-model rule: the endpoint and key may come
// from the host session, but the model id must come from config.json /
// AUTOCOMMIT_LLM_MODEL. Session model lists are never used.
"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const HELPER = path.join(ROOT, "auto-commit-hook", "hooks", "auto-commit-msg.cjs");
const helper = require(HELPER);

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "auto-commit-model-test-"));
after(() => {
  try { fs.rmSync(WORK, { recursive: true, force: true }); } catch {}
});

let seq = 0;
function tmp() {
  const dir = path.join(WORK, "case-" + (++seq));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const MANAGED = /^(ANTHROPIC_|AUTOCOMMIT_|CLAUDE|WORKBUDDY_|ZCODE_|CODEBUDDY_|QODER|ANTIGRAVITY)/i;

// Clear every host/provider variable, apply the case values, then restore.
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

function noteText(notes) {
  return notes.map(item => item.reason).join("\n");
}

function zcodeProviderConfig(dir) {
  const file = path.join(dir, "provider_config.json");
  fs.writeFileSync(file, JSON.stringify({
    config: {
      providerConfigRules: {
        providerRules: [{
          providerId: "unstable-id",
          config: {
            access: { type: "api-key", apiKey: "session-key" },
            api: { type: "anthropic-messages", baseUrl: "http://127.0.0.1:9" },
            modelOrder: ["session/model-a", "session/model-b"]
          }
        }]
      }
    }
  }));
  return file;
}

test("zcode provider config supplies endpoint and key but never a model", () => {
  const dir = tmp();
  const notes = [];
  withEnv({
    AUTOCOMMIT_AGENT: "zcode",
    AUTOCOMMIT_CONFIG: path.join(dir, "missing.json"),
    AUTOCOMMIT_PROVIDER_CONFIG: zcodeProviderConfig(dir),
    AUTOCOMMIT_LLM_MODEL: undefined
  }, () => {
    const provider = helper.loadProvider(notes, helper.runtimeSettings());
    assert.strictEqual(provider, null);
    assert.match(noteText(notes), /no model configured/);
    assert.doesNotMatch(noteText(notes), /provider config not readable/);
  });
});

test("model alone in config.json pairs with the ZCode session endpoint", () => {
  const dir = tmp();
  const cfg = path.join(dir, "config.json");
  fs.writeFileSync(cfg, JSON.stringify({ model: ["explicit/model"] }));
  const notes = [];
  withEnv({
    AUTOCOMMIT_AGENT: "zcode",
    AUTOCOMMIT_CONFIG: cfg,
    AUTOCOMMIT_PROVIDER_CONFIG: zcodeProviderConfig(dir),
    AUTOCOMMIT_LLM_MODEL: undefined
  }, () => {
    const provider = helper.loadProvider(notes, helper.runtimeSettings());
    assert.ok(provider, noteText(notes));
    assert.strictEqual(provider.source, "zcode");
    assert.strictEqual(provider.kind, "zcode-anthropic");
    assert.deepStrictEqual(provider.models, ["explicit/model"]);
    assert.strictEqual(provider.url, "http://127.0.0.1:9/v1/messages");
  });
});

test("WorkBuddy proxy supplies endpoint and token but not the model", () => {
  const dir = tmp();
  const base = {
    AUTOCOMMIT_AGENT: "workbuddy",
    AUTOCOMMIT_CONFIG: path.join(dir, "missing.json"),
    WORKBUDDY_VLM_CHAT_URL: "http://127.0.0.1:9/chat",
    WORKBUDDY_VLM_AUTH_TOKEN: "token",
    WORKBUDDY_VLM_CONTEXT: "context",
    CODEBUDDY_CURRENT_MODEL_ID: "session/model",
    WORKBUDDY_VLM_MODEL: "session/model"
  };

  let notes = [];
  withEnv({ ...base, AUTOCOMMIT_LLM_MODEL: undefined }, () => {
    assert.strictEqual(helper.loadProvider(notes, helper.runtimeSettings()), null);
    assert.match(noteText(notes), /no model configured/);
  });

  notes = [];
  withEnv({ ...base, AUTOCOMMIT_LLM_MODEL: "explicit/model" }, () => {
    const provider = helper.loadProvider(notes, helper.runtimeSettings());
    assert.ok(provider, noteText(notes));
    assert.strictEqual(provider.kind, "workbuddy");
    assert.deepStrictEqual(provider.models, ["explicit/model"]);
  });
});

test("Claude Code session aliases never become model candidates", () => {
  const dir = tmp();
  const base = {
    AUTOCOMMIT_AGENT: "claude",
    AUTOCOMMIT_CONFIG: path.join(dir, "missing.json"),
    ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
    ANTHROPIC_AUTH_TOKEN: "token",
    ANTHROPIC_MODEL: "session/model",
    ANTHROPIC_SMALL_FAST_MODEL: "session/fast",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: "session/haiku",
    CLAUDE_CODE_MODEL_CAPABILITIES: "capability/model=thinking"
  };

  let notes = [];
  withEnv({ ...base, AUTOCOMMIT_LLM_MODEL: undefined, AUTOCOMMIT_CLAUDE_BIN: undefined }, () => {
    assert.strictEqual(helper.loadProvider(notes, helper.runtimeSettings()), null);
    assert.match(noteText(notes), /no model configured/);
  });

  notes = [];
  withEnv({ ...base, AUTOCOMMIT_LLM_MODEL: "explicit/model" }, () => {
    const provider = helper.loadProvider(notes, helper.runtimeSettings());
    assert.ok(provider, noteText(notes));
    assert.strictEqual(provider.kind, "zcode-anthropic");
    assert.deepStrictEqual(provider.models, ["explicit/model"]);
    assert.strictEqual(provider.url, "http://127.0.0.1:9/v1/messages");
  });
});

test("AUTOCOMMIT_LLM_MODEL outranks config.json model", () => {
  const dir = tmp();
  const cfg = path.join(dir, "config.json");
  fs.writeFileSync(cfg, JSON.stringify({ model: ["config/model"] }));
  const notes = [];
  withEnv({
    AUTOCOMMIT_AGENT: "zcode",
    AUTOCOMMIT_CONFIG: cfg,
    AUTOCOMMIT_PROVIDER_CONFIG: zcodeProviderConfig(dir),
    AUTOCOMMIT_LLM_MODEL: "env/model"
  }, () => {
    const provider = helper.loadProvider(notes, helper.runtimeSettings());
    assert.ok(provider, noteText(notes));
    assert.deepStrictEqual(provider.models, ["env/model"]);
  });
});
