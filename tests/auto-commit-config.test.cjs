// Offline tests for scripts/config.cjs (the config.json writer/show) and the
// hook-side config resolution. No network, no real install directory: every
// case points AUTOCOMMIT_CONFIG into a temp dir.
"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const CONFIG = path.join(ROOT, "auto-commit-hook", "scripts", "config.cjs");
const HELPER = path.join(ROOT, "auto-commit-hook", "hooks", "auto-commit-msg.cjs");
const LIB = path.join(ROOT, "auto-commit-hook", "scripts", "lib.cjs");
const WIN = process.platform === "win32";

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "auto-commit-config-test-"));
after(() => {
  try { fs.rmSync(WORK, { recursive: true, force: true }); } catch {}
});

let seq = 0;
function tmp() {
  const dir = path.join(WORK, "case-" + (++seq));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function baseEnv(extra) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(ANTHROPIC_|AUTOCOMMIT_|CLAUDE|WORKBUDDY_|ZCODE_|CODEBUDDY_|QODER)/i.test(name)) {
      delete env[name];
    }
  }
  return { ...env, ...extra };
}

function configPath(dir) {
  return path.join(dir, "config.json");
}

function run(dir, args, extra) {
  return spawnSync(process.execPath, [CONFIG, ...args], {
    env: baseEnv({ AUTOCOMMIT_CONFIG: configPath(dir), ...extra }),
    encoding: "utf8",
    windowsHide: true
  });
}

function readConfig(dir) {
  return JSON.parse(fs.readFileSync(configPath(dir), "utf8"));
}

test("saving creates config.json and --show masks the key", () => {
  const dir = tmp();
  const save = run(dir, ["--url", "https://example.com/v1/messages",
    "--key", "secret-test-key", "--model", "a,b"]);
  assert.strictEqual(save.status, 0, save.stderr);
  assert.ok(!save.stdout.includes("secret-test-key"), "the save output must mask the key");
  const data = readConfig(dir);
  assert.strictEqual(data.url, "https://example.com/v1/messages");
  assert.deepStrictEqual(data.model, ["a", "b"]);
  assert.ok(data.savedAt);

  const show = run(dir, ["--show"]);
  assert.strictEqual(show.status, 0, show.stderr);
  assert.ok(!show.stdout.includes("secret-test-key"), "the show output must mask the key");
  assert.match(show.stdout, /\[config\]/);

  const json = run(dir, ["--show", "--json"]);
  assert.strictEqual(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.notStrictEqual(parsed.saved.key, "secret-test-key");
  assert.notStrictEqual(parsed.effective.key.value, "secret-test-key");

  if (!WIN) {
    assert.strictEqual(fs.statSync(configPath(dir)).mode & 0o777, 0o600);
  }
});

test("--model alone stores a model but leaves the endpoint incomplete", () => {
  const dir = tmp();
  const save = run(dir, ["--model", "explicit/model"]);
  assert.strictEqual(save.status, 0, save.stderr);
  assert.match(save.stdout, /incomplete LLM configuration/);
  const data = readConfig(dir);
  assert.deepStrictEqual(data.model, ["explicit/model"]);
  assert.ok(!("url" in data) && !("key" in data));

  const show = run(dir, ["--show"]);
  assert.strictEqual(show.status, 0, show.stderr);
  assert.match(show.stdout, /url\s+: \(none\)\s+\[unset\]/);
  assert.match(show.stdout, /model\s+: explicit\/model\s+\[config\]/);
  assert.match(show.stdout, /manual endpoint is incomplete/);

  const json = JSON.parse(run(dir, ["--show", "--json"]).stdout);
  assert.deepStrictEqual(json.effective.model.value, ["explicit/model"]);
  assert.strictEqual(json.effective.model.source, "config");
  assert.strictEqual(json.effective.url.source, "unset");
  assert.strictEqual(json.effective.key.source, "unset");
});

test("--url/--key without a model warns that AI stays disabled", () => {
  const dir = tmp();
  const res = run(dir, ["--url", "https://example.com/v1/messages", "--key", "k"]);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /no --model given/);
  assert.match(res.stdout, /stay disabled/);
});

