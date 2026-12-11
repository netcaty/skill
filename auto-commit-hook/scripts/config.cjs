#!/usr/bin/env node
// Show, save, set, unset, clear or test the auto-commit hook's user configuration.
"use strict";

const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");
const lib = require("./lib.cjs");

function parseArgs(argv) {
  const opts = {
    url: "", key: "", keyFile: "", model: "", sets: [], unsets: [],
    show: false, clear: false, test: false, json: false, help: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const take = () => {
      if (i + 1 >= argv.length) throw new Error(arg + " requires a value");
      return argv[++i];
    };
    switch (arg) {
      case "--url": opts.url = take(); break;
      case "--key": opts.key = take(); break;
      case "--key-file": opts.keyFile = take(); break;
      case "--model": opts.model = take(); break;
      case "--set": opts.sets.push(take()); break;
      case "--unset": opts.unsets.push(take().trim()); break;
      case "--show": opts.show = true; break;
      case "--clear": opts.clear = true; break;
      case "--test": opts.test = true; break;
      case "--json": opts.json = true; break;
      case "-h": case "--help": opts.help = true; break;
      default: throw new Error("Unknown option: " + arg);
    }
  }
  const writes = opts.url || opts.key || opts.keyFile || opts.model ||
    opts.sets.length || opts.unsets.length;
  if (opts.clear && (writes || opts.show || opts.test)) {
    throw new Error("--clear cannot be combined with other options");
  }
  if (opts.show && writes) {
    throw new Error("--show cannot be combined with write options");
  }
  if (opts.show && opts.test) {
    throw new Error("--show and --test cannot be combined");
  }
  if (opts.test && writes) {
    throw new Error("--test cannot be combined with write options; save first, then test");
  }
  if (opts.key && opts.keyFile) {
    throw new Error("--key and --key-file are mutually exclusive");
  }
  if (!opts.clear && !opts.show && !opts.test && !opts.help && !writes) {
    throw new Error("nothing to do (use --url/--key-file/--model/--set/--unset, --show, --test or --clear)");
  }
  return opts;
}

function parseAssignments(sets) {
  return sets.map(raw => {
    const at = raw.indexOf("=");
    if (at < 1) throw new Error("--set expects key=value, got: " + raw.split("=")[0]);
    return { key: raw.slice(0, at).trim(), value: raw.slice(at + 1) };
  });
}

function checkUnsets(unsets) {
  for (const key of unsets) {
    if (!lib.USER_CONFIG_KNOWN_KEYS.includes(key) || key === "savedAt") {
      throw new Error("Unknown config key: " + key);
    }
  }
}

function maskedView(data) {
  const out = { ...data };
  if (out.key !== undefined) out.key = lib.maskSecret(out.key);
  return out;
}

// --- --test: does the configured endpoint actually answer? --------------------
// Read-only: nothing is written to config.json, and the key is never printed.
// The request body is deliberately minimal (no reasoning/thinking switches) so
// an endpoint that rejects those extra fields is not reported as unreachable.

const PROBE_PROMPT = "ping";
const PROBE_MAX_TOKENS = 8;
const PROBE_MAX_BODY = 4096;

