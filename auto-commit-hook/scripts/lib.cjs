"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

const SKILL_ROOT = path.resolve(__dirname, "..");
const ASSET_DIR = path.join(SKILL_ROOT, "hooks");
const SCRIPT_NAME = "auto-commit.sh";
const HELPER_NAME = "auto-commit-msg.cjs";
const DEFAULT_TIMEOUT_MS = 30000;

// The two hook files install.cjs copies to the agent's asset directory.
const ASSET_FILES = [SCRIPT_NAME, HELPER_NAME];

// Agent registry — the authoritative install-side facts per supported agent.
// Adding an agent means adding one defineAgent() entry here; a genuinely new
// hook format also needs a HOOK_SCHEMA_WRITERS entry (below) and a marker line
// in the detection table of hooks/auto-commit.sh. LLM access is not per-agent:
// it is always the manual endpoint in config.json / AUTOCOMMIT_LLM_*.
//
// Detection uses one brand-specific variable per agent; priority decides ties
// when two hosts are visible at once (for example Claude Code inside a ZCode
// terminal). Qoder needs two because the hook env and the tool shell differ.

const FALLBACK_AGENT = "zcode";
const AGY_HOOK_NAME = "auto-commit";
const AGY_HOOK_EVENTS = new Set([
  "SessionStart", "PreToolUse", "PostToolUse",
  "PreInvocation", "PostInvocation", "Stop"
]);

function defineAgent(profile) {
  return Object.freeze(Object.assign({ priority: 1000 }, profile));
}

const AGENT_PROFILES = {
  zcode: defineAgent({
    name: "zcode",
    priority: 20,
    detect(env) {
      return !!env.ZCODE_SESSION_ID;
    },
    installDir(home) {
      return path.join(home, ".zcode", "hooks", "auto-commit");
    },
    configPaths(project, home) {
      return {
        workspace: path.join(project, ".zcode", "config.json"),
        user: path.join(home, ".zcode", "cli", "config.json")
      };
    },
    hookSchema: "process-events"
  }),
  workbuddy: defineAgent({
    name: "workbuddy",
    priority: 10,
    detect(env) {
      // WorkBuddy 5.12 still exports the product name (APP_NAME/APP_PATH/
      // IS_PACKAGED are the same signal; one is enough).
      return /\bworkbuddy\b/i.test(env.WORKBUDDY_PRODUCT_NAME || "");
    },
    installDir(home) {
      return path.join(home, ".workbuddy", "hooks", "auto-commit");
    },
    // WorkBuddy's CLI home is fixed at ~/.workbuddy; the settings.json name
    // follows the verified project-level layout. No env-var lookup.
    configPaths(project, home) {
      return {
        workspace: path.join(project, ".workbuddy", "settings.json"),
        user: path.join(home, ".workbuddy", "settings.json")
      };
    },
    hookSchema: "command-flat"
  }),
  claude: defineAgent({
    name: "claude",
    priority: 30,
    // CLAUDECODE is set only inside Claude Code; ZCode's CLAUDE_* variables do
    // not collide with it, and this profile still runs after zcode's.
    detect(env) {
      return !!env.CLAUDECODE;
    },
    installDir(home) {
      return path.join(home, ".claude", "hooks", "auto-commit");
    },
    // Claude Code merges user settings with both project files. The hook
    // command embeds this machine's bash path, so the project scope targets
    // the personal settings.local.json; settings.json is team-shared.
    configPaths(project, home) {
      return {
        workspace: path.join(project, ".claude", "settings.local.json"),
        user: path.join(home, ".claude", "settings.json")
      };
    },
    hookSchema: "command-flat-claude"
  }),
  qoder: defineAgent({
    name: "qoder",
    priority: 35,
    // QODER_PROJECT_DIR exists in the hook env; QODER_CLI is the tool-shell
    // equivalent. One of the two covers each context.
    detect(env) {
      return !!(env.QODER_PROJECT_DIR || env.QODER_CLI);
    },
    installDir(home) {
      return path.join(home, ".qoder", "hooks", "auto-commit");
    },
    // Like Claude Code: the hook command embeds this machine's bash path, so
    // the project scope targets the personal settings.local.json.
    configPaths(project, home) {
      return {
        workspace: path.join(project, ".qoder", "settings.local.json"),
        user: path.join(home, ".qoder", "settings.json")
      };
    },
    hookSchema: "command-flat-claude"
  }),
  agy: defineAgent({
    name: "agy",
    priority: 40,
    detect(env) {
      return !!env.ANTIGRAVITY_CONVERSATION_ID;
    },
    installDir(home) {
      return path.join(home, ".gemini", "hooks", "auto-commit");
    },
    configPaths(project, home) {
      return {
        workspace: path.join(project, ".agents", "hooks.json"),
        user: path.join(home, ".gemini", "config", "hooks.json")
      };
    },
    hookSchema: "named-flat"
  })
};

const AGENTS = Object.keys(AGENT_PROFILES);

function getAgentProfile(agent) {
  return AGENT_PROFILES[agent] || null;
}

// Each agent gets its own asset copy, so uninstalling one never breaks the others.
function installDir(agent) {
  const profile = getAgentProfile(agent) || AGENT_PROFILES[FALLBACK_AGENT];
  return profile.installDir(os.homedir());
}
function installScript(agent) { return path.join(installDir(agent), SCRIPT_NAME); }
function installHelper(agent) { return path.join(installDir(agent), HELPER_NAME); }
function stateFile(agent) { return path.join(installDir(agent), "install-state.json"); }