test("an unconfigured model is shown as not configured", () => {
  const dir = tmp();
  const show = run(dir, ["--show"]);
  assert.strictEqual(show.status, 0, show.stderr);
  assert.match(show.stdout, /model\s+: \(not configured\)\s+\[unset\]/);
  assert.match(show.stdout, /no manual LLM endpoint configured/);
});

test("--key-file stores a path and never prints the key", () => {
  const dir = tmp();
  const keyFile = path.join(dir, "llm.key");
  fs.writeFileSync(keyFile, "super-secret-key\n");
  const save = run(dir, ["--url", "https://example.com/v1/messages",
    "--key-file", keyFile, "--model", "test-model"]);
  assert.strictEqual(save.status, 0, save.stderr);
  assert.ok(!save.stdout.includes("super-secret-key"));
  const data = readConfig(dir);
  assert.ok(!("key" in data));
  assert.strictEqual(data.keyFile, path.resolve(keyFile));

  const show = run(dir, ["--show"]);
  assert.strictEqual(show.status, 0, show.stderr);
  assert.ok(!show.stdout.includes("super-secret-key"));
  assert.match(show.stdout, /key\s+: \(from file\)/);
  assert.match(show.stdout, /keyFile\s+: readable,/);

  const json = JSON.parse(run(dir, ["--show", "--json"]).stdout);
  assert.strictEqual(json.effective.keyFile.value, path.resolve(keyFile));
  assert.strictEqual(json.effective.keyFile.status.ok, true);
  assert.ok(!JSON.stringify(json).includes("super-secret-key"));
});

test("a relative key-file resolves against config.json's directory", () => {
  const dir = tmp();
  const keyFile = path.join(dir, "llm.key");
  fs.writeFileSync(keyFile, "file-secret\n");
  const save = run(dir, ["--url", "https://example.com/v1/messages",
    "--key-file", "llm.key", "--model", "test-model"]);
  assert.strictEqual(save.status, 0, save.stderr);
  assert.match(save.stdout, /keyFile:\s+llm\.key/);
  assert.strictEqual(readConfig(dir).keyFile, "llm.key");

  const show = run(dir, ["--show"]);
  assert.strictEqual(show.status, 0, show.stderr);
  assert.match(show.stdout, /keyFile\s+: readable,/);

  const json = JSON.parse(run(dir, ["--show", "--json"]).stdout);
  assert.strictEqual(json.effective.keyFile.value, "llm.key");
  assert.strictEqual(json.effective.keyFile.status.file, keyFile);
});

test("--key and --key-file conflict, and keyFile is not settable", () => {
  const dir = tmp();
  const keyFile = path.join(dir, "llm.key");
  fs.writeFileSync(keyFile, "k\n");
  let res = run(dir, ["--url", "https://example.com", "--key", "k",
    "--key-file", keyFile]);
  assert.notStrictEqual(res.status, 0);
  assert.match(res.stderr, /mutually exclusive/);

  res = run(dir, ["--set", "keyFile=/tmp/key"]);
  assert.notStrictEqual(res.status, 0);
  assert.match(res.stderr, /--key-file/);
});

test("a missing or empty key file is reported", () => {
  const dir = tmp();
  const keyFile = path.join(dir, "llm.key");
  let res = run(dir, ["--url", "https://example.com/v1/messages",
    "--key-file", keyFile, "--model", "test-model"]);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /key file not found/);

  fs.writeFileSync(keyFile, "  \n\n");
  res = run(dir, ["--key-file", keyFile]);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /key file empty/);
});

