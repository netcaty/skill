# Failure visibility and troubleshooting

## Failure visibility

The hook always exits 0 and never blocks a turn, so failures are reported out
of band instead of aborting:

- Every real failure (missing git, `git add`/`git commit` errors, a sensitive
  file that could not be unstaged) overwrites `last-run.json` and appends to
  `auto-commit.log` in the agent's asset directory. The log is created lazily
  on the first failure; a successful commit only overwrites `last-run.json`
  with `status: "ok"`, so a healthy install usually has no log file. Timestamps
  (`at` here, `since` in the pause marker, and each log line) are ISO 8601 in
  the machine's local time with its numeric UTC offset, e.g.
  `2026-11-25T21:49:20+08:00`; no conversion is needed when comparing them with
  the clock or with host/provider logs.
- `status` prints that state: `last run: FAILED <time> (<stage>) <detail>`
  plus the log path; `--json` exposes the same object as `lastRun`. A run whose
  changed files were all excluded by the sensitive gate is recorded as
  `status: "ok"` with `skipped: "sensitive"` and prints as
  `last run: skipped <time> (sensitive)` — the commit was intentionally
  skipped, not failed, and `last-run.json` no longer describes an older turn.
- Claude Code and Qoder additionally receive a non-blocking stdout payload
  `{"systemMessage":"⚠ auto-commit failed (...)","suppressOutput":true}`, which
  the UI shows immediately. Other hosts get no stdout by default (their hook
  output schema is not verified); set `AUTOCOMMIT_NOTIFY_STDOUT=1` to force the
  same JSON channel for testing.
