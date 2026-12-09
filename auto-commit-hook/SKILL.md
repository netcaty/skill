---
name: auto-commit-hook
description: >-
  Manage the automatic git checkpoint Stop hook (auto-commit) for agent
  workspaces: install, uninstall, update, inspect status/doctor, pause/resume,
  and configure runtime or model settings in config.json.
---

# Auto-commit hook

Commits workspace changes once per agent turn via a `Stop` hook (Conventional
Commits subject + AI body, or a deterministic `chore: update ...` file list
when no model is available). Excludes obvious sensitive files and always exits
0 so it never blocks a turn.

`<skill-dir>` is the directory containing this `SKILL.md` (default
`~/.agents/skills/auto-commit-hook` or `$AUTOCOMMIT_INSTALL_DIR`). Requires
`git` and `bash` (Git Bash on Windows); `run.sh` discovers Node or the agent's
real Electron executable automatically. WorkBuddy 5.12+ keeps its Electron main
process at `versions\<ver>\WorkBuddy-app.exe` — the install-root
`WorkBuddy.exe` is only a launcher and is never used as a runtime.

## Rules

- **Check live state first**: run `bash <skill-dir>/scripts/run.sh status --all`
  before answering. Run `status --doctor` before explaining missing commits, and
  `status --update` before reporting drift.
- **Do not read or analyze `hooks/` or `scripts/`** during normal usage; rely on
  this guide, `references/`, and command output.
- **Run commands yourself** (except secret-bearing configs — see
  [Hook config](#hook-config)); never ask the user to run non-secret commands.
- Ground every answer in the printed output. On non-zero exit, quote the
  `Error:` line and its named fix first.
- Fix a paused hook with `enable` and a stale copy with an update — never a
  reinstall.

## Commands

Run `bash <skill-dir>/scripts/run.sh <command> [options]`:

- **Install / refresh hook**: `install`
  - `--scope user|workspace` (default `user`, all repos; `workspace` uses
    session project/cwd or `--project <dir>`). Installing both scopes commits
    twice per turn and is refused unless `--force`.
  - `--agent <agent>` overrides host detection; `--config <file>`,
    `--timeout <ms>` (default 30000), `--dry-run`.
- **Inspect & diagnose**:
  - `status` (current scope) | `status --all` | `status --all --json`
  - `status --doctor` (runtime blockers)
  - `status --update [--source <checkout>]` (drift vs source)
- **Pause / resume** (keeps host config; takes effect on next Stop):
  `disable` | `enable`
- **Uninstall** (removes only auto-commit entries; `--purge` also deletes
  copied scripts while keeping `backups/`):
  `uninstall [--agent <agent> --scope workspace --purge]`
- **Update the installed skill**:
  1. Refresh `<skill-dir>`: run `bash install.sh` from the checkout, or
     `curl -fsSL https://raw.githubusercontent.com/netcaty/skill/main/install.sh | bash`.
  2. Refresh hook assets: `bash <skill-dir>/scripts/run.sh install`.
  3. Confirm `up to date` on both lines with `status --update`.
  Hook assets apply on the next Stop; `SKILL.md`, `references/`, and
  `scripts/` changes apply in a new session.

## Hook config

AI commit messages need a manual LLM endpoint: `url`, a key, and `model`, all
configured in `config.json` (or via `AUTOCOMMIT_LLM_*`). The hook reads no host
session provider and does not reuse the local `claude` CLI login; without a
complete endpoint it writes the deterministic `chore: update ...` file list.
`<skill-dir>/config.json` stores these settings — see
[environment](references/environment.md) for keys and priority.

**Never ask or allow the user to hand-edit `config.json`**; `run.sh config` is
its sole writer. The key file is the exception: the user writes it directly and
the agent never reads or prints its contents.

### Prompt-driven setup without exposing the key

The user can configure the endpoint from chat; the key is written to a local
file once, outside chat, and never enters the conversation or `config.json`.

1. Ask for the endpoint URL and model id only. **Never ask for the key.**
2. Create the key file (default `<skill-dir>/llm.key`) empty and private:

   ```bash
   key="<skill-dir>/llm.key"
   [ -e "$key" ] || { umask 077; : > "$key"; }
   chmod 600 "$key" 2>/dev/null || true
   ```

   Never truncate an existing key file: it may already hold the key.

3. Tell the user to write the key into that file with their own editor or
   terminal — not in chat — and to say when it is saved. Do not run `cat`,
   `head`, `tail`, `grep`, or any other command that prints the file.
4. Save the endpoint by reference and verify:

   ```bash
   bash <skill-dir>/scripts/run.sh config --url <url> --model <model> --key-file "<skill-dir>/llm.key"
   bash <skill-dir>/scripts/run.sh config --show
   ```

   `--show` must print `key : (from file) <path>` and
   `keyFile : readable, ...`; it never prints the key. A relative
   `--key-file` is resolved against `config.json`'s directory (usually
   `<skill-dir>`), so `llm.key` and `<skill-dir>/llm.key` both work.
5. The hook rereads the file on every Stop; no reinstall or restart is needed.

If the user pastes a key in chat, do not repeat or store it. Tell them to rotate
it and put the new key in the file. Never run `config --key <secret>`; `--key`
exists only for a human working locally.

For CI or a pre-set environment, `AUTOCOMMIT_LLM_KEY_FILE` (path) or
`AUTOCOMMIT_LLM_KEY` can come from the host environment; then only `--url` and
`--model` need to be saved.

```bash
bash <skill-dir>/scripts/run.sh config --show
bash <skill-dir>/scripts/run.sh config --url <url> --model <models> --key-file <path>
bash <skill-dir>/scripts/run.sh config --set <key>=<value>
bash <skill-dir>/scripts/run.sh config --unset <key>
bash <skill-dir>/scripts/run.sh config --clear
```

- Run `--show`, `--url`, `--model`, `--key-file`, `--set` (`noAi`,
  `noAiScreen`, `aiTimeoutMs`, `aiTotalMs`, `sourceDir`), `--unset`, and
  `--clear` yourself; these carry no secret. Never run `--key`.
- **Secret hygiene**: never ask for, accept, print, reconstruct, or pass an API
  key in chat or in commands you run. The key file path is not secret; its
  contents are. A complete manual endpoint is the only LLM source; env vars win
  per key.

## Reporting & safety

- Report in the user's language using the exact scope, config path, state
  (installed/paused/active), and when changes take effect (new session for
  `install`; next Stop for `enable`/`disable`/asset updates). Offer the next
  action in the user's language when a scope is uninstalled or paused.
- **Safety (summarize when installing or enabling)**: **every turn runs
  `git add -A` and commits all non-ignored changes (including pre-existing user
  changes) with `--no-verify` and GPG signing disabled; the sensitive-file gate
  is not a security boundary, and `.gitignore` should be reviewed first.**
  Merge/rebase/conflict/detached-HEAD states are skipped.
- If `status` reports `last run: FAILED ... (<stage>)`, quote the line with its
  log path and consult [troubleshooting](references/troubleshooting.md) instead
  of reinstalling. If `workspace` resolved to `<skill-dir>`, rerun from the
  target repo or pass `--project <dir>`.

## References

- [environment](references/environment.md) — config keys, env overrides,
  priority
- [troubleshooting](references/troubleshooting.md) — failure reporting,
  manual endpoint setup, manual hook runs
- [safety](references/safety.md) — full safety gate and host-specific caveats