// Same one-marker-per-agent table as hooks/auto-commit.sh; keep both in sync.
function detectAgent() {
  const profiles = Object.values(AGENT_PROFILES).sort((a, b) => a.priority - b.priority);
  for (const profile of profiles) {
    if (profile.detect(process.env)) return profile.name;
  }
  return FALLBACK_AGENT;
}

function parseArgs(argv) {
  const opts = {
    scope: "user",
    agent: "",
    agentSource: "",
    project: "",
    config: "",
    source: "",
    timeoutMs: DEFAULT_TIMEOUT_MS,
    purge: false,
    dryRun: false,
    force: false,
    json: false,
    all: false,
    help: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const take = () => {
      if (i + 1 >= argv.length) throw new Error(arg + " requires a value");
      return argv[++i];
    };
    switch (arg) {
      case "--scope":
        opts.scope = take();
        break;
      case "--agent":
        opts.agent = take();
        break;
      case "--project":
        opts.project = take();
        break;
      case "--config":
        opts.config = take();
        break;
      case "--source":
        opts.source = take();
        break;
      case "--timeout":
        opts.timeoutMs = Number(take());
        break;
      case "--purge":
        opts.purge = true;
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--force":
        opts.force = true;
        break;
      case "--json":
        opts.json = true;
        break;
      case "--all":
        opts.all = true;
        break;
      case "-h":
      case "--help":
        opts.help = true;
        break;
      default:
        throw new Error("Unknown option: " + arg);
    }
  }
  if (opts.scope !== "workspace" && opts.scope !== "user") {
    throw new Error("--scope must be workspace or user");
  }
  if (!opts.agent) {
    opts.agent = detectAgent();
    opts.agentSource = "detected";
  } else {
    opts.agentSource = "flag";
  }
  if (!AGENTS.includes(opts.agent)) {
    throw new Error("--agent must be one of: " + AGENTS.join(", "));
  }
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs < 1000) {
    throw new Error("--timeout must be at least 1000 ms");
  }
  return opts;
}

function realish(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// Same path on the current platform (Windows and macOS compare
// case-insensitively by default) and behind junctions/symlinks.
function samePath(a, b) {
  return realish(a).toLowerCase() === realish(b).toLowerCase();
}

let warnedSkillDir = false;

function projectDir(opts) {
  const project = path.resolve(opts.project || process.env.CODEBUDDY_PROJECT_DIR ||
    process.env.QODER_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR ||
    process.env.ZCODE_PROJECT_DIR || process.cwd());
  // The scripts can be invoked from anywhere, but they used to be run from the
  // skill directory, which made workspace scope target the skill itself. Warn
  // once instead of silently installing a project hook into the skill checkout.
  if (opts.scope === "workspace" && !opts.project && !warnedSkillDir &&
      samePath(project, SKILL_ROOT)) {
    warnedSkillDir = true;
    console.error("warning: workspace scope resolved to the skill directory (" +
      project + "); run from the target repository or pass --project <dir>");
  }
  return project;
}

function configPath(opts) {
  if (opts.config) return path.resolve(opts.config);
  const profile = getAgentProfile(opts.agent) || AGENT_PROFILES[FALLBACK_AGENT];
  const paths = profile.configPaths(projectDir(opts), os.homedir());
  return opts.scope === "user" ? paths.user : paths.workspace;
}

function otherConfigPath(opts) {
  if (opts.config) return "";
  return configPath(Object.assign({}, opts, {
    scope: opts.scope === "user" ? "workspace" : "user"
  }));
}

function readConfig(file) {
  if (!fs.existsSync(file)) return { exists: false, data: {} };
  const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  if (!raw.trim()) return { exists: true, data: {} };
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error("Cannot parse " + file + ": " + err.message);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(file + " must contain a JSON object");
  }
  return { exists: true, data };
}

// Config backups live under the agent's asset directory, never next to the
// config: a workspace config may be gitignored while its `.bak` sibling is
// not, and the hook's own `git add -A` would then commit a copy of local
// settings (which can contain tokens). The path hash keeps user, workspace
// and --config targets that share a basename apart.
function backupFile(file, agent) {
  const dir = path.join(installDir(agent), "backups");
  const hash = crypto.createHash("sha1").update(path.resolve(file)).digest("hex").slice(0, 8);
  return path.join(dir, path.basename(file) + "." + hash + ".auto-commit.bak");
}

function writeConfig(file, data, agent) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let backup = "";
  if (fs.existsSync(file)) {
    backup = backupFile(file, agent);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.copyFileSync(file, backup);
  }
  const tmp = file + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch {
    try { fs.rmSync(file, { force: true }); } catch {}
    fs.renameSync(tmp, file);
  }
  return backup;
}

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function previousEnabledValue(config) {
  const hooks = config && config.hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return "missing";
  return Object.prototype.hasOwnProperty.call(hooks, "enabled") ? hooks.enabled : "missing";
}

// Claude Code (likewise Qoder under .qoder) merges hooks from user settings,
// project settings.json and project settings.local.json; disableAllHooks /
// allowManagedHooksOnly in any of them stops a registered Stop hook. A managed
// policy file cannot be read from here, so this is best-effort.
function mergedSettingsFiles(agent, project) {
  const dir = agent === "qoder" ? ".qoder" : ".claude";
  return [
    path.join(os.homedir(), dir, "settings.json"),
    path.join(project, dir, "settings.json"),
    path.join(project, dir, "settings.local.json")
  ];
}

function claudeDisableFlags(project) {
  const out = [];
  const seen = new Set();
  for (const file of mergedSettingsFiles("claude", project)) {
    const key = path.resolve(file).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const { data } = readConfig(file);
      if (data.disableAllHooks === true) out.push({ file, flag: "disableAllHooks" });
      if (data.allowManagedHooksOnly === true) out.push({ file, flag: "allowManagedHooksOnly" });
    } catch {}
  }
  return out;
}

