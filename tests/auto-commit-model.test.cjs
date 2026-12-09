// Offline tests for the manual-only LLM rule: url, key and model come from
// config.json / AUTOCOMMIT_LLM_*; no host session provider is consulted.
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

function writeConfig(dir, data) {
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify(data));
  return file;
}

test("no manual endpoint means no provider and an actionable note", () => {
  const dir = tmp();
  const notes = [];
  withEnv({
    AUTOCOMMIT_AGENT: "zcode",
    AUTOCOMMIT_CONFIG: path.join(dir, "missing.json"),
    AUTOCOMMIT_LLM_URL: undefined,
    AUTOCOMMIT_LLM_KEY: undefined,
    AUTOCOMMIT_LLM_MODEL: undefined
  }, () => {
    const provider = helper.loadProvider(notes, helper.runtimeSettings());
    assert.strictEqual(provider, null);
    assert.strictEqual(notes.length, 1);
    assert.strictEqual(notes[0].source, "manual");
    assert.match(noteText(notes), /no manual LLM endpoint configured/);
  });
});

test("config.json url + key + model is the provider", () => {
  const dir = tmp();
  const cfg = writeConfig(dir, {
    url: "http://127.0.0.1:9/v1/messages",
    key: "secret",
    model: ["model-a", "model-b"]
  });
  const notes = [];
  withEnv({ AUTOCOMMIT_AGENT: "claude", AUTOCOMMIT_CONFIG: cfg }, () => {
    const provider = helper.loadProvider(notes, helper.runtimeSettings());
    assert.ok(provider, noteText(notes));
    assert.strictEqual(provider.source, "manual");
    assert.strictEqual(provider.kind, "anthropic");
    assert.deepStrictEqual(provider.models, ["model-a", "model-b"]);
    assert.strictEqual(provider.url, "http://127.0.0.1:9/v1/messages");
  });
});

test("AUTOCOMMIT_LLM_* overrides config.json per key", () => {
  const dir = tmp();
  const cfg = writeConfig(dir, {
    url: "http://127.0.0.1:1/v1/messages",
    key: "config-key",
    model: ["config-model"]
  });
  const notes = [];
  withEnv({
    AUTOCOMMIT_AGENT: "zcode",
    AUTOCOMMIT_CONFIG: cfg,
    AUTOCOMMIT_LLM_URL: "http://127.0.0.1:2/v1/chat/completions",
    AUTOCOMMIT_LLM_KEY: "env-key",
    AUTOCOMMIT_LLM_MODEL: "env-model"
  }, () => {
    const provider = helper.loadProvider(notes, helper.runtimeSettings());
    assert.ok(provider, noteText(notes));
    assert.strictEqual(provider.url, "http://127.0.0.1:2/v1/chat/completions");
    assert.strictEqual(provider.kind, undefined);
    assert.deepStrictEqual(provider.models, ["env-model"]);
  });
});

test("a partial manual endpoint is reported instead of used", () => {
  const dir = tmp();
  const cfg = writeConfig(dir, {
    url: "http://127.0.0.1:9/v1/messages",
    key: "secret"
  });
  const notes = [];
  withEnv({ AUTOCOMMIT_AGENT: "zcode", AUTOCOMMIT_CONFIG: cfg }, () => {
    assert.strictEqual(helper.loadProvider(notes, helper.runtimeSettings()), null);
    assert.match(noteText(notes), /incomplete manual endpoint/);
  });
});

test("keyFile supplies the key without storing it in config.json", () => {
  const dir = tmp();
  const keyFile = path.join(dir, "llm.key");
  fs.writeFileSync(keyFile, "  file-secret  \nignored-second-line\n");
  const cfg = writeConfig(dir, {
    url: "http://127.0.0.1:9/v1/messages",
    keyFile,
    model: ["model-a"]
  });
  const notes = [];
  withEnv({ AUTOCOMMIT_CONFIG: cfg }, () => {
    const provider = helper.loadProvider(notes, helper.runtimeSettings());
    assert.ok(provider, noteText(notes));
    assert.strictEqual(provider.key, "file-secret");
    assert.ok(!fs.readFileSync(cfg, "utf8").includes("file-secret"));
  });
});