test("Git-Bash key paths resolve to native Windows paths", {
  skip: WIN ? false : "windows only"
}, () => {
  const lib = require(LIB);
  assert.strictEqual(lib.resolveKeyFile("/c/Users/test/llm.key"),
    "C:\\Users\\test\\llm.key");
  assert.strictEqual(lib.resolveKeyFile("/tmp/llm.key"),
    path.join(os.tmpdir(), "llm.key"));
});

test("saving merges existing and unknown keys", () => {
  const dir = tmp();
  fs.writeFileSync(configPath(dir), JSON.stringify({
    noAi: true, aiTimeoutMs: 5000, unknown: "keep"
  }));
  const res = run(dir, ["--url", "https://example.com/v1/messages",
    "--key", "test-key", "--model", "test-model"]);
  assert.strictEqual(res.status, 0, res.stderr);
  const data = readConfig(dir);
  assert.strictEqual(data.noAi, true);
  assert.strictEqual(data.aiTimeoutMs, 5000);
  assert.strictEqual(data.unknown, "keep");
  assert.strictEqual(data.url, "https://example.com/v1/messages");
});

test("--set and --unset apply typed values and preserve the rest", () => {
  const dir = tmp();
  const set = run(dir, ["--set", "noAi=true", "--set", "noAiScreen=true",
    "--set", "aiTimeoutMs=12000", "--set", "sourceDir=."]);
  assert.strictEqual(set.status, 0, set.stderr);
  let data = readConfig(dir);
  assert.strictEqual(data.noAi, true);
  assert.strictEqual(data.noAiScreen, true);
  assert.strictEqual(data.aiTimeoutMs, 12000);
  assert.strictEqual(data.sourceDir, path.resolve("."));

  const unset = run(dir, ["--unset", "noAi", "--unset", "noAiScreen",
    "--unset", "aiTimeoutMs"]);
  assert.strictEqual(unset.status, 0, unset.stderr);
  data = readConfig(dir);
  assert.ok(!("noAi" in data));
  assert.ok(!("noAiScreen" in data));
  assert.ok(!("aiTimeoutMs" in data));
  assert.strictEqual(data.sourceDir, path.resolve("."));
});

test("--set rejects secrets, unknown keys and malformed values", () => {
  const dir = tmp();
  const cases = [
    ["--set", "key=verysecretvalue"],
    ["--set", "url=https://example.com"],
    ["--set", "model=x"],
    ["--set", "unknown=1"],
    ["--set", "noAi"],
    ["--set", "noAi=maybe"],
    ["--set", "aiTimeoutMs=abc"],
    ["--set", "aiTimeoutMs=500"]
  ];
  for (const args of cases) {
    const res = run(dir, args);
    assert.notStrictEqual(res.status, 0, args.join(" ") + " should fail");
    assert.match(res.stderr, /^Error: /);
    assert.ok(!res.stderr.includes("verysecretvalue"), "a rejected value must not be echoed");
  }
  assert.ok(!fs.existsSync(configPath(dir)), "rejected writes must not create a file");
});

test("--show --json reports effective env overrides with sources", () => {
  const dir = tmp();
  fs.writeFileSync(configPath(dir), JSON.stringify({
    aiTimeoutMs: 12000, noAi: false
  }));
  const res = run(dir, ["--show", "--json"], {
    AUTOCOMMIT_AI_TIMEOUT_MS: "1000",
    AUTOCOMMIT_LLM_URL: "https://env.example/v1/messages",
    AUTOCOMMIT_LLM_KEY: "env-secret-key",
    AUTOCOMMIT_LLM_MODEL: "env-model"
  });
  assert.strictEqual(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.deepStrictEqual(parsed.effective.aiTimeoutMs, { value: 1000, source: "env" });
  assert.strictEqual(parsed.effective.noAi.source, "config");
  assert.strictEqual(parsed.effective.url.source, "env");
  assert.strictEqual(parsed.effective.key.source, "env");
  assert.ok(!res.stdout.includes("env-secret-key"), "env keys are masked too");
});

test("saving refuses to overwrite invalid JSON", () => {
  const dir = tmp();
  fs.writeFileSync(configPath(dir), "{ not json");
  const before = fs.readFileSync(configPath(dir));
  const res = run(dir, ["--set", "noAi=true"]);
  assert.notStrictEqual(res.status, 0);
  assert.match(res.stderr, /refusing to overwrite invalid/);
  assert.deepStrictEqual(fs.readFileSync(configPath(dir)), before);
});

test("--clear removes the whole file", () => {
  const dir = tmp();
  assert.strictEqual(run(dir, ["--set", "noAi=true"]).status, 0);
  const res = run(dir, ["--clear"]);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /Cleared /);
  assert.ok(!fs.existsSync(configPath(dir)));
});

