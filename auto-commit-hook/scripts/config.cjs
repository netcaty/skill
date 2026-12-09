#!/usr/bin/env node
// Show, save, set, unset or clear the auto-commit hook's user configuration.
"use strict";

const fs = require("fs");
const path = require("path");
const lib = require("./lib.cjs");

function parseArgs(argv) {
  const opts = {
    url: "", key: "", keyFile: "", model: "", sets: [], unsets: [],
    show: false, clear: false, json: false, help: false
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
      case "--json": opts.json = true; break;
      case "-h": case "--help": opts.help = true; break;
      default: throw new Error("Unknown option: " + arg);
    }
  }
  const writes = opts.url || opts.key || opts.keyFile || opts.model ||
    opts.sets.length || opts.unsets.length;
  if (opts.clear && (writes || opts.show)) {
    throw new Error("--clear cannot be combined with other options");
  }
  if (opts.show && writes) {
    throw new Error("--show cannot be combined with write options");
  }
  if (opts.key && opts.keyFile) {
    throw new Error("--key and --key-file are mutually exclusive");
  }
  if (!opts.clear && !opts.show && !opts.help && !writes) {
    throw new Error("nothing to do (use --url/--key-file/--model/--set/--unset, --show or --clear)");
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
  main();
} catch (err) {
  console.error("Error: " + err.message);
  process.exitCode = 1;
}