function isOurHook(hook) {
  if (!hook || typeof hook !== "object") return false;
  if (hook.type === "process") {
    const args = Array.isArray(hook.args) ? hook.args : [];
    return args.some(a => typeof a === "string" && /(^|[\\/])auto-commit\.sh$/i.test(a));
  }
  if (hook.type === "command" || hook.type === undefined) {
    return typeof hook.command === "string" && /auto-commit\.sh/i.test(hook.command);
  }
  return false;
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Antigravity (agy) hooks.json has top-level named hook specs:
//   { "<name>": { enabled?: bool, Stop?: [handler...], PreToolUse?: [{matcher, hooks: [...]}] } }
function eachNamedHook(config, fn) {
  if (!isPlainObject(config)) return;
  for (const [name, spec] of Object.entries(config)) {
    if (name === "hooks" || !isPlainObject(spec)) continue;
    for (const [event, entries] of Object.entries(spec)) {
      if (!AGY_HOOK_EVENTS.has(event) || !Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!entry || typeof entry !== "object") continue;
        if (Array.isArray(entry.hooks)) {
          for (const hook of entry.hooks) fn(hook, event, entry, name, spec);
        } else if (typeof entry.command === "string" ||
                   entry.type === "command" || entry.type === "process") {
          fn(entry, event, null, name, spec);
        }
      }
    }
  }
}

// The hosts lay hooks out differently: ZCode nests them under
// hooks.events.<Event>[], WorkBuddy/Claude/Qoder hang arrays directly off
// hooks.<Event>[], and Antigravity puts named hook objects at the root.
function eventArrays(hooks) {
  const out = [];
  if (!hooks || typeof hooks !== "object") return out;
  const container = hooks.events && typeof hooks.events === "object" ? hooks.events : hooks;
  for (const [event, groups] of Object.entries(container)) {
    if (!Array.isArray(groups)) continue;
    out.push({ event, groups, container });
  }
  return out;
}

function eachHook(config, fn) {
  for (const { event, groups } of eventArrays(config && config.hooks)) {
    for (const group of groups) {
      if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) continue;
      for (const hook of group.hooks) fn(hook, event, group, null, null);
    }
  }
  eachNamedHook(config, fn);
}

function countOurHooks(config) {
  let count = 0;
  eachHook(config, hook => { if (isOurHook(hook)) count++; });
  return count;
}

function countAllHooks(config) {
  let count = 0;
  eachHook(config, () => { count++; });
  return count;
}

function findOurHook(config) {
  let found = null;
  eachHook(config, hook => { if (!found && isOurHook(hook)) found = hook; });
  return found;
}

function namedHookEnabled(config) {
  let enabled = true;
  let found = false;
  eachNamedHook(config, (hook, _event, _group, _name, spec) => {
    if (!found && isOurHook(hook)) {
      found = true;
      enabled = !spec || spec.enabled !== false;
    }
  });
  return found ? enabled : false;
}

function stripOurHooks(hooks) {
  let removed = 0;
  for (const { event, groups, container } of eventArrays(hooks)) {
    const kept = [];
    for (const group of groups) {
      if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) {
        kept.push(group);
        continue;
      }
      const next = group.hooks.filter(hook => {
        if (isOurHook(hook)) { removed++; return false; }
        return true;
      });
      if (next.length) kept.push(Object.assign({}, group, { hooks: next }));
    }
    if (kept.length) container[event] = kept;
    else delete container[event];
  }
  if (hooks && hooks.events && typeof hooks.events === "object" &&
      Object.keys(hooks.events).length === 0) {
    delete hooks.events;
  }
  return removed;
}

function stripConfigHooks(config) {
  if (!isPlainObject(config)) return 0;
  let removed = 0;
  if (isPlainObject(config.hooks)) {
    removed += stripOurHooks(config.hooks);
    if (Object.keys(config.hooks).length === 0) delete config.hooks;
  }
  for (const [name, spec] of Object.entries(config)) {
    if (name === "hooks" || !isPlainObject(spec)) continue;
    let touched = false;
    for (const [event, entries] of Object.entries(spec)) {
      if (!AGY_HOOK_EVENTS.has(event) || !Array.isArray(entries)) continue;
      const kept = [];
      for (const entry of entries) {
        if (!entry || typeof entry !== "object") {
          kept.push(entry);
          continue;
        }
        if (Array.isArray(entry.hooks)) {
          const next = entry.hooks.filter(hook => {
            if (isOurHook(hook)) { removed++; touched = true; return false; }
            return true;
          });
          if (next.length) kept.push(Object.assign({}, entry, { hooks: next }));
        } else if (isOurHook(entry)) {
          removed++;
          touched = true;
        } else {
          kept.push(entry);
        }
      }
      if (kept.length) spec[event] = kept;
      else delete spec[event];
    }
    if (touched && Object.keys(spec).every(k => k === "enabled")) {
      delete config[name];
    }
  }
  return removed;
}

// Hook JSON schema writers, keyed by AGENT_PROFILES[...].hookSchema; the
// prologue (hooks object validation + stripOurHooks) is in ensureStopHook.
// commandFlat: WorkBuddy, Claude Code and Qoder use flat hooks.Stop[] with a
// quoted command string, no hooks.enabled and no events layer, whole-second
// timeout; statusMessage is only added where it is known to be supported.
const commandFlat = statusMessage => function (hooks, bash, script, timeoutMs) {
  if (hooks.Stop !== undefined && !Array.isArray(hooks.Stop)) {
    throw new Error("Existing 'hooks.Stop' value is not an array; refusing to modify it");
  }
  if (!Array.isArray(hooks.Stop)) hooks.Stop = [];
  const hook = {
    type: "command",
    command: hookCommandWorkbuddy(bash, script),
    timeout: Math.max(1, Math.round(timeoutMs / 1000))
  };
  if (statusMessage) hook.statusMessage = statusMessage;
  hooks.Stop.push({ hooks: [hook] });
  return hooks;
};