function clip(value, max) {
  const text = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

// Mirrors hooks/auto-commit-msg.cjs: first non-empty line, 8 KiB cap. lib's
// keyFileStatus() intentionally never returns the key itself.
function readKeyForTest(value, baseDir) {
  const file = lib.resolveKeyFile(value, baseDir);
  if (!file) return { key: "", error: "key file path is empty" };
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    return { key: "", error: "key file " + (err && err.code === "ENOENT" ? "not found" : "not readable") + ": " + file };
  }
  if (!stat.isFile()) return { key: "", error: "key file is not a regular file: " + file };
  if (stat.size > lib.KEY_FILE_MAX_BYTES) {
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

function describeProbeError(err, timeoutMs) {
  const cause = err && err.cause;
  const text = String((err && (err.message || err.name)) ||
    (cause && cause.message) || "request failed");
  const aborted = (err && err.name === "AbortError") ||
    /timeout/i.test(text) ||
    !!(cause && /abort|timeout/i.test(String(cause.message || "")));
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

function httpFailure(res, raw) {
  let detail = "";
  try {
    const body = String(raw || "").trim();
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
  return "HTTP " + res.statusCode + (res.statusMessage ? " " + res.statusMessage : "") +
    (detail ? ": " + detail : "");
}

// Resolves to { ok, ms, status?, error? }; never throws and never rejects.
function probeModel(url, key, model, timeoutMs) {
  return new Promise(resolve => {
    let target;
    try {
      target = new URL(url);
    } catch {
      resolve({ ok: false, ms: 0, error: "invalid URL: " + clip(url, 120) });
      return;
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      resolve({ ok: false, ms: 0, error: "unsupported URL scheme: " + target.protocol });
      return;
    }
    // Same style detection as the hook: /v1/messages is Anthropic, otherwise
    // OpenAI-compatible chat completions.
    const anthropic = /\/messages(\/?)$/i.test(url);
    const body = JSON.stringify({
      model,
      max_tokens: PROBE_MAX_TOKENS,
      messages: [{ role: "user", content: PROBE_PROMPT }]
    });
    const headers = {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body)
    };
    if (anthropic) {
      headers["x-api-key"] = key;
      headers["Authorization"] = "Bearer " + key;
      headers["anthropic-version"] = "2023-06-01";
    } else {
      headers["Authorization"] = "Bearer " + key;
    }

    const started = Date.now();
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      resolve(Object.assign({ ms: Date.now() - started }, result));
    };

    const mod = target.protocol === "https:" ? https : http;
    const req = mod.request(target, { method: "POST", headers }, res => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { if (raw.length < PROBE_MAX_BODY) raw += chunk; });
      res.on("end", () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          finish({ ok: false, error: httpFailure(res, raw) });
          return;
        }
        // A 2xx that is not JSON means something else answered (a proxy error
        // page, a captive portal), not the configured model endpoint.
        try {
          JSON.parse(raw);
        } catch {
          finish({ ok: false, status: res.statusCode,
            error: "HTTP " + res.statusCode + " but the response is not JSON" });
          return;
        }
        finish({ ok: true, status: res.statusCode });
      });
    });
    req.setTimeout(timeoutMs, () => {
      const err = new Error("timeout after " + timeoutMs + " ms");
      err.name = "TimeoutError";
      req.destroy(err);
    });
    req.on("error", err => finish({ ok: false, error: describeProbeError(err, timeoutMs) }));
    req.end(body);
  });
}

async function testEndpoint(opts) {
  const info = lib.effectiveConfig();
  const warnings = info.warnings.slice();
  const url = info.effective.url.value;
  const models = info.effective.model.value;

  // A literal key wins over a key file, as in the hook.
  let key = info.effective.key.value;
  if (!key && info.effective.keyFile.value) {
    const base = info.effective.keyFile.source === "env"
      ? process.cwd()
      : path.dirname(info.file);
    const loaded = readKeyForTest(info.effective.keyFile.value, base);
    key = loaded.key;
    if (!key) warnings.push(loaded.error);
  }

  if (info.effective.noAi.value) {
    warnings.push("noAi is on (" + info.effective.noAi.source +
      "), so the hook will not call the model even if this endpoint answers");
  }

  const missing = [];
  if (!url) missing.push("url");
  if (!key) missing.push("key or key-file");
  if (!models.length) missing.push("model");
  if (missing.length) {
    return {
      file: info.file,
      ok: false,
      incomplete: true,
      missing,
      url: url || "",
      model: "",
      ms: 0,
      attempts: [],
      warnings
    };
  }

  // Same budget the hook itself would use, so a timeout here is a real finding.
  const timeoutMs = info.effective.aiTimeoutMs.value || 8000;
  const attempts = [];
  let winner = "";
  let ms = 0;
  // Tried in order and stopped at the first answer, exactly as the hook does.
  for (const model of models) {
    const result = await probeModel(url, key, model, timeoutMs);
    const attempt = { model, ms: result.ms };
    if (result.ok) {
      attempt.ok = true;
      attempt.status = result.status;
      attempts.push(attempt);
      winner = model;
      ms = result.ms;
      break;
    }
    attempt.error = result.error;
    attempts.push(attempt);
  }

  return {
    file: info.file,
    ok: !!winner,
    incomplete: false,
    missing: [],
    url,
    model: winner,
    ms,
    timeoutMs,
    attempts,
    warnings
  };
}

function printTest(result) {
  const line = (label, value) => console.log(label.padEnd(12) + ": " + value);
  line("file", result.file);
  if (result.incomplete) {
    line("result", "FAILED - endpoint is incomplete (missing " + result.missing.join(", ") + ")");
    for (const warning of result.warnings) console.log("warning    : " + warning);
    console.log("Set it with: config --url <url> --model <model> --key-file <path>");
    return;
  }
  line("url", result.url);
  for (const attempt of result.attempts) {
    line("model", attempt.model + (attempt.ok
      ? "  ok (" + attempt.ms + " ms, HTTP " + attempt.status + ")"
      : "  FAILED - " + attempt.error));
  }
  if (result.ok) {
    line("result", "ok - the endpoint answered with " + result.model +
      " (" + result.ms + " ms, timeout " + result.timeoutMs + " ms)");
  } else {
    line("result", "FAILED - no configured model answered");
  }
  for (const warning of result.warnings) console.log("warning    : " + warning);
  if (!result.ok) {
    console.log("The hook falls back to the chore: update ... file list until this passes.");
  }
}