test("hook runtimeSettings resolves env > config and ignores settings-only files as providers", () => {
  const helper = require(HELPER);
  const dir = tmp();
  fs.writeFileSync(configPath(dir), JSON.stringify({
    aiTimeoutMs: 5000,
    aiTotalMs: 6000,
    noAi: false,
    noAiScreen: true
  }));
  const keys = ["AUTOCOMMIT_CONFIG", "AUTOCOMMIT_AI_TIMEOUT_MS", "AUTOCOMMIT_NO_AI",
    "AUTOCOMMIT_NO_AI_SCREEN"];
  const saved = {};
  for (const key of keys) saved[key] = process.env[key];
  try {
    process.env.AUTOCOMMIT_CONFIG = configPath(dir);
    process.env.AUTOCOMMIT_AI_TIMEOUT_MS = "1000";
    delete process.env.AUTOCOMMIT_NO_AI;
    delete process.env.AUTOCOMMIT_NO_AI_SCREEN;
    let settings = helper.runtimeSettings();
    assert.strictEqual(settings.manual, null);
    assert.strictEqual(settings.manualIncomplete, false);
    assert.strictEqual(settings.aiTimeoutMs, 1000);
    assert.strictEqual(settings.aiTotalMs, 6000);
    assert.deepStrictEqual(settings.noAi, { value: false, source: "config" });
    assert.deepStrictEqual(settings.noAiScreen, { value: true, source: "config" });
    assert.strictEqual(helper.noAiScreenReason(settings), "config.json noAiScreen=true");

    process.env.AUTOCOMMIT_NO_AI = "0";
    process.env.AUTOCOMMIT_NO_AI_SCREEN = "0";
    settings = helper.runtimeSettings();
    assert.deepStrictEqual(settings.noAi, { value: false, source: "env" });
    assert.deepStrictEqual(settings.noAiScreen, { value: false, source: "env" });
    assert.strictEqual(helper.noAiScreenReason(settings), null);

    process.env.AUTOCOMMIT_NO_AI = "1";
    assert.strictEqual(helper.noAiReason(helper.runtimeSettings()), "AUTOCOMMIT_NO_AI=1");
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test("resolveSourceDir uses env, then config.json sourceDir", () => {
  const lib = require(LIB);
  const dir = tmp();
  const fromConfig = tmp();
  fs.writeFileSync(configPath(dir), JSON.stringify({ sourceDir: fromConfig }));
  const keys = ["AUTOCOMMIT_CONFIG", "AUTOCOMMIT_SOURCE_DIR"];
  const saved = {};
  for (const key of keys) saved[key] = process.env[key];
  try {
    process.env.AUTOCOMMIT_CONFIG = configPath(dir);
    delete process.env.AUTOCOMMIT_SOURCE_DIR;
    assert.strictEqual(lib.resolveSourceDir(""), path.resolve(fromConfig));

    process.env.AUTOCOMMIT_SOURCE_DIR = dir;
    assert.strictEqual(lib.resolveSourceDir(""), path.resolve(dir));
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});