const HOOK_SCHEMA_WRITERS = {
  "command-flat": commandFlat(""),
  "command-flat-claude": commandFlat("Running Auto-commit Hook"),
  // Antigravity (agy): top-level named hook map, flat Stop[] handler list,
  // whole-second timeout.
  "named-flat"(config, bash, script, timeoutMs) {
    if (config[AGY_HOOK_NAME] !== undefined && !isPlainObject(config[AGY_HOOK_NAME])) {
      throw new Error("Existing '" + AGY_HOOK_NAME + "' value is not a JSON object; refusing to modify it");
    }
    if (!config[AGY_HOOK_NAME]) config[AGY_HOOK_NAME] = {};
    const spec = config[AGY_HOOK_NAME];
    if (spec.Stop !== undefined && !Array.isArray(spec.Stop)) {
      throw new Error("Existing '" + AGY_HOOK_NAME + ".Stop' value is not an array; refusing to modify it");
    }
    if (!Array.isArray(spec.Stop)) spec.Stop = [];
    if (spec.enabled === false) delete spec.enabled;
    spec.Stop.push({
      type: "command",
      command: hookCommandAgy(bash, script),
      timeout: Math.max(1, Math.round(timeoutMs / 1000))
    });
    return config;
  },
  // ZCode nests entries under hooks.events.<Event>[] as process argv and
  // requires hooks.enabled: true.
  "process-events"(hooks, bash, script, timeoutMs) {
    if (hooks.events !== undefined &&
        (hooks.events === null || typeof hooks.events !== "object" || Array.isArray(hooks.events))) {
      throw new Error("Existing 'hooks.events' value is not a JSON object; refusing to modify it");
    }
    if (!hooks.events) hooks.events = {};
    const events = hooks.events;
    if (events.Stop !== undefined && !Array.isArray(events.Stop)) {
      throw new Error("Existing 'hooks.events.Stop' value is not an array; refusing to modify it");
    }
    // stripOurHooks drops empty event arrays; re-create Stop before appending.
    if (!Array.isArray(events.Stop)) events.Stop = [];
    events.Stop.push({
      hooks: [{
        type: "process",
        command: bash,
        args: [script],
        timeoutMs: timeoutMs,
        statusMessage: "Running Auto-commit Hook"
      }]
    });
    hooks.enabled = true;
    return hooks;
  }
};

function ensureStopHook(config, bash, script, timeoutMs, agent) {
  const profile = getAgentProfile(agent) || AGENT_PROFILES[FALLBACK_AGENT];
  const writer = HOOK_SCHEMA_WRITERS[profile.hookSchema];
  if (!writer) throw new Error("Unknown hook schema: " + profile.hookSchema);
  if (profile.hookSchema === "named-flat") {
    if (!isPlainObject(config)) {
      throw new Error("Config root is not a JSON object; refusing to modify it");
    }
    stripConfigHooks(config);
    return writer(config, bash, script, timeoutMs);
  }
  if (config.hooks !== undefined &&
      (config.hooks === null || typeof config.hooks !== "object" || Array.isArray(config.hooks))) {
    throw new Error("Existing 'hooks' value is not a JSON object; refusing to modify it");
  }
  if (!config.hooks) config.hooks = {};
  stripOurHooks(config.hooks);
  return writer(config.hooks, bash, script, timeoutMs);
}

function winSlashPath(p) {
  return path.resolve(p).replace(/\\/g, "/");
}

// A single shell string with quoted, forward-slash paths (verified against a
// real .workbuddy/settings.json entry).
function hookCommandWorkbuddy(bash, script) {
  return '"' + winSlashPath(bash) + '" "' + winSlashPath(script) + '"';
}