function save(opts) {
  const read = lib.readUserConfig();
  if (read.error) {
    throw new Error("refusing to overwrite invalid " + read.file + ": " + read.error +
      " (fix the file or run --clear)");
  }
  const data = { ...read.data };
  const warnings = [];
  const assignments = parseAssignments(opts.sets);
  const setKeys = new Set(assignments.map(item => item.key));
  for (const key of opts.unsets) {
    if (setKeys.has(key)) throw new Error(key + " is both set and unset");
  }
  checkUnsets(opts.unsets);

  if (opts.url || opts.key || opts.keyFile || opts.model) {
    if (opts.url) {
      const url = String(opts.url).trim();
      if (!url) throw new Error("--url must not be empty");
      data.url = url;
    }
    if (opts.key) {
      const key = String(opts.key).trim();
      if (!key) throw new Error("--key must not be empty");
      data.key = key;
      delete data.keyFile;
    }
    if (opts.keyFile) {
      const keyFile = lib.normalizeKeyFile(opts.keyFile);
      if (!keyFile) throw new Error("--key-file must not be empty");
      data.keyFile = keyFile;
      delete data.key;
    }
    const models = lib.normalizeModels(opts.model);
    if (models.length) data.model = models;
    else if (opts.model) throw new Error("--model must not be empty");
    else if (data.model === undefined) {
      warnings.push("no --model given; AI commit messages stay disabled until a model is configured");
    }
    if (data.keyFile) {
      const status = lib.keyFileStatus(data.keyFile, path.dirname(lib.userConfigFile()));
      if (!status.ok) {
        warnings.push("key file " + status.reason + ": " + data.keyFile +
          " (create it and write the key there, not in chat)");
      }
    }
  }

  for (const item of assignments) {
    data[item.key] = lib.validateConfigValue(item.key, item.value);
  }
  for (const key of opts.unsets) {
    if (!(key in data)) warnings.push("not set: " + key);
    delete data[key];
  }
  data.savedAt = new Date().toISOString();

  const envKey = process.env.AUTOCOMMIT_LLM_KEY ||
    process.env.AUTOCOMMIT_LLM_KEY_FILE;
  const hasKey = !!(data.key || data.keyFile || envKey);
  const partial = (data.url || data.key || data.keyFile || data.model) &&
    !(data.url && hasKey && lib.normalizeModels(data.model).length);
  if (partial) {
    warnings.push("incomplete LLM configuration (need url, key or key-file, and model); " +
      "AI commit messages stay disabled");
  }

  lib.writeUserConfig(data);
  return { data, warnings };
}