- Expected skips — not a repository, clean tree, merge/rebase in progress,
  detached HEAD — are not failures and are never reported. A missing manual
  endpoint also falls back to a file-list placeholder by design and is not a
  failure, but the attempt is recorded in `last-run.json` under `ai`: `ok`
  (source, model, duration), `disabled` (`AUTOCOMMIT_NO_AI=1`), `skipped`
  (empty agent reply), `unavailable` (the manual endpoint is missing or
  incomplete), or `error` (each model's HTTP/network/timeout failure). `status`
  prints it as an `ai:` line. Only the message is the placeholder; the commit
  itself succeeds.
- If a sensitive file cannot be unstaged, the hook aborts the commit, unstages
  everything, and reports stage `sensitive gate` instead of risking a leak.

## Run the hook by hand

No model call is made with `AUTOCOMMIT_NO_AI=1`:

```bash
printf '%s' '{"last_assistant_message":"test"}' \
  | ZCODE_PROJECT_DIR=/path/to/repo AUTOCOMMIT_NO_AI=1 \
    node "$HOME/.zcode/hooks/auto-commit/auto-commit.cjs" --agent zcode
git -C /path/to/repo log -1
```

Claude Code variant — the real Stop payload carries both
`last_assistant_message` and `transcript_path`; the helper prefers the field
and falls back to the transcript's last assistant text entry:

```bash
printf '%s' '{"transcript_path":"/path/to/transcript.jsonl","hook_event_name":"Stop","stop_hook_active":false,"last_assistant_message":"test"}' \
  | CLAUDE_PROJECT_DIR=/path/to/repo AUTOCOMMIT_NO_AI=1 \
    node "$HOME/.claude/hooks/auto-commit/auto-commit.cjs" --agent claude
git -C /path/to/repo log -1
```

Antigravity (`agy`) variant — the `Stop` payload uses camelCase `cwd` /
`workspacePaths` and `transcriptPath` (and emits `{"decision":"allow"}` on
stdout):

```bash
printf '%s' '{"cwd":"/path/to/repo","workspacePaths":["/path/to/repo"],"transcriptPath":"/path/to/transcript_full.jsonl","hookEventName":"Stop","continuationActive":false}' \
  | ANTIGRAVITY_CONVERSATION_ID=manual AUTOCOMMIT_NO_AI=1 \
    node "$HOME/.gemini/hooks/auto-commit/auto-commit.cjs" --agent agy
git -C /path/to/repo log -1
```

## Troubleshooting

- **Nothing commits**: check the `paused :` line first — the hook may be
  paused, not broken. `run.sh enable` removes the marker and the next Stop runs
  again. Otherwise run `status --doctor`; it reports the configured bash,
  Claude `disableAllHooks` / `allowManagedHooksOnly`, and whether git can use
  the project. A `last run: FAILED ...` line names the failing stage and the log
  path. A `last run: skipped <time> (sensitive)` line means the sensitive gate
  excluded every changed file, so nothing was meant to be committed. On ZCode
  also confirm `hooks.enabled: true`; on Claude Code check workspace trust. If
  git reports `dubious ownership`, run:
  `git config --global --add safe.directory <repo>`
- **Generic or subject-only message**: no model produced a usable draft, so the
  message is the deterministic file list (`chore: update a.txt, b.txt and N
  more files`), or the helper did not run. The commonest cause is no complete
  manual endpoint: `config --show` must show a real `url`, a key
  (`(from file) ...` with `keyFile : readable`, or a masked literal) and `model`
  (not `(none)` / `(not configured)`); set them with
  `config --url <url> --key-file <path> --model <models>` or `AUTOCOMMIT_LLM_*`.
  The hook never uses a host session provider. A `keyFile` warning means the
  file is missing, empty, unreadable or larger than 8 KiB; fix the file, not
  `config.json`.
  `status` prints an `ai:` line: `disabled` for the message means
  `AUTOCOMMIT_NO_AI=1` / `noAi` (both model calls off); a `disabled` screen
  alone can also come from `AUTOCOMMIT_NO_AI_SCREEN` / `noAiScreen`.
  `skipped` means the Stop payload had no final message, `unavailable` means
  the manual endpoint is missing or incomplete, and `error` lists each model's
  HTTP/network/timeout failure. `last-run.json` has the same object under `ai`.
- **Double commits**: installed in both scopes; uninstall one. On Claude Code
  also check both project files (`settings.json` and `settings.local.json`) —
  every merged copy runs; remove an old one with
  `--config .claude/settings.json`.
- **Config parse error**: the installer refuses to edit invalid JSON. Fix the file or
  pass `--config <file>`. For the runtime file, `config --show` reports an
  unreadable `config.json`; fix or rewrite it with `config --clear` followed by
  `config --url/--key-file/--model`.
- **WorkBuddy / other agents**: pass `--agent workbuddy` (config format verified
  against a real `.workbuddy/settings.json`). For other agents, the hook scripts
  are agent-agnostic — pass `--config <path>` if the target uses ZCode's
  `hooks.events` schema.
- **Claude Code**: pass `--agent claude` (workspace scope writes
  `.claude/settings.local.json`; user scope writes `~/.claude/settings.json`).
  AI messages use the same manual endpoint as every other host
  (`url` + key (literal or key file) + `model` in `config.json`, with
  `AUTOCOMMIT_LLM_*` env overrides); the session's `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` /
  `ANTHROPIC_API_KEY` and model aliases are not read, and the local `claude`
  CLI is not invoked. The `ai:` line shows `transport: http` plus the URL. If an
  `ai:` attempt reports a timeout, raise `AUTOCOMMIT_AI_TOTAL_MS` (keep it below
  the hook timeout; the installer's default is 30 s). If nothing commits, check
  that the project is trusted, no merged settings file sets `disableAllHooks` /
  `allowManagedHooksOnly` (`status --doctor` reports them), and the registered
  node path still exists (`status --doctor` checks it).
- **Antigravity (`agy`)**: pass `--agent agy` (workspace scope writes
  `.agents/hooks.json`; user scope writes `~/.gemini/config/hooks.json`).
  Antigravity runs hooks with the process working directory set to the folder
  containing `hooks.json` and passes the agent workspace (`cwd` /
  `workspacePaths`), `continuationActive`, and `transcriptPath` in stdin JSON;
  the `Stop` hook extracts the final `PLANNER_RESPONSE` text from
  `transcriptPath` and returns `{"decision":"allow"}` on stdout. AI commit
  messages require the manual endpoint in `config.json`
  (`--url`/`--key-file`/`--model`) or `AUTOCOMMIT_LLM_*`; without one, commits
  succeed with the `chore: update ...` file-list fallback.
- **Qoder**: pass `--agent qoder` (workspace scope writes
  `.qoder/settings.local.json`; user scope writes `~/.qoder/settings.json`).
  Qoder uses the Claude-compatible hook schema and merges all three settings
  files, so the installer checks every merged copy for an existing install.
  The hook environment carries `QODER_PROJECT_DIR` and points `SHELL` at the
  bundled Git Bash. AI commit messages require the manual endpoint in
  `config.json` (`--url`/`--key-file`/`--model`) or `AUTOCOMMIT_LLM_*`. Without one,
  commits succeed with the `chore: update ...` file-list fallback.
- **Kimi Code**: pass `--agent kimi`. Kimi registers hooks through a `hooks`
  array in `~/.kimi-code/config.toml` (`$KIMI_CODE_HOME`), so **user scope only** —
  its project-level `.kimi-code/local.toml` understands
  `workspace.additional_dir` and nothing else, and `--scope workspace` is
  refused. The installer edits that file textually: every `[[hooks]]` block is
  cut out and the survivors plus ours are re-appended, so providers, models and
  keys are never re-serialized. Kimi's entry schema is strict — `event`,
  `matcher`, `command`, `timeout` (whole seconds, 1–600) and nothing else, since
  one unknown key makes Kimi drop the whole array — and the installer refuses a
  file it cannot edit safely (an inline `hooks = [...]` array, or a non-scalar
  value inside a block) rather than guess. The command runs through Kimi's host
  process with `shell: true`, which is `cmd.exe` on Windows, so it is written
  with quoted forward-slash native paths and an `AUTOCOMMIT_AGENT=kimi` prefix
  (the standard injected identity — see Mixed agents below). The `Stop` payload
  carries `response_text` (the final reply), `cwd`, `transcript_path` and
  `stop_hook_active`; the hook takes the workspace from `cwd` because Kimi
  exports no project variable to hooks. The baked id also makes the
  registration authoritative: a Kimi hook started from a terminal that
  still carries ZCode or Claude variables is still reported as `kimi` and keeps reading
  the payload `cwd`, instead of being mistaken for that other host. Kimi watches
  `config.toml`, so a new entry is picked up without a restart and applies from
  the next turn.
- **MiniMax Code**: pass `--agent minimax` (user scope writes
  `~/.minimax/hooks.json`, or `$MINIMAX_DATA_DIR`; workspace scope writes
  `<project>/.minimax/hooks.json`). The schema is Claude-compatible but
  narrower: a handler needs `type: "command"` and an integer `timeout` of 1–10
  seconds — anything outside that range makes MiniMax reject the handler, so the
  installer clamps the default 30 s down to 10 s and reports it. The user file
  runs nothing unless it carries a top-level `"enabled": true` (install adds it
  and uninstall puts the previous value back); the **project file ignores both
  switch fields** and stays off until the user turns it on in Settings → Hooks →
  Project (设置 → 钩子 → 项目). All handlers of one event share a 15 s budget and
  the process group is killed on timeout, so keep the AI budget
  (`AUTOCOMMIT_AI_TOTAL_MS` / `AUTOCOMMIT_AI_TIMEOUT_MS`, default 13 s/8 s per
  task) under the handler's own 10 s `timeout` on this host — set it via
  `run.sh config --set` or the env, or the commit gets killed with the AI call.
  The hook environment carries `MINIMAX_PROJECT_DIR` and `CLAUDE_PROJECT_DIR`
  (both the workspace) but never `CLAUDECODE`, and the `Stop` payload carries
  `last_assistant_message` and `stop_hook_active`.
- **Mixed agents**: every `run.sh` command takes an explicit `--agent <id>`,
  and `install` bakes `AUTOCOMMIT_AGENT=<id>` into the registered command, so
  both the scripts and the running hook know their host only through explicit
  identity — no environment auto-detection, no silent fallback. A hook run
  without the id (e.g. launched by hand from a bare shell) exits 0 without
  doing anything.