// Antigravity executes command hooks via `cmd /c` on Windows and `sh -c` on
// Unix. On Windows, `cmd /c "exe" "arg"` fails because cmd strips the first
// and last quote when >2 quotes appear; unquoted paths (when safe) or
// `call "exe" "arg"` avoid that parsing quirk.
function hookCommandAgy(bash, script) {
  const b = winSlashPath(bash);
  const s = winSlashPath(script);
  if (process.platform === "win32") {
    const needsQuote = v => /[\s"&|<>^()%!]/.test(v);
    if (!needsQuote(b) && !needsQuote(s)) return b + " " + s;
    return 'call "' + b + '" "' + s + '"';
  }
  return '"' + b + '" "' + s + '"';
}

function hookCommandForAgent(agent, bash, script) {
  return agent === "agy" ? hookCommandAgy(bash, script) : hookCommandWorkbuddy(bash, script);
}

function findBash(agent) {
  // Prefer the bash WorkBuddy itself ships; it is always present where the
  // WorkBuddy scope can be installed.
  if (agent === "workbuddy") {
    const bundled = process.env.CODEBUDDY_CODE_GIT_BASH_PATH;
    if (bundled && isFile(bundled)) return path.resolve(bundled);
  }
  // Claude Code exports the bash it uses for hook commands (and points SHELL at
  // it in Git Bash mode); Qoder likewise points SHELL at its bundled Git Bash.
  // Prefer that exact binary for the registration.
  if (agent === "claude" || agent === "qoder") {
    for (const candidate of [process.env.CLAUDE_CODE_GIT_BASH_PATH, process.env.SHELL]) {
      if (candidate && /(^|[\\/])bash(\.exe)?$/i.test(candidate) && isFile(candidate)) {
        return path.resolve(candidate);
      }
    }
  }
  const explicit = process.env.AUTOCOMMIT_BASH;
  if (explicit && isFile(explicit)) return path.resolve(explicit);
  if (process.platform !== "win32") {
    for (const p of ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash"]) {
      if (isFile(p)) return p;
    }
    try {
      const out = execFileSync("bash", ["-c", "command -v bash"], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]
      });
      const p = out.trim().split(/\r?\n/)[0];
      if (p && isFile(p)) return p;
    } catch {}
    return "";
  }

  const candidates = [];
  const pf = process.env.ProgramFiles;
  const pfx86 = process.env["ProgramFiles(x86)"];
  const local = process.env.LOCALAPPDATA;
  const home = process.env.USERPROFILE || os.homedir();
  if (pf) {
    candidates.push(path.join(pf, "Git", "bin", "bash.exe"));
    candidates.push(path.join(pf, "Git", "usr", "bin", "bash.exe"));
  }
  if (pfx86) {
    candidates.push(path.join(pfx86, "Git", "bin", "bash.exe"));
    candidates.push(path.join(pfx86, "Git", "usr", "bin", "bash.exe"));
  }
  if (local) {
    candidates.push(path.join(local, "Programs", "Git", "bin", "bash.exe"));
    candidates.push(path.join(local, "Programs", "Git", "usr", "bin", "bash.exe"));
  }
  if (home) {
    candidates.push(path.join(home, "scoop", "apps", "git", "current", "usr", "bin", "bash.exe"));
    candidates.push(path.join(home, "scoop", "apps", "git", "current", "bin", "bash.exe"));
    candidates.push(path.join(home, "scoop", "shims", "bash.exe"));
  }
  if (process.env.GIT_INSTALL_ROOT) {
    candidates.push(path.join(process.env.GIT_INSTALL_ROOT, "usr", "bin", "bash.exe"));
    candidates.push(path.join(process.env.GIT_INSTALL_ROOT, "bin", "bash.exe"));
  }
  for (const p of candidates) {
    if (isFile(p)) return p;
  }
  try {
    const out = execFileSync("where.exe", ["bash.exe"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true
    });
    for (const line of out.split(/\r?\n/)) {
      const p = line.trim();
      if (!p || !isFile(p)) continue;
      // WSL's bash cannot run a Windows script path; skip it.
      if (/[\\/]Windows[\\/]System32[\\/]bash\.exe$/i.test(p)) continue;
      return p;
    }
  } catch {}
  return "";
}

function toPosixPath(p) {
  if (process.platform !== "win32") return p;
  const abs = path.resolve(p);
  if (abs.startsWith("\\\\")) return "//" + abs.slice(2).replace(/\\/g, "/");
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(abs);
  if (!match) return abs.replace(/\\/g, "/");
  return "/" + match[1].toLowerCase() + "/" + match[2].replace(/\\/g, "/");
}

function installAssets(agent) {
  const dir = installDir(agent);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of [SCRIPT_NAME, HELPER_NAME]) {
    const src = path.join(ASSET_DIR, name);
    if (!isFile(src)) throw new Error("Missing bundled asset: " + src);
    fs.copyFileSync(src, path.join(dir, name));
  }
  if (process.platform !== "win32") {
    for (const name of [SCRIPT_NAME, HELPER_NAME]) {
      try { fs.chmodSync(path.join(dir, name), 0o755); } catch {}
    }
  }
}

function readState(agent) {
  try {
    const state = JSON.parse(fs.readFileSync(stateFile(agent), "utf8"));
    if (state && typeof state === "object" &&
        state.installs && typeof state.installs === "object") {
      return state;
    }
  } catch {}
  return { version: 1, installs: {} };
}

