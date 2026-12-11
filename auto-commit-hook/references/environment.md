# Configuration and environment

The user config file is `<skill-dir>/config.json` (default
`~/.agents/skills/auto-commit-hook/config.json`; override the path with
`AUTOCOMMIT_CONFIG`). Only `bash scripts/run.sh config ...` writes it; the hook
reads it and never writes it.

Priority is per key: **environment variable > config.json > default**. The LLM
endpoint is manual only: no url, key or model is taken from the host session. A
literal `key` wins over `keyFile` when both are set.

## Config-able settings

| config key | environment variable | default | effect |
|---|---|---|---|
| `url` | `AUTOCOMMIT_LLM_URL` | none (required) | manual endpoint URL; needs `key`/`keyFile` + `model` |
| `key` | `AUTOCOMMIT_LLM_KEY` | none | literal key; local use only — agents must use `keyFile` |
| `keyFile` | `AUTOCOMMIT_LLM_KEY_FILE` | none (required unless `key`) | file holding the key; a relative path is resolved against `config.json`'s directory (env paths against cwd); contents are never logged or printed |
| `model` | `AUTOCOMMIT_LLM_MODEL` | none (required) | model id list; env comma list, file array or comma string, tried in order |
| `noAi` | `AUTOCOMMIT_NO_AI` | `false` | skip both model calls; `1/true/yes/on` disable, `0/false/no/off` explicitly enable and override the file |
| `noAiScreen` | `AUTOCOMMIT_NO_AI_SCREEN` | `false` | skip only the model sensitive-content screen; commit messages stay model-generated and the deterministic scan still runs |
| `aiTimeoutMs` | `AUTOCOMMIT_AI_TIMEOUT_MS` | 8000 | per-model, per-call budget (1000–3600000 ms) |
| `aiTotalMs` | `AUTOCOMMIT_AI_TOTAL_MS` | 13000 | budget per model task (1000–3600000 ms) |
| `sourceDir` | `AUTOCOMMIT_SOURCE_DIR` | `.source.json` record | source checkout for `status --update` |

`config.json` is the only provider declaration: a complete `url` + (`key` or
`keyFile`) + `model` endpoint is required before any model request is made. The
key file is read on each call: its first non-empty line (max 8 KiB) is the key.
A relative `keyFile` in `config.json` is resolved against `config.json`'s
directory; `AUTOCOMMIT_LLM_KEY_FILE` is resolved against the process cwd. `~`,
Git-Bash `/c/...` and `/tmp/...` paths are expanded. `config --show` prints the
resolved path plus a readable/empty status, never the contents. A literal `key`
wins if both are set. Keep the file private (`chmod 600` on unix; Windows
ignores the mode, but the file lives under the user profile).
A file with only runtime settings (for example `{ "noAi": true }` or
`{ "aiTimeoutMs": 12000 }`) leaves AI messages disabled; the hook then writes
the `chore: update ...` file list. A `/v1/messages` URL uses Anthropic request
style and `/v1/chat/completions` uses OpenAI style.

Reasoning is disabled on every model call. Anthropic gets
`thinking: {type: "disabled"}`; OpenAI-style requests get
`reasoning_effort: "none"` plus the common `enable_thinking` / `thinking`
switches. If an endpoint rejects those extra fields with 400/422, the helper
retries with a narrower body (`reasoning_effort` only, then the bare body) so a
strict API still works.

Invalid values are ignored with a diagnostic and the next layer is used; they
never block a turn. `config --set` rejects invalid explicit input instead.

## Environment-only settings

| variable | effect |
|---|---|
| `AUTOCOMMIT_CONFIG` | alternate `config.json` path (tests, non-default installs) |
| `AUTOCOMMIT_INSTALL_DIR` / `_ARCHIVE` / `_MODE` | `install.sh` staging (read before `config.json` exists) |
| `AUTOCOMMIT_NODE` | Node runtime for `run.sh` and the hook (skips probing) |
| `AUTOCOMMIT_AGENT` (set by the caller) | scopes `run.sh` / hook runtime probing to that host's own app executable |
| `AUTOCOMMIT_BASH` | bash executable registered in the hook |
| `AUTOCOMMIT_NO_SKILL_LINK=1` | skip the agent skill links in `install.sh` |
| `AUTOCOMMIT_NOTIFY_STDOUT=1` | force the failure-notification JSON channel (testing) |
| `AUTOCOMMIT_STATE_DIR` | state/log directory (testing) |
| `AUTOCOMMIT_AGENT` | host agent id, baked into the registration by `install` |

These stay environment-only because they run before the config file exists
(install/bootstrap), locate the config file itself, or are test/diagnostic
internals.

## Host-provided variables

The hook shell reads host variables only to locate the workspace and select
the runtime (`ZCODE_*`, `WORKBUDDY_*`, `CODEBUDDY_*`, `CLAUDE_*`, `QODER_*`,
`ANTIGRAVITY_*`, `MINIMAX_*`, `MAVIS_*`, `KIMI_*`, and the `*_PROJECT_DIR`
variables) — never to identify the host. Identity is explicit end to end: the
agent passes `--agent <id>` to every `run.sh` command, and `install` bakes
`AUTOCOMMIT_AGENT=<id>` into the registered hook command; the hook script
exits silently when that variable is absent instead of guessing. Kimi Code
exports no project variable to hook processes, so the hook takes its
workspace from the payload `cwd` there. The message helper does not read any
LLM provider variable: there is no ZCode provider config, no WorkBuddy
proxy, no `ANTHROPIC_*` endpoint/key, and no session model list. The only LLM
source is the manual `url` + `key` + `model` trio above.

## Agent data directories

Two hosts resolve their home from the environment; the installer and the CLIs
follow the same rules, so a non-default install is still found:

| host | variable | default |
|---|---|---|
| Kimi Code | `KIMI_CODE_HOME` | `~/.kimi-code` (hooks in `config.toml`, assets in `hooks/auto-commit/`) |
| MiniMax Code | `MINIMAX_DATA_DIR`, then `MAVIS_DATA_DIR` | `~/.minimax` (hooks in `hooks.json`, assets in `hooks/auto-commit/`) |
