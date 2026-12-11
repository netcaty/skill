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
`~/.agents/skills/auto-commit-hook` or `$AUTOCOMMIT_INSTALL_DIR`). The hook
itself (`hooks/auto-commit.cjs`) is a plain Node script: it needs `git` and a
`node` on PATH (the installer registers the exact node binary it runs under);
`run.sh` still needs bash to launch the management commands.

Supported hosts (the `--agent` value each one passes): ZCode (`zcode`),
WorkBuddy (`workbuddy`), Claude Code (`claude`), Antigravity (`agy`), Qoder
(`qoder`), Kimi Code (`kimi`) and MiniMax Code (`minimax`). Every command
requires `--agent`: commands never guess the host from the environment, and
install bakes that id into the registered hook command, so both the scripts
and the running hook know their host only through explicit identity.

## Rules

- **Always pass `--agent` with your own host id** on every `run.sh` command
  (`install --agent zcode`, `status --agent minimax`, ...). You know who you
  are; the scripts deliberately do not auto-detect — tool shells export no
  reliable markers and a silent guess reports the wrong host.
- **Check live state first**: run `bash <skill-dir>/scripts/run.sh status
  --agent <your-id>` before answering — it reports only your own host's
  config. Add `--scope workspace` when the hook was installed at workspace
  scope. Run `status --doctor` before explaining missing commits, and
  `status --update` before reporting drift.
- **Do not read or analyze `hooks/` or `scripts/`** during normal usage; rely on
  this guide, `references/`, and command output.
- **Run commands yourself**; never ask the user to run non-secret commands.
  Secret-bearing configs are the exception — see [Hook config](#hook-config).
- Ground every answer in the printed output. On non-zero exit, quote the
  `Error:` line and its named fix first.
- Fix a paused hook with `enable` and a stale copy with an update — never a
  reinstall.
- **Offer `git init` when install lands on a non-repo**: if a successful
  `install` prints `Note: ... is not a git repository`, ask the user — in
  their language, in the same reply as the install report — whether to run
  `git init` in that directory so the hook can start checkpointing. `git
  init` is their call, never something you run unprompted; a declined offer
  is fine (the hook just keeps skipping turns there), and after an accepted
  one confirm with `status --agent <your-id> --doctor` that `git: ok`.

## Commands

Run `bash <skill-dir>/scripts/run.sh <command> [options]`:

- **Install / refresh hook**: `install`
  - `--scope user|workspace` (default `user`, all repos; `workspace` uses
    session project/cwd or `--project <dir>`). Installing both scopes commits
    twice per turn and is refused unless `--force`. Kimi Code has no project
    hook file, so `--agent kimi --scope workspace` is refused.
  - `--agent <agent>` is required and names the calling host; `--config <file>`,
    `--timeout <ms>` (default 30000), `--dry-run`. MiniMax Code rejects a
    handler timeout above 10 s, so its install clamps to 10 s and says so.
  - A successful install is only half the request: then make the endpoint
    offer in [Offer configuration after install](#offer-configuration-after-install).
- **Inspect & diagnose** (all take `--agent <your-id>`):
  - `status` (your host, current scope) | `status --all` (every supported
    host's config; cross-host diagnostics only) | `--json` for machines
  - `status --doctor` (runtime blockers)
  - `status --update [--source <checkout>]` (drift vs source)
- **Pause / resume** (keeps host config; takes effect on next Stop):
  `disable --agent <your-id>` | `enable --agent <your-id>`
- **Uninstall** (removes only auto-commit entries; `--purge` also deletes
  copied scripts while keeping `backups/`):
  `uninstall --agent <your-id> [--scope workspace --purge]`
- **Update the installed skill**:
  1. Refresh `<skill-dir>`: run `bash install.sh` from the checkout, or
     `curl -fsSL https://raw.githubusercontent.com/netcaty/skill/main/install.sh | bash`.
  2. Refresh hook assets: `bash <skill-dir>/scripts/run.sh install --agent <your-id>`.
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

### Offer configuration after install

After a successful `install` (not `--dry-run`), run `config --show`. A complete
endpoint shows a real `url`, a `key` (`(from file) ...` with
`keyFile : readable`, or a masked literal) and a `model` (not `(none)` /
`(not configured)`), with no endpoint `warning :` line. If it is complete, say
AI commit messages are already configured and stop.

Otherwise close the turn with one question, in the user's language, after the install report and safety summary — e.g. "Hook 已装好，但提交信息暂时是
`chore: update ...` 文件列表。要现在配置模型端点吗？需要 URL 和 model id；
API key 由你自己写进本地文件，不用发给我。" On yes, follow
[setup workflow](#setup-workflow);
on no, say commits use the file list until an endpoint is configured and name
the phrase that starts setup later (配置 hook / "configure the hook").

One question, not a gate: the hook works either way. Do not re-ask in the same
session or after a refusal, and skip the offer when the `install` is only an
update's asset-refresh step. If the user already gave a URL and model in the
same request, skip the question and start setup.

### setup workflow

1. Ask for the endpoint URL and model id only. **Never ask for the key.**
2. Create the key file (default `<skill-dir>/llm.key`) empty and private:

   ```bash
   key="<skill-dir>/llm.key"
   [ -e "$key" ] || { umask 077; : > "$key"; }
   chmod 600 "$key" 2>/dev/null || true
   ```

   Never truncate an existing key file: it may already hold the key.

3. Tell the user to write the key into that file with their own editor or
   terminal — not in chat — and to say when it is saved.
   
4. Save the endpoint by reference and verify:

   ```bash
   bash <skill-dir>/scripts/run.sh config --url <url> --model <model> --key-file "<skill-dir>/llm.key"
   bash <skill-dir>/scripts/run.sh config --test
   ```

   `--test` then confirms the endpoint actually answers: it sends one tiny
   request per configured model, in order, and stops at the first reply. It
   exits 0 on `result : ok` and non-zero otherwise, so report the failing
   `model : ... FAILED - <reason>` line verbatim and fix the cause (wrong URL
   path, rejected key, model id) before saying setup is done.
   
5. The hook rereads the file on every Stop; no reinstall or restart is needed.

If the user pastes a key in chat, do not repeat or store it. Tell them to rotate
it and put the new key in the file.

For CI or a
pre-set environment, `AUTOCOMMIT_LLM_KEY_FILE` (path) or `AUTOCOMMIT_LLM_KEY`
can come from the host environment, leaving only `--url` and `--model` to save.

**Secret hygiene**: never ask for, accept, print, reconstruct, or pass an API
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