// Written by hooks/auto-commit.sh; expected skips (clean tree, not a repo)
// leave it untouched.
function readLastRun(agent) {
  try {
    const data = JSON.parse(fs.readFileSync(
      path.join(installDir(agent), "last-run.json"), "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

// Makes hooks/auto-commit.sh exit before any git work; install keeps the
// marker, uninstall clears it.
function pauseFile(agent) { return path.join(installDir(agent), "disabled.json"); }

function readPause(agent) {
  const file = pauseFile(agent);
  if (!fs.existsSync(file)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

// ISO 8601 in local time with its UTC offset (e.g. 2026-11-25T21:49:20+08:00).
// toISOString() is always UTC, which reads hours off from the user's clock.
// Keep in sync with iso_now() in hooks/auto-commit.sh.
function isoLocal(date) {
  const d = date || new Date();
  const pad = n => String(n).padStart(2, "0");
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" +
    pad(d.getDate()) + "T" + pad(d.getHours()) + ":" +
    pad(d.getMinutes()) + ":" + pad(d.getSeconds()) +
    sign + pad(Math.floor(abs / 60)) + ":" + pad(abs % 60);
}

function writePause(agent, extra) {
  const file = pauseFile(agent);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const data = Object.assign({ at: isoLocal(), agent }, extra || {});
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
  return data;
}

function clearPause(agent) {
  const file = pauseFile(agent);
  const existed = fs.existsSync(file);
  fs.rmSync(file, { force: true });
  return existed;
}

function hookedConfigs(opts, state) {
  const files = new Set();
  files.add(configPath(Object.assign({}, opts, { scope: "user", config: "" })));
  if (opts.project) {
    files.add(configPath(Object.assign({}, opts, { scope: "workspace", config: "" })));
  }
  if (opts.config) files.add(path.resolve(opts.config));
  for (const key of Object.keys((state && state.installs) || {})) files.add(key);
  return [...files].filter(file => installStatusIn(file) === true);
}

function writeState(state, agent) {
  fs.mkdirSync(installDir(agent), { recursive: true });
  fs.writeFileSync(stateFile(agent), JSON.stringify(state, null, 2) + "\n", "utf8");
}

function recordInstall(configFile, previousEnabled, configExisted, agent) {
  const state = readState(agent);
  const key = path.resolve(configFile);
  if (!state.installs[key]) {
    state.installs[key] = {
      previousEnabled,
      configExisted,
      installedAt: new Date().toISOString()
    };
  } else {
    state.installs[key].installedAt = new Date().toISOString();
  }
  writeState(state, agent);
}

function takeInstallState(configFile, agent) {
  const state = readState(agent);
  const key = path.resolve(configFile);
  const entry = state.installs[key] || null;
  if (entry) delete state.installs[key];
  return { state, entry };
}

function installStatusIn(file) {
  if (!fs.existsSync(file)) return false;
  try {
    return countOurHooks(readConfig(file).data) > 0;
  } catch {
    return null;
  }
}

// Update detection — the skill lives in three places that go stale
// independently: this checkout (SKILL_ROOT), the staged skill directory
// (~/.agents/skills/auto-commit-hook/, written by install.sh) and the agent's
// asset copy (installDir(), written by install.cjs). status.cjs hash-compares
// them; walking the source means no file list has to be maintained.

// Editor/OS droppings that never count as drift.
const IGNORED_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

function listFiles(dir, prefix) {
  const out = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (IGNORED_FILES.has(entry.name)) continue;
    const rel = prefix ? prefix + "/" + entry.name : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

// Same default and env override as SKILL_DIR in install.sh.
function skillInstallDir() {
  return process.env.AUTOCOMMIT_INSTALL_DIR ||
    path.join(os.homedir(), ".agents", "skills", "auto-commit-hook");
}

// User configuration (<skill-dir>/config.json), written only by
// scripts/config.cjs. Not the host hook-registration config above.
// hooks/auto-commit-msg.cjs ships standalone and has its own copy of this
// reader; keep the parsing and validation rules in sync.

const USER_CONFIG_NAME = "config.json";
const USER_CONFIG_MAX_BYTES = 64 * 1024;
const USER_CONFIG_MS_MIN = 1000;
const USER_CONFIG_MS_MAX = 3600000;
// A key file is a one-line secret; anything larger is not a key.
const KEY_FILE_MAX_BYTES = 8 * 1024;
const USER_CONFIG_SETTABLE_KEYS = [
  "noAi", "noAiScreen", "aiTimeoutMs", "aiTotalMs", "sourceDir"
];
const USER_CONFIG_MS_KEYS = ["aiTimeoutMs", "aiTotalMs"];
const USER_CONFIG_KNOWN_KEYS = [
  "url", "key", "keyFile", "model", "noAi", "noAiScreen", "aiTimeoutMs",
  "aiTotalMs", "sourceDir", "savedAt"
];

function userConfigFile() {
  if (process.env.AUTOCOMMIT_CONFIG) return path.resolve(process.env.AUTOCOMMIT_CONFIG);
  return path.join(skillInstallDir(), USER_CONFIG_NAME);
}

// Never throws. Returns { file, exists, data, error }. A malformed or
// unreadable file is treated as absent: the hook fails open.
function readUserConfig() {
  const file = userConfigFile();
  const result = { file, exists: false, data: {}, error: "" };
  let raw;
  try {
    if (fs.statSync(file).size > USER_CONFIG_MAX_BYTES) {
      result.error = "config.json is larger than 64 KiB: " + file;
      return result;
    }
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code !== "ENOENT") result.error = "config.json not readable: " + file;
    return result;
  }
  result.exists = true;
  if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
  if (!raw.trim()) return result;
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    result.error = "config.json is not valid JSON: " + file;
    return result;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    result.error = "config.json is not a JSON object: " + file;
    return result;
  }
  result.data = data;
  return result;
}

function maskSecret(value) {
  const key = String(value || "");
  if (!key) return "";
  if (key.length <= 8) return "***";
  return key.slice(0, 3) + "…" + key.slice(-3);
}

function normalizeModels(value) {
  const list = Array.isArray(value) ? value : String(value == null ? "" : value).split(",");
  return list.map(item => String(item).trim()).filter(Boolean);
}

// fs does not expand `~`, and prompt-supplied paths often use it.
function expandHome(value) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw) return "";
  if (/^~(?=$|[\\/])/.test(raw)) {
    return path.join(os.homedir(), raw.slice(1).replace(/^[\\/]/, ""));
  }
  return raw;
}

// Expands ~ and Git-Bash paths but keeps a relative path relative, so
// config.json can store `llm.key` next to itself.
function normalizeKeyFile(value) {
  let file = expandHome(value);
  if (!file) return "";
  if (process.platform === "win32") {
    const drive = /^\/([a-z])\/(.*)$/i.exec(file);
    const cyg = /^\/cygdrive\/([a-z])\/(.*)$/i.exec(file);
    if (drive) file = drive[1].toUpperCase() + ":/" + drive[2];
    else if (cyg) file = cyg[1].toUpperCase() + ":/" + cyg[2];
    else if (file === "/tmp" || file.startsWith("/tmp/")) {
      file = path.join(os.tmpdir(), file.slice(5).replace(/^[\\/]/, ""));
    }
  }
  return file;
}

// Relative paths are resolved against baseDir (the config file's directory for
// config.json, the process cwd for env values); an omitted baseDir means cwd.
function resolveKeyFile(value, baseDir) {
  const file = normalizeKeyFile(value);
  if (!file) return "";
  if (!path.isAbsolute(file) && baseDir) return path.resolve(baseDir, file);
  return path.resolve(file);
}

// Never returns the key itself: callers only learn whether the file can supply
// one. Parsing matches hooks/auto-commit-msg.cjs (first non-empty line, 8 KiB).
function keyFileStatus(value, baseDir) {
  const file = resolveKeyFile(value, baseDir);
  if (!file) return { ok: false, reason: "path is empty", file: "" };
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    return {
      ok: false,
      reason: err && err.code === "ENOENT" ? "not found" : "not readable",
      file
    };
  }
  if (!stat.isFile()) return { ok: false, reason: "not a regular file", file };
  if (stat.size > KEY_FILE_MAX_BYTES) {
    return { ok: false, reason: "larger than 8 KiB", file };
  }
  try {
    const lines = fs.readFileSync(file, "utf8")
      .split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (!lines.length) return { ok: false, reason: "empty", file };
    return { ok: true, bytes: lines[0].length, file };
  } catch {
    return { ok: false, reason: "not readable", file };
  }
}

// Env tri-state for AUTOCOMMIT_NO_AI: true/false are decisive, anything else
// (including unset) falls through to config.json.
function normalizeEnvBoolean(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return null;
  const value = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return null;
}

function parseMs(value) {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= USER_CONFIG_MS_MIN && value <= USER_CONFIG_MS_MAX
      ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const ms = Number(value.trim());
    return ms >= USER_CONFIG_MS_MIN && ms <= USER_CONFIG_MS_MAX ? ms : null;
  }
  return null;
}

// Throws on invalid input, unlike the hook's fail-open reader.
function validateConfigValue(key, raw) {
  if (USER_CONFIG_MS_KEYS.includes(key)) {
    if (!/^\d+$/.test(String(raw).trim())) {
      throw new Error(key + " must be an integer number of milliseconds");
    }
    const ms = Number(String(raw).trim());
    if (ms < USER_CONFIG_MS_MIN || ms > USER_CONFIG_MS_MAX) {
      throw new Error(key + " must be between " + USER_CONFIG_MS_MIN + " and " + USER_CONFIG_MS_MAX);
    }
    return ms;
  }
  if (key === "noAi" || key === "noAiScreen") {
    const value = String(raw).trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(value)) return true;
    if (["false", "0", "no", "off"].includes(value)) return false;
    throw new Error(key + " must be true or false");
  }
  if (key === "sourceDir") {
    const value = String(raw).trim();
    if (!value) throw new Error(key + " must not be empty");
    return path.resolve(value);
  }
  if (key === "url" || key === "key" || key === "model" || key === "keyFile") {
    throw new Error("use --url/--key/--key-file/--model for " + key +
      "; secrets are never set through --set");
  }
  throw new Error("Unknown config key: " + key +
    " (settable: " + USER_CONFIG_SETTABLE_KEYS.join(", ") + ")");
}