function show(opts) {
  const info = lib.effectiveConfig();
  if (opts.json) {
    console.log(JSON.stringify({
      file: info.file,
      configPathSource: process.env.AUTOCOMMIT_CONFIG ? "AUTOCOMMIT_CONFIG" : "default",
      exists: info.exists,
      saved: maskedView(info.data),
      effective: {
        ...info.effective,
        key: { ...info.effective.key, value: lib.maskSecret(info.effective.key.value) }
      },
      warnings: info.warnings
    }));
    return;
  }
  const line = (label, value, source) => {
    console.log(label.padEnd(12) + ": " + value + (source ? "  [" + source + "]" : ""));
  };
  line("file", info.file + (info.exists ? "" : " (missing)"));
  const endpointLine = (key, valueOverride) => {
    const item = info.effective[key];
    const value = valueOverride !== undefined ? valueOverride : item.value;
    line(key, value === "" ? "(none)" : value, item.source);
  };
  endpointLine("url");
  const keyItem = info.effective.key;
  const keyFileItem = info.effective.keyFile;
  if (keyItem.value) {
    line("key", lib.maskSecret(keyItem.value), keyItem.source);
  } else if (keyFileItem.value) {
    const shownFile = keyFileItem.status && keyFileItem.status.file
      ? keyFileItem.status.file
      : keyFileItem.value;
    line("key", "(from file) " + shownFile, keyFileItem.source);
    if (keyFileItem.status) {
      line("keyFile", keyFileItem.status.ok
        ? "readable, " + keyFileItem.status.bytes + " byte(s)"
        : keyFileItem.status.reason,
      keyFileItem.status.ok ? "ok" : "warning");
    }
  } else {
    line("key", "(none)", keyItem.source || "unset");
  }
  const modelItem = info.effective.model;
  line("model",
    modelItem.value.length ? modelItem.value.join(", ") : "(not configured)",
    modelItem.source);
  line("noAi", String(info.effective.noAi.value), info.effective.noAi.source);
  line("noAiScreen", String(info.effective.noAiScreen.value),
    info.effective.noAiScreen.source);
  const msText = (item, fallback) => item.value !== null ? String(item.value) : fallback;
  line("aiTimeoutMs", msText(info.effective.aiTimeoutMs, "8000 (per attempt)"),
    info.effective.aiTimeoutMs.source);
  line("aiTotalMs", msText(info.effective.aiTotalMs, "13000 (per task)"),
    info.effective.aiTotalMs.source);
  line("sourceDir", info.effective.sourceDir.value ||
    "(from .source.json)", info.effective.sourceDir.source);
  for (const warning of info.warnings) console.log("warning    : " + warning);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log([
      "Usage: node config.cjs [options]",
      "",
      "Manage ~/.agents/skills/auto-commit-hook/config.json. The hook only reads",
      "this file; environment variables outrank it per key.",
      "",
      "Manual LLM endpoint (url + key or key-file + model):",
      "  --url <llm-url>        full endpoint URL, anthropic (/v1/messages) or",
      "                         openai (/v1/chat/completions) style",
      "  --key-file <path>      file holding the API key (preferred; the key never",
      "                         enters chat or config.json); relative paths are",
      "                         resolved against config.json's directory",
      "  --key <api-key>        literal key for local use only; agents must not use it",
      "  --model <id[,id...]>   model id(s), tried in order",
      "",
      "Runtime settings (file only; never pass a key through --set):",
      "  --set key=value        one of: noAi, noAiScreen, aiTimeoutMs,",
      "                         aiTotalMs, sourceDir; repeatable",
      "  --unset key            remove a saved key; repeatable",
      "",
      "Inspect:",
      "  --show [--json]        effective values and their source (key masked)",
      "  --test [--json]        send one tiny request per configured model and",
      "                         report whether the endpoint answers (read-only;",
      "                         never prints the key)",
      "  --clear                remove the whole config.json"
    ].join("\n"));
    return;
  }
  if (opts.clear) {
    const file = lib.userConfigFile();
    if (fs.existsSync(file)) {
      fs.rmSync(file);
      console.log(opts.json ? JSON.stringify({ file, cleared: true })
        : "Cleared " + file + " (AI commit messages disabled until a manual endpoint is configured).");
    } else {
      console.log(opts.json ? JSON.stringify({ file, cleared: false })
        : "No config to clear (" + file + ").");
    }
    return;
  }
  if (opts.show) {
    show(opts);
    return;
  }
  if (opts.test) {
    // A failing endpoint is a real result, not a usage error: report it and
    // exit non-zero so a caller can tell "unreachable" from "nothing to do".
    return testEndpoint(opts).then(result => {
      if (opts.json) console.log(JSON.stringify(result));
      else printTest(result);
      if (!result.ok) process.exitCode = 1;
    });
  }
  const result = save(opts);
  if (opts.json) {
    console.log(JSON.stringify({
      file: lib.userConfigFile(),
      exists: true,
      saved: maskedView(result.data),
      warnings: result.warnings
    }));
    return;
  }
  for (const warning of result.warnings) console.log("Warning: " + warning);
  console.log("Saved config:");
  console.log("  file : " + lib.userConfigFile());
  for (const key of lib.USER_CONFIG_KNOWN_KEYS) {
    if (!(key in result.data) || key === "savedAt") continue;
    const value = key === "key" ? lib.maskSecret(result.data[key]) : result.data[key];
    console.log("  " + (key + ":").padEnd(13) + " " +
      (Array.isArray(value) ? value.join(", ") : value));
  }
  console.log("The hook applies this config at runtime; " +
    "AUTOCOMMIT_* env vars still win per key.");
}

try {
  // --test is async and resolves before the process should exit, so the
  // promise it returns is awaited here instead of inside main().
  Promise.resolve(main()).catch(err => {
    console.error("Error: " + err.message);
    process.exitCode = 1;
  });
} catch (err) {
  console.error("Error: " + err.message);
  process.exitCode = 1;
}
