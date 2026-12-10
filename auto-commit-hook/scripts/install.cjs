"use strict";

const path = require("path");
const lib = require("./lib.cjs");

function main() {
  const opts = lib.parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log([
      "Usage: node install.cjs [options]",
      "",
      "Options:",
      "  --agent zcode|workbuddy|claude|agy|qoder|kimi|minimax",
      "                           Target agent's config format; auto-detected from",
      "                           the session environment when omitted",
      "  --scope workspace|user   Config scope (default: user)",
      "  --project <dir>          Workspace root (default: CODEBUDDY_PROJECT_DIR /",
      "                           CLAUDE_PROJECT_DIR / ZCODE_PROJECT_DIR / cwd)",
      "  --config <file>          Explicit hooks config path",
      "  --timeout <ms>           Hook timeout, default 30000",
      "  --force                  Install even if another config already has the hook",
      "  --dry-run                Print the planned change without writing",
      "  --json                   Machine-readable result"
    ].join("\n"));
    return;
  }

  const project = lib.projectDir(opts);
  const cfgPath = lib.configPath(opts);
  const format = lib.configFormat(opts);
  const bash = lib.findBash(opts.agent);
  if (!bash) {
    throw new Error("bash not found. Install Git for Windows (it includes bash) or set AUTOCOMMIT_BASH.");
  }

  const other = lib.otherConfigPath(opts);
  // Claude Code and Qoder merge user settings and both project files, so check
  // all of them: an older install in settings.json must not coexist with the
  // new workspace target settings.local.json.
  const checkedConfigs = (opts.agent === "claude" || opts.agent === "qoder") && !opts.config
    ? lib.mergedSettingsFiles(opts.agent, project)
    : [other].filter(Boolean);
  const conflicts = checkedConfigs
    .filter(file => path.resolve(file).toLowerCase() !== path.resolve(cfgPath).toLowerCase())
    .filter(file => lib.installStatusIn(file, format) === true);
  if (conflicts.length && !opts.force) {
    throw new Error("Auto-commit hook is already installed at " + conflicts.join(", ") +
      ". Uninstall it first, or pass --force to install both (two commits per turn).");
  }

  const { exists, data } = lib.readConfig(cfgPath, format);
  const previousEnabled = lib.previousEnabledValue(data, opts.agent);
  const existingHooks = lib.countAllHooks(data);
  const disabledBy = opts.agent === "claude" ? lib.claudeDisableFlags(project) : [];
  const lastRun = lib.readLastRun(opts.agent);
  const paused = lib.readPause(opts.agent);
  const script = lib.installScript(opts.agent);
  // ZCode takes the script as a POSIX argv entry (safe on Windows); the other
  // agents embed the native path in a quoted forward-slash command string.
  const usesCommandString = opts.agent !== "zcode";
  const scriptArg = usesCommandString ? script : lib.toPosixPath(script);
  lib.ensureStopHook(data, bash, scriptArg, opts.timeoutMs, opts.agent, opts.scope);
  const git = lib.gitCheck(project);
  // Kimi Code and MiniMax Code reject a timeout their schema does not allow,
  // so the registered value can be lower than the requested one.
  const registeredTimeoutMs = opts.agent === "minimax"
    ? Math.min(10, Math.max(1, Math.round(opts.timeoutMs / 1000))) * 1000
    : opts.agent === "kimi"
      ? Math.min(600, Math.max(1, Math.round(opts.timeoutMs / 1000))) * 1000
      : opts.timeoutMs;

  let backup = "";
  if (!opts.dryRun) {
    lib.installAssets(opts.agent);
    backup = lib.writeConfig(cfgPath, data, opts.agent);
    lib.recordInstall(cfgPath, previousEnabled, exists, opts.agent);
  }

  const result = {
    agent: opts.agent,
    agentSource: opts.agentSource,
    scope: opts.scope,
    project,
    configPath: cfgPath,
    configExisted: exists,
    installDir: lib.installDir(opts.agent),
    script,
    helper: lib.installHelper(opts.agent),
    bash,
    hookArgs: usesCommandString ? undefined : [scriptArg],
    hookCommand: usesCommandString
      ? lib.hookCommandForAgent(opts.agent, bash, script)
      : undefined,
    timeoutMs: opts.timeoutMs,
    registeredTimeoutMs,
    backup,
    dryRun: opts.dryRun,
    previousEnabled,
    existingOtherHooks: existingHooks,
    disabledBy,
    disabled: !!paused,
    disabledSince: paused && typeof paused.at === "string" ? paused.at : "",
    lastRun,
    git
  };

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log((opts.dryRun ? "Would install" : "Installed") +
    " auto-commit Stop hook (" + opts.agent +
    (opts.agentSource === "detected" ? ", detected from environment" : "") +
    ", " + opts.scope + " scope)");
  console.log("  config : " + cfgPath);
  console.log("  scripts: " + script);
  console.log("  bash   : " + bash);
  if (backup) console.log("  backup : " + backup);
  if (!exists) console.log("  note   : created a new config file");
  if (paused) console.log("  paused : yes (" + lib.pauseFile(opts.agent) + ")");
  // Only the zcode family sets hooks.enabled; the command-string agents never
  // touch the flag, so the warning below does not apply to them.
  if (!usesCommandString && previousEnabled !== true && existingHooks > 0) {
    console.log("");
    console.log("Warning: setting hooks.enabled=true also enables " + existingHooks +
      " existing configuration hook(s) in this file.");
  }
  if (!git.ok) {
    const problem = lib.gitProblem(git.detail);
    console.log("");
    if (problem.kind === "ownership") {
      console.log("Warning: git cannot access " + project + " under the current user.");
      console.log("The hook will exit silently until this is fixed:");
      console.log("  git config --global --add safe.directory " + project.replace(/\\/g, "/"));
    } else if (problem.kind === "not-a-repo") {
      console.log("Note: " + project + " is not a git repository, so the hook will skip turns here.");
      console.log("Run git init there (or use the repository as the workspace) to enable auto-commits.");
    } else {
      console.log("Warning: git cannot use " + project + " (" + problem.detail + ").");
      console.log("The hook will exit silently here until git works in this directory.");
    }
  }
  if (disabledBy.length) {
    console.log("");
    console.log("Warning: Claude Code will not run this hook while these settings disable hooks:");
    for (const item of disabledBy) console.log("  " + item.flag + " in " + item.file);
  }
  if (lastRun && lastRun.status === "error") {
    console.log("");
    console.log("Warning: the last recorded hook run failed (" +
      (lastRun.stage || "?") + "): " + (lastRun.detail || ""));
    console.log("Run node scripts/status.cjs for the full state and log path.");
  }
  if (paused) {
    console.log("");
    console.log("Note: auto-commit is paused; the refreshed assets stay paused.");
    console.log("Run scripts/run.sh enable to resume, or scripts/run.sh uninstall to remove it.");
  }
  if (opts.agent === "claude" && opts.scope === "workspace") {
    console.log("");
    console.log("Note: project-level Claude Code hooks require workspace trust (approve the");
    console.log("project or confirm under /hooks). The hook went to settings.local.json;");
    console.log("use --config .claude/settings.json only if you intend to commit it.");
  }
  if (registeredTimeoutMs < opts.timeoutMs) {
    console.log("");
    console.log("Note: " + opts.agent + " rejects a handler timeout above " +
      (registeredTimeoutMs / 1000) + " s, so the hook is registered with " +
      (registeredTimeoutMs / 1000) + " s instead of " + (opts.timeoutMs / 1000) + " s.");
  }
  if (opts.agent === "minimax" && opts.scope === "workspace") {
    console.log("");
    console.log("Note: MiniMax Code keeps project hooks off until you turn them on in");
    console.log("Settings -> Hooks -> Project (设置 → 钩子 → 项目). The hook will not run before that.");
  }
  if (opts.agent === "kimi") {
    console.log("");
    console.log("Note: Kimi Code watches config.toml, so the hook is picked up without a restart;");
    console.log("it applies from the next turn.");
  }
  console.log("");
  console.log("Note: each turn this hook stages all workspace changes (git add -A) and commits with --no-verify.");
  console.log("Start a new session (or reopen the workspace) for the hook to take effect.");
  console.log("Pause/resume/remove, type in the agent's dialog box: 禁用 hook / 恢复 hook / 卸载 hook");
}

try {
  main();
} catch (err) {
  console.error("Error: " + err.message);
  process.exitCode = 1;
}