function writeUserConfig(data) {
  const file = userConfigFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch {
    try { fs.rmSync(file, { force: true }); } catch {}
    fs.renameSync(tmp, file);
  }
  if (process.platform !== "win32") {
    try { fs.chmodSync(file, 0o600); } catch {}
  }
  return file;
}

// Read-only view used by `config --show`; never exposes an unmasked key to
// callers that print it.
function effectiveConfig() {
  const read = readUserConfig();
  const data = read.data || {};
  const warnings = [];
  if (read.error) warnings.push(read.error);

  const pickString = (envName, cfgKey) => {
    const envValue = process.env[envName];
    if (envValue !== undefined && String(envValue).trim()) {
      return { value: String(envValue).trim(), source: "env" };
    }
    if (typeof data[cfgKey] === "string" && data[cfgKey].trim()) {
      return { value: data[cfgKey].trim(), source: "config" };
    }
    return { value: "", source: "" };
  };

  const url = pickString("AUTOCOMMIT_LLM_URL", "url");
  const key = pickString("AUTOCOMMIT_LLM_KEY", "key");
  const keyFile = pickString("AUTOCOMMIT_LLM_KEY_FILE", "keyFile");
  const keyFileBase = keyFile.source === "env" ? process.cwd() : path.dirname(read.file);
  const keyFileState = keyFile.value ? keyFileStatus(keyFile.value, keyFileBase) : null;
  if (key.value && keyFile.value) {
    warnings.push("both key and keyFile are set; key wins");
  }
  if (keyFileState && !keyFileState.ok) {
    warnings.push("key file " + keyFileState.reason + ": " + keyFileState.file);
  }
  let model = { value: [], source: "" };
  if (process.env.AUTOCOMMIT_LLM_MODEL && process.env.AUTOCOMMIT_LLM_MODEL.trim()) {
    model = { value: normalizeModels(process.env.AUTOCOMMIT_LLM_MODEL), source: "env" };
  } else if (data.model !== undefined) {
    const models = normalizeModels(data.model);
    if (models.length) model = { value: models, source: "config" };
    else warnings.push("config.json model is empty or malformed");
  }
  const hasKey = !!(key.value || (keyFileState && keyFileState.ok));
  const manual = !!(url.value && hasKey && model.value.length);
  if (!manual) {
    if (!url.source) url.source = "unset";
    if (!key.source) key.source = "unset";
    if (!keyFile.source) keyFile.source = "unset";
    if (!model.source) model.source = "unset";
    warnings.push(url.value || key.value || keyFile.value || model.value.length
      ? "manual endpoint is incomplete (need url, key or key-file, and model); " +
        "AI commit messages stay disabled"
      : "no manual LLM endpoint configured; " +
        "AI commit messages will use the file-list fallback");
  }

  const pickBool = (envName, cfgKey) => {
    const envValue = normalizeEnvBoolean(envName);
    if (envValue !== null) return { value: envValue, source: "env" };
    if (typeof data[cfgKey] === "boolean") return { value: data[cfgKey], source: "config" };
    if (data[cfgKey] !== undefined) warnings.push("config.json " + cfgKey + " is not a boolean");
    return { value: false, source: "default" };
  };
  const noAi = pickBool("AUTOCOMMIT_NO_AI", "noAi");
  const noAiScreen = pickBool("AUTOCOMMIT_NO_AI_SCREEN", "noAiScreen");

  const pickMs = (envName, cfgKey) => {
    const envValue = process.env[envName];
    if (envValue !== undefined && envValue !== "") {
      const parsed = parseMs(envValue);
      if (parsed !== null) return { value: parsed, source: "env" };
      warnings.push(envName + " is not a valid millisecond budget; ignored");
    }
    if (data[cfgKey] !== undefined) {
      const parsed = parseMs(data[cfgKey]);
      if (parsed !== null) return { value: parsed, source: "config" };
      warnings.push("config.json " + cfgKey + " is not a valid millisecond budget; ignored");
    }
    return { value: null, source: "default" };
  };
  const aiTimeoutMs = pickMs("AUTOCOMMIT_AI_TIMEOUT_MS", "aiTimeoutMs");
  const aiTotalMs = pickMs("AUTOCOMMIT_AI_TOTAL_MS", "aiTotalMs");

  const sourceDir = pickString("AUTOCOMMIT_SOURCE_DIR", "sourceDir");
  if (!sourceDir.source) sourceDir.source = "source-json";

  return {
    file: read.file,
    exists: read.exists,
    error: read.error,
    data,
    manual,
    effective: {
      url, key, keyFile: { ...keyFile, status: keyFileState },
      model, noAi, noAiScreen, aiTimeoutMs, aiTotalMs,
      sourceDir
    },
    warnings
  };
}