test("a relative keyFile resolves against config.json's directory", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "llm.key"), "relative-secret\n");
  const cfg = writeConfig(dir, {
    url: "http://127.0.0.1:9/v1/messages",
    keyFile: "llm.key",
    model: ["model-a"]
  });
  const notes = [];
  withEnv({ AUTOCOMMIT_CONFIG: cfg }, () => {
    const provider = helper.loadProvider(notes, helper.runtimeSettings());
    assert.ok(provider, noteText(notes));
    assert.strictEqual(provider.key, "relative-secret");
  });
});

test("AUTOCOMMIT_LLM_KEY_FILE works and a literal key wins", () => {
  const dir = tmp();
  const keyFile = path.join(dir, "llm.key");
  fs.writeFileSync(keyFile, "file-secret\n");
  let notes = [];
  const cfg = writeConfig(dir, {
    url: "http://127.0.0.1:9/v1/messages",
    keyFile,
    model: ["model-a"]
  });
  withEnv({ AUTOCOMMIT_CONFIG: cfg, AUTOCOMMIT_LLM_KEY: "env-secret" }, () => {
    const provider = helper.loadProvider(notes, helper.runtimeSettings());
    assert.ok(provider, noteText(notes));
    assert.strictEqual(provider.key, "env-secret");
  });

  notes = [];
  const cfgNoKey = writeConfig(dir, {
    url: "http://127.0.0.1:9/v1/messages",
    model: ["model-a"]
  });
  withEnv({ AUTOCOMMIT_CONFIG: cfgNoKey, AUTOCOMMIT_LLM_KEY_FILE: keyFile }, () => {
    const provider = helper.loadProvider(notes, helper.runtimeSettings());
    assert.ok(provider, noteText(notes));
    assert.strictEqual(provider.key, "file-secret");
  });
});

test("an empty key file leaves the endpoint incomplete", () => {
  const dir = tmp();
  const keyFile = path.join(dir, "llm.key");
  fs.writeFileSync(keyFile, "  \n\n");
  const cfg = writeConfig(dir, {
    url: "http://127.0.0.1:9/v1/messages",
    keyFile,
    model: ["model-a"]
  });
  const notes = [];
  withEnv({ AUTOCOMMIT_CONFIG: cfg }, () => {
    assert.strictEqual(helper.loadProvider(notes, helper.runtimeSettings()), null);
    assert.match(noteText(notes), /key file is empty/);
    assert.match(noteText(notes), /incomplete manual endpoint/);
  });
});

test("host session provider data is ignored", () => {
  const dir = tmp();
  const providerFile = path.join(dir, "provider_config.json");
  fs.writeFileSync(providerFile, JSON.stringify({
    config: {
      providerConfigRules: {
        providerRules: [{
          providerId: "p",
          config: {
            access: { apiKey: "session-key" },
            api: { type: "anthropic-messages", baseUrl: "http://127.0.0.1:9" },
            modelOrder: ["session/model"]
          }
        }]
      }
    }
  }));
  const notes = [];
  withEnv({
    AUTOCOMMIT_AGENT: "workbuddy",
    AUTOCOMMIT_CONFIG: path.join(dir, "missing.json"),
    AUTOCOMMIT_PROVIDER_CONFIG: providerFile,
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: providerFile,
    WORKBUDDY_VLM_CHAT_URL: "http://127.0.0.1:9/chat",
    WORKBUDDY_VLM_AUTH_TOKEN: "token",
    WORKBUDDY_VLM_CONTEXT: "context",
    CODEBUDDY_CURRENT_MODEL_ID: "session/model",
    WORKBUDDY_VLM_MODEL: "session/model",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
    ANTHROPIC_AUTH_TOKEN: "token",
    ANTHROPIC_API_KEY: "token",
    ANTHROPIC_MODEL: "session/model",
    ANTHROPIC_SMALL_FAST_MODEL: "session/fast"
  }, () => {
    const provider = helper.loadProvider(notes, helper.runtimeSettings());
    assert.strictEqual(provider, null);
    assert.match(noteText(notes), /no manual LLM endpoint configured/);
  });
});