function hashFile(file) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}

// Missing files are reported separately from differing content so a caller
// can tell an incomplete install from a stale one.
function compareDirs(srcDir, dstDir, files) {
  const result = { same: true, differing: [], missingInSrc: [], missingInDst: [] };
  let list;
  try {
    list = files || listFiles(srcDir);
  } catch (err) {
    result.same = false;
    result.missingInSrc.push("<source unreadable: " + (err && err.message ? err.message : err) + ">");
    return result;
  }
  for (const rel of list) {
    const srcHash = hashFile(path.join(srcDir, rel));
    const dstHash = hashFile(path.join(dstDir, rel));
    if (srcHash === null) { result.missingInSrc.push(rel); result.same = false; }
    else if (dstHash === null) { result.missingInDst.push(rel); result.same = false; }
    else if (srcHash !== dstHash) { result.differing.push(rel); result.same = false; }
  }
  return result;
}

function resolveSourceDir(flag) {
  if (flag) return path.resolve(flag);
  if (process.env.AUTOCOMMIT_SOURCE_DIR) {
    return path.resolve(process.env.AUTOCOMMIT_SOURCE_DIR);
  }
  const configured = readUserConfig().data.sourceDir;
  if (typeof configured === "string" && configured.trim()) {
    return path.resolve(configured);
  }
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(skillInstallDir(), ".source.json"), "utf8"));
    if (meta && meta.mode === "local" && typeof meta.source === "string" &&
        isFile(path.join(meta.source, "auto-commit-hook", "SKILL.md"))) {
      return path.resolve(meta.source);
    }
  } catch {}
  return "";
}

function gitCheck(project) {
  try {
    const out = execFileSync("git", ["-C", project, "rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true
    });
    return { ok: out.trim() === "true", detail: "" };
  } catch (err) {
    const detail = err && err.stderr
      ? String(err.stderr).trim()
      : (err && err.message ? err.message : "git rev-parse failed");
    return { ok: false, detail };
  }
}

// Only the ownership failure has the safe.directory remedy; a non-repository
// is an expected skip for a user-scope hook.
function gitProblem(detail) {
  const first = String(detail || "git rev-parse failed").trim().split(/\r?\n/)[0];
  if (/dubious ownership/i.test(first)) return { kind: "ownership", detail: first };
  if (/not a git repository/i.test(first)) return { kind: "not-a-repo", detail: first };
  return { kind: "other", detail: first };
}

function hookSummary(hook) {
  if (!hook) return null;
  return {
    type: hook.type,
    command: hook.command,
    args: hook.args,
    timeoutMs: hook.timeoutMs,
    timeout: hook.timeout,
    statusMessage: hook.statusMessage
  };
}

// Only exports consumed by scripts/*.cjs or tests/*.test.cjs are listed.
module.exports = {
  SKILL_ROOT, ASSET_DIR, ASSET_FILES, FALLBACK_AGENT,
  skillInstallDir, userConfigFile, readUserConfig, maskSecret, normalizeModels,
  validateConfigValue, writeUserConfig, effectiveConfig, USER_CONFIG_KNOWN_KEYS,
  resolveKeyFile, normalizeKeyFile, keyFileStatus, KEY_FILE_MAX_BYTES,
  compareDirs, resolveSourceDir,
  parseArgs, detectAgent, projectDir,
  installDir, installScript, installHelper, stateFile,
  configPath, otherConfigPath, readConfig, writeConfig, isFile,
  previousEnabledValue, mergedSettingsFiles, claudeDisableFlags,
  countOurHooks, countAllHooks, findOurHook, namedHookEnabled, stripConfigHooks,
  ensureStopHook, hookCommandForAgent, findBash, toPosixPath, installAssets,
  readState, writeState, readLastRun, isoLocal,
  pauseFile, readPause, writePause, clearPause, hookedConfigs,
  recordInstall, takeInstallState, installStatusIn,
  gitCheck, gitProblem, hookSummary
};
