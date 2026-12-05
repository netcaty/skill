#!/usr/bin/env bash
# Agent Stop hook (ZCode, WorkBuddy, ...): commit workspace changes once per
# agent turn.
# Commit message: auto-commit-msg.cjs turns the agent's final reply (Stop hook
# stdin JSON field last_assistant_message) into a Conventional Commits subject
# plus an AI-written body; a deterministic file-list message ("chore: update
# ...") is used when no model produces a usable draft. The model source follows
# the detected agent, exported to the
# helper as AUTOCOMMIT_AGENT: WorkBuddy/CodeBuddy use the per-session
# WORKBUDDY_VLM_* environment endpoint, ZCode reads provider_config.json, and
# Claude Code uses the session's ANTHROPIC_* endpoint/model environment, or
# falls back to the installed `claude -p` (its own login) when no endpoint is
# configured. Qoder and Antigravity inject no session endpoint; only a manual
# config.json / AUTOCOMMIT_LLM_* endpoint applies there. A child launched that
# way sets AUTOCOMMIT_IN_HOOK=1; the guard below turns its Stop event into a
# no-op.
# Sensitive files: obvious secret names are unstaged by name (layer 1); layer 2
# adds a deterministic scan of the staged diff for known secret formats plus
# optional model judgement, and it keeps working when no model runs. Excluded
# paths are not mentioned in the commit message (last-run.json records the
# count), and a path that cannot be unstaged aborts the commit instead of
# being committed. When the gate removes every staged file, the run is still
# recorded (status ok, skipped: "sensitive") so last-run.json does not keep
# describing an earlier turn.
# Failures: the hook always exits 0, but real failures (git add/commit, the
# sensitive gate, missing git) update last-run.json and append to a lazily
# created, bounded auto-commit.log under the state directory, and status.cjs
# prints the last outcome. The commit-message model attempt is recorded in
# last-run.json under "ai" even when the commit succeeds: ok (source/model/ms),
# disabled, skipped, unavailable (with the checked provider sources) or error
# (with each model's failure), so a placeholder message is explainable.
# Claude Code and Qoder also get a non-blocking systemMessage
# JSON on stdout; AUTOCOMMIT_NOTIFY_STDOUT=1/0 forces that channel on/off for
# other hosts.
# Nothing else is written to stdout: hook stdout is parsed as strict JSON, and
# non-zero exits are recorded as hook failures.
# Runtime: a real node from PATH when available, otherwise the host agent's
# Electron binary run as Node via ELECTRON_RUN_AS_NODE=1 (ZCode, WorkBuddy, ...).
# AUTOCOMMIT_NODE overrides the runtime for tests or unusual installs.
# Git-Bash launchers may start with a Windows-only PATH. Coreutils, cygpath and
# mktemp live in /usr/bin, so add it when it is not already present.
case ":$PATH:" in
  *:/usr/bin:*) ;;
  *) [ -d /usr/bin ] && PATH="/usr/bin:/bin:$PATH" ;;
esac

# Resolve this script before changing directory: $0 may be relative, and the
# hook later cd's into the project directory.
script_path=$0
case "$script_path" in
  */*) ;;
  *) script_path=$(command -v "$script_path" 2>/dev/null || printf '%s' "$script_path") ;;
esac
# Process hooks pass a Windows path on Windows; dirname only understands the
# POSIX form, and a failed lookup would silently lose the message helper.
if command -v cygpath >/dev/null 2>&1; then
  script_path=$(cygpath -u "$script_path" 2>/dev/null || printf '%s' "$script_path")
fi
script_dir=$(cd "$(dirname "$script_path")" 2>/dev/null && pwd)

# --- Host agent -------------------------------------------------------------
# Every desktop agent exports its own environment-variable prefix, so the host
# can be identified by plain parameter expansion - no subprocess, no process
# scan. The marker table below mirrors the AGENT_PROFILES registry in
# scripts/lib.cjs (the authoritative source); rows run in order, brand-specific
# markers before shared ones. Verified against real hook-env dumps: WorkBuddy
# sets WORKBUDDY_*/WB_* plus the shared CODEBUDDY_*/CLAUDE_* pair but no
# ZCODE_*; ZCode sets ZCODE_* plus the CLAUDE_* pair, so only Claude Code's
# own markers (CLAUDECODE etc.) may select claude; Qoder sets QODER_PROJECT_DIR
# / QODER_HOME / QODER_CONFIG_DIR / QODER_HOOK_SOURCE in the hook env (verified
# against .qoder/hook-dump/last-stop.json) plus QODER_CLI in its tool shell, and
# only the shared CLAUDE_PROJECT_DIR from the Claude family, so its row runs
# after claude; Antigravity (agy) sets
# ANTIGRAVITY_CONVERSATION_ID (verified against .agents/hook-dump/last-stop.json);
# WorkBuddy also sets CODEBUDDY_HOST. An agent with no row here — or one whose
# one whose markers are absent — stays "unknown" (unless AUTOCOMMIT_AGENT was
# pre-set by a caller): the cd chain, runtime fallback and model-source probe
# below all handle that.
agent=unknown
while IFS='|' read -r name vars && [ -n "$name" ]; do
  for marker in $vars; do
    if [ -n "${!marker:-}" ]; then
      case "$name" in
        codebuddy) agent="codebuddy:${CODEBUDDY_HOST:-codebuddy}" ;;
        *) agent=$name ;;
      esac
      break 2
    fi
  done
done <<'EOF'
workbuddy|WORKBUDDY_PRODUCT_NAME WORKBUDDY_APP_NAME WORKBUDDY_APP_PATH WORKBUDDY_IS_PACKAGED
zcode|ZCODE_PROJECT_DIR ZCODE_SESSION_ID ZCODE_NODE_FALLBACK_EXEC_PATH ZCODE_WINDOWS_APP_INSTALL_DIR
claude|CLAUDECODE CLAUDE_CODE_ENTRYPOINT CLAUDE_CODE_SSE_PORT
qoder|QODER_PROJECT_DIR QODER_HOOK_SOURCE QODER_CLI QODER_CONFIG_DIR QODER_HOME
agy|ANTIGRAVITY_CONVERSATION_ID
codebuddy|CODEBUDDY_HOST CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT
EOF
if [ "$agent" = "unknown" ] && [ -n "${AUTOCOMMIT_AGENT:-}" ]; then
  agent=$AUTOCOMMIT_AGENT
fi

# Model source selector for auto-commit-msg.cjs (workbuddy | codebuddy:* |
# zcode | claude | qoder | agy | unknown).
AUTOCOMMIT_AGENT=$agent
export AUTOCOMMIT_AGENT

# Antigravity (agy) requires every Stop hook invocation — including early
# no-ops and failures — to emit valid JSON ({"decision":"allow"}) on stdout.
# A single EXIT trap releases our lock (if held) and emits that response once.
held_lock=""
agy_allow_emitted=0
on_exit() {
  [ -n "$held_lock" ] && rm -rf "$held_lock" 2>/dev/null || true
  if [ "$agent" = "agy" ] && [ "$agy_allow_emitted" -eq 0 ]; then
    printf '{"decision":"allow"}\n'
  fi
}
trap on_exit EXIT

# --- Paused ------------------------------------------------------------------
# scripts/disable.cjs writes this marker; run.sh enable removes it. The hook
# registration stays in the agent config, so pausing needs no settings rewrite
# and resuming takes effect on the next Stop. Exit before any git or state work.
[ -e "$script_dir/disabled.json" ] && exit 0

# --- Recursion guard ---------------------------------------------------------
# The message helper runs `claude -p` for the claude fallback with this marker
# in its environment. If that child fires a Stop event, the guard stops it
# before any git or state work. The child also gets --settings with
# disableAllHooks, and the parent still holds auto-commit.lock while the child
# runs; either one alone would be enough in normal operation.
[ -n "${AUTOCOMMIT_IN_HOOK:-}" ] && exit 0

# --- Failure visibility ------------------------------------------------------
# The hook must never block the turn, so it always exits 0. Real failures are
# still made visible: the last outcome lands in last-run.json and a bounded
# auto-commit.log, status.cjs prints them, and Claude Code (whose Stop hook
# accepts {"systemMessage":...} on stdout) gets an immediate UI message.
# AUTOCOMMIT_STATE_DIR is a test/debug override; installed hooks use their own
# asset directory.
state_dir=${AUTOCOMMIT_STATE_DIR:-$script_dir}
if ! mkdir -p "$state_dir" 2>/dev/null; then
  state_dir=$script_dir
fi
state_file="$state_dir/last-run.json"
log_file="$state_dir/auto-commit.log"

# Sanitize git output for a JSON string: collapse control characters, cap the
# length, then escape backslashes and quotes.
json_escape() {
  printf '%s' "$1" \
    | tr '\r\n\t' '   ' \
    | tr -d '\001-\010\013\014\016-\037' \
    | cut -c1-500 \
    | sed 's/\\/\\\\/g; s/"/\\"/g'
}

notify_stdout=0
case "$agent" in
  claude|qoder) notify_stdout=1 ;;
esac
case "${AUTOCOMMIT_NOTIFY_STDOUT:-}" in
  1) notify_stdout=1 ;;
  0) notify_stdout=0 ;;
esac

# ISO 8601 timestamp in local time with its UTC offset, e.g.
# 2026-11-25T21:49:20+08:00. `date -u` alone would read hours off from the
# clock the user sees; keep the offset so the value stays unambiguous.
iso_now() {
  local ts
  ts=$(date +%Y-%m-%dT%H:%M:%S%z 2>/dev/null || true)
  case "$ts" in
    *[+-][0-9][0-9][0-9][0-9])
      ts=$(printf '%s' "$ts" | sed 's/\([+-][0-9][0-9]\)\([0-9][0-9]\)$/\1:\2/') ;;
    "")
      ts=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date 2>/dev/null || true) ;;
  esac
  printf '%s' "$ts"
}

record_run() {
  local status=$1 stage=${2:-} detail=${3:-} ai=${4:-} skipped=${5:-} skip_json json ts
  ts=$(iso_now)
  skip_json=""
  if [ -n "$skipped" ]; then
    skip_json=$(printf ',"skipped":"%s"' "$(json_escape "$skipped")")
  fi
  if [ "$status" = "ok" ]; then
    json=$(printf '{"at":"%s","status":"ok","agent":"%s"%s%s}' "$ts" "$agent" "$skip_json" "$ai")
  else
    json=$(printf '{"at":"%s","status":"error","agent":"%s","stage":"%s","detail":"%s"%s}' \
      "$ts" "$agent" "$(json_escape "$stage")" "$(json_escape "$detail")" "$ai")
  fi
  printf '%s\n' "$json" > "$state_file.tmp.$$" 2>/dev/null \
    && mv -f "$state_file.tmp.$$" "$state_file" 2>/dev/null || true
}

report_failure() {
  local stage=$1 detail=$2 ai=${3:-} ts msg
  ts=$(iso_now)
  msg=$(json_escape "$detail")
  printf '%s [%s] %s: %s\n' "$ts" "$agent" "$stage" "$msg" >> "$log_file" 2>/dev/null || true
  if [ -f "$log_file" ]; then
    tail -n 200 "$log_file" > "$log_file.tmp.$$" 2>/dev/null \
      && mv -f "$log_file.tmp.$$" "$log_file" 2>/dev/null || true
  fi
  record_run error "$stage" "$detail" "$ai"
  if [ "$notify_stdout" = "1" ]; then
    printf '{"systemMessage":"%s","suppressOutput":true}\n' \
      "$(json_escape "⚠ auto-commit failed ($stage): $detail")"
    agy_allow_emitted=1
  fi
}

report_success() {
  record_run ok "" "" "${1:-}" "${2:-}"
}

to_posix() {
  cygpath -u "$1" 2>/dev/null || printf '%s\n' "$1"
}

# --- JavaScript runtime -----------------------------------------------------
# Prefer a real Node.js. Desktop agents ship an Electron binary that doubles as
# Node when ELECTRON_RUN_AS_NODE=1, so the hook still works without a standalone
# Node install. The variable is harmless for a real node binary, so it is set
# for every candidate.
app_exec() {
  local bundle="$1" exe=""
  [ -f "$bundle/Contents/Info.plist" ] || return 1
  if command -v plutil >/dev/null 2>&1; then
    exe=$(plutil -extract CFBundleExecutable raw -o - "$bundle/Contents/Info.plist" 2>/dev/null || true)
  elif command -v defaults >/dev/null 2>&1; then
    exe=$(defaults read "$bundle/Contents/Info" CFBundleExecutable 2>/dev/null || true)
  fi
  [ -n "$exe" ] || exe=$(basename "$bundle" .app)
  [ -f "$bundle/Contents/MacOS/$exe" ] && printf '%s\n' "$bundle/Contents/MacOS/$exe"
}

runtime=""
runtime_checked=0
runtime_probe='ok:auto-commit-runtime'
# Executable on disk is not a runtime guarantee: WorkBuddy 5.12's install-root
# WorkBuddy.exe is a launcher that prints activation-log lines on stdout, always
# exits 0 and forwards no stdin. Probe every candidate with a one-liner so a
# launcher is skipped instead of poisoning the commit message with its log and
# leaving the message helper running as an orphan.
probe_runtime() {
  local cand=$1 out
  if command -v timeout >/dev/null 2>&1; then
    out=$(ELECTRON_RUN_AS_NODE=1 timeout 10 "$cand" -e "process.stdout.write('$runtime_probe')" </dev/null 2>/dev/null)
  else
    out=$(ELECTRON_RUN_AS_NODE=1 "$cand" -e "process.stdout.write('$runtime_probe')" </dev/null 2>/dev/null)
  fi
  [ "$out" = "$runtime_probe" ]
}

set_runtime() {
  local cand
  [ -n "$1" ] || return 1
  case "$1" in *.cmd|*.bat) return 1 ;; esac   # bash cannot exec these directly
  cand=$(to_posix "$1")
  [ -f "$cand" ] && [ -x "$cand" ] || return 1
  probe_runtime "$cand" || return 1
  runtime=$cand
}

# WorkBuddy 5.12+ moved the real Electron main process to
# versions\<ver>\WorkBuddy-app.exe; the install-root WorkBuddy.exe is a launcher,
# so only the versioned executables are listed (newest version first).
workbuddy_executables() {
  local root dir ver exe sorted versions
  for root in \
    "${LOCALAPPDATA:-}/Programs/WorkBuddy" \
    "/c/Program Files/WorkBuddy" \
    "/c/Program Files (x86)/WorkBuddy"; do
    [ -d "$root/versions" ] || continue
    versions=()
    for dir in "$root"/versions/*/; do
      [ -d "$dir" ] || continue
      ver=${dir%/}
      ver=${ver##*/}
      case "$ver" in [0-9]*) versions+=("$dir") ;; esac
    done
    [ ${#versions[@]} -eq 0 ] && continue
    if [ ${#versions[@]} -gt 1 ] && printf 'x\n' | sort -rV >/dev/null 2>&1; then
      sorted=$(printf '%s\n' "${versions[@]}" | sort -rV)
    else
      sorted=$(printf '%s\n' "${versions[@]}")
    fi
    while IFS= read -r dir; do
      [ -n "$dir" ] || continue
      for exe in "$dir"*-app.exe; do
        [ -f "$exe" ] && printf '%s\n' "$exe"
      done
    done <<EOF
$sorted
EOF
  done
}

resolve_runtime() {
  [ "$runtime_checked" -eq 1 ] && return 0
  runtime_checked=1
  set_runtime "$(command -v node 2>/dev/null || true)"
  if [ -z "$runtime" ]; then
    set_runtime "${AUTOCOMMIT_NODE:-}"
  fi
  if [ -z "$runtime" ]; then
    local bundled_paths zcode_paths workbuddy_paths codebuddy_paths node_paths agent_paths bundle cand cand_exec
    bundled_paths=(
      "${ZCODE_NODE_FALLBACK_EXEC_PATH:-}"
    )
    zcode_paths=(
      "${ZCODE_WINDOWS_APP_INSTALL_DIR:-}/ZCode.exe"
      "${LOCALAPPDATA:-}/Programs/ZCode/ZCode.exe"
      "/c/Program Files/ZCode/ZCode.exe"
    )
    # Non-empty even when WorkBuddy is absent: bash 3.2 (macOS) rejects
    # "${arr[@]}" under `set -u` for a zero-element array.
    workbuddy_paths=("")
    while IFS= read -r wb_exe; do
      [ -n "$wb_exe" ] && workbuddy_paths+=("$wb_exe")
    done <<EOF
$(workbuddy_executables)
EOF
    codebuddy_paths=(
      "${LOCALAPPDATA:-}/Programs/CodeBuddy/CodeBuddy.exe"
    )
    for bundle in /Applications/ZCode.app "$HOME/Applications/ZCode.app"; do
      cand_exec=$(app_exec "$bundle") && zcode_paths+=("$cand_exec")
    done
    for bundle in /Applications/WorkBuddy.app "$HOME/Applications/WorkBuddy.app"; do
      cand_exec=$(app_exec "$bundle") && workbuddy_paths+=("$cand_exec")
    done
    for bundle in /Applications/CodeBuddy.app "$HOME/Applications/CodeBuddy.app"; do
      cand_exec=$(app_exec "$bundle") && codebuddy_paths+=("$cand_exec")
    done
    node_paths=(
      "$HOME/scoop/shims/node.exe"
      "$HOME/scoop/apps/nodejs-lts/current/node.exe"
      "$HOME/scoop/apps/nodejs/current/node.exe"
      "/c/Program Files/nodejs/node.exe"
      "/opt/homebrew/bin/node"
      "/usr/local/bin/node"
    )
    case "$agent" in
      workbuddy)
        agent_paths=("${bundled_paths[@]}" "${workbuddy_paths[@]}" "${codebuddy_paths[@]}" "${zcode_paths[@]}")
        ;;
      codebuddy:*)
        agent_paths=("${bundled_paths[@]}" "${codebuddy_paths[@]}" "${workbuddy_paths[@]}" "${zcode_paths[@]}")
        ;;
      zcode)
        agent_paths=("${bundled_paths[@]}" "${zcode_paths[@]}" "${workbuddy_paths[@]}" "${codebuddy_paths[@]}")
        ;;
      *)
        agent_paths=("${bundled_paths[@]}" "${zcode_paths[@]}" "${workbuddy_paths[@]}" "${codebuddy_paths[@]}")
        ;;
    esac
    for cand in "${agent_paths[@]}" "${node_paths[@]}"; do
      set_runtime "$cand" && break
    done
  fi
}

# A missing git binary is a real failure. "Not a git work tree" is an expected
# skip: user-scope hooks also run in projects that are not repositories.
if ! command -v git >/dev/null 2>&1; then
  report_failure "git" "git not found on PATH"
  exit 0
fi

# Read the Stop hook payload (JSON on stdin); a TTY means it was run by hand.
# Hosts send it as compact single-line JSON.
hook_input=""
[ -t 0 ] || hook_input=$(cat 2>/dev/null)

# A host re-enters Stop after another Stop hook blocked the turn and marks that
# payload stop_hook_active: true (Claude Code/WorkBuddy) or
# continuationActive: true (Antigravity). Such an intermediate event would
# checkpoint work that is still in flight. The check is field-driven, so hosts
# that omit it are unaffected.
if [ -n "$hook_input" ] && printf '%s' "$hook_input" | grep -Eq '"(stop_hook_active|continuationActive)"[[:space:]]*:[[:space:]]*true'; then
  exit 0
fi

# Resolve the agent's workspace directory: desktop hosts export *_PROJECT_DIR,
# while Antigravity (agy) sets the hook process cwd to the hooks.json folder
# (e.g. ~/.gemini/config or <repo>/.agents) and passes the agent's cwd and
# workspacePaths in the stdin payload.
if [ "$agent" = "agy" ]; then
  project_dir=""
else
  project_dir="${ZCODE_PROJECT_DIR:-${WORKBUDDY_PROJECT_DIR:-${CODEBUDDY_PROJECT_DIR:-${QODER_PROJECT_DIR:-${CLAUDE_PROJECT_DIR:-}}}}}"
fi
if [ -z "$project_dir" ] && [ -n "$hook_input" ]; then
  resolve_runtime
  if [ -n "$runtime" ]; then
    project_dir=$(printf '%s' "$hook_input" | ELECTRON_RUN_AS_NODE=1 "$runtime" -e '
      const fs = require("fs");
      try {
        const p = JSON.parse(fs.readFileSync(0, "utf8"));
        const dir = (p && typeof p.cwd === "string" && p.cwd) ||
          (p && Array.isArray(p.workspacePaths) && typeof p.workspacePaths[0] === "string" && p.workspacePaths[0]) || "";
        if (dir) process.stdout.write(dir);
      } catch {}
    ' 2>/dev/null || true)
  else
    project_dir=$(printf '%s' "$hook_input" | sed -n 's/.*"cwd"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 | sed 's/\\\\/\\/g; s/\\\//\//g')
  fi
fi
[ -n "$project_dir" ] || project_dir="$PWD"
project_dir=$(to_posix "$project_dir")
if ! cd "$project_dir" >/dev/null 2>&1; then
  report_failure "project directory" "cannot enter $project_dir"
  exit 0
fi
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0

# Never interfere with an in-progress merge/rebase/am or unresolved conflicts.
gitdir=$(git rev-parse --git-dir 2>/dev/null) || exit 0
[ -e "$gitdir/MERGE_HEAD" ] && exit 0
[ -d "$gitdir/rebase-merge" ] && exit 0
[ -d "$gitdir/rebase-apply" ] && exit 0
[ -n "$(git ls-files -u 2>/dev/null)" ] && exit 0
# A detached HEAD would leave the checkpoint unreferenced once HEAD moves on.
git symbolic-ref -q HEAD >/dev/null 2>&1 || exit 0

# Skip when the tree is clean (no staged/unstaged/untracked changes)
if git diff --quiet HEAD 2>/dev/null && [ -z "$(git ls-files --others --exclude-standard 2>/dev/null)" ]; then
  exit 0
fi

# --- serialize concurrent Stops ---------------------------------------------
# Two sessions in the same repository (or a second Stop while the first is
# still committing) must not race on the index. mkdir is atomic; the pid lets a
# later run reclaim a lock left by a hook that was killed, e.g. by its timeout.
lockdir="$gitdir/auto-commit.lock"
if ! mkdir "$lockdir" 2>/dev/null; then
  lockpid=$(cat "$lockdir/pid" 2>/dev/null || true)
  if [ -n "$lockpid" ] && kill -0 "$lockpid" 2>/dev/null; then
    exit 0
  fi
  rm -rf "$lockdir" 2>/dev/null || exit 0
  mkdir "$lockdir" 2>/dev/null || exit 0
fi
printf '%s\n' "$$" > "$lockdir/pid" 2>/dev/null || true
held_lock=$lockdir

add_output=$(git add -A 2>&1)
add_status=$?
if [ "$add_status" -ne 0 ]; then
  # A parallel git process can hold index.lock briefly; retry once before
  # treating the stage step as a real failure.
  sleep 0.5 2>/dev/null || sleep 1 2>/dev/null
  add_output=$(git add -A 2>&1)
  add_status=$?
fi
if [ "$add_status" -ne 0 ]; then
  report_failure "git add" "$add_output"
  exit 0
fi
# git diff --quiet exits 0 for "no staged changes" and 1 for "changes staged";
# anything above 1 is an error worth reporting.
diff_output=$(git diff --cached --quiet 2>&1)
diff_status=$?
[ "$diff_status" -eq 0 ] && exit 0  # nothing stageable changed
if [ "$diff_status" -gt 1 ]; then
  report_failure "git diff --cached" "exit $diff_status: $diff_output"
  exit 0
fi

# --- sensitive-file gate, layer 1 --------------------------------------------
# add -A staged everything, including files that must not be committed. This
# deterministic pass unstages obvious secret files by name (covers new files
# too, since they are already staged at this point); layer 2 below adds a
# deterministic content scan and lets the helper screen the staged diff with
# the model. Exclusions stay out of the commit message. GIT_LITERAL_PATHSPECS
# keeps file names with glob metacharacters from matching more than themselves.
#
# Paths come from `-z` output: git's default C-style quoting turns a non-ASCII
# name into an escaped, quoted string that neither the regexes nor `git reset`
# can match, so such a secret file used to slip through silently.
gate_failed=""

# `git reset` exits 0 even when the pathspec matched nothing, so confirm the
# path actually left the index before reporting it as excluded - otherwise a
# name git cannot resolve would be listed as excluded while staying staged.
unstage_path() {
  GIT_LITERAL_PATHSPECS=1 git reset -q -- "$1" 2>/dev/null || return 1
  GIT_LITERAL_PATHSPECS=1 git diff --cached --quiet -- "$1" 2>/dev/null
}

sensitive_names=$(git diff --cached --name-only -z 2>/dev/null | tr '\0' '\n' | grep -iE \
  -e '(^|/)\.env($|\.)' \
  -e '\.(pem|key|p12|pfx|jks|keystore|kdbx)$' \
  -e '(^|/)id_(rsa|dsa|ecdsa|ed25519)($|\.)' \
  -e '(^|/)(credentials?|secrets?)\.(json|ya?ml|toml|ini|txt)$' \
  -e '(^|/)service[-_]?account[-_0-9]*\.json$' \
  -e '(^|/)\.(npmrc|pypirc|netrc)$' \
  | grep -ivE -e '(^|/)\.env\.(example|sample|template|dist|defaults)$' || true)
while IFS= read -r f; do
  [ -n "$f" ] || continue
  if ! unstage_path "$f"; then
    gate_failed="$gate_failed$f"$'\n'
  fi
done <<EOF
$sensitive_names
EOF
# Nothing left to commit if layer 1 excluded everything. Record the run (with
# the skip reason) instead of leaving an older outcome in last-run.json; the
# fallback subject is built later from the index, after layer 2 has also run.
file_count=$(git diff --cached --name-only -z 2>/dev/null | tr -cd '\000' | wc -c | tr -d ' ')
if [ "$file_count" -eq 0 ]; then
  report_success "" "sensitive"
  exit 0
fi

helper="$script_dir/auto-commit-msg.cjs"
resolve_runtime

msgfile=$(mktemp 2>/dev/null) || { report_failure "temp file" "cannot create a temporary file"; exit 0; }
difffile=$(mktemp 2>/dev/null) || { report_failure "temp file" "cannot create a temporary file"; rm -f "$msgfile"; exit 0; }
sensitive_out=$(mktemp 2>/dev/null) || { report_failure "temp file" "cannot create a temporary file"; rm -f "$msgfile" "$difffile"; exit 0; }
ai_status=$(mktemp 2>/dev/null) || { report_failure "temp file" "cannot create a temporary file"; rm -f "$msgfile" "$difffile" "$sensitive_out"; exit 0; }
changed_file=$(mktemp 2>/dev/null) || { report_failure "temp file" "cannot create a temporary file"; rm -f "$msgfile" "$difffile" "$sensitive_out" "$ai_status"; exit 0; }
# Exact staged paths for the helper: NUL separated and unquoted, so names with
# non-ASCII bytes, spaces or quotes match what `git reset` expects.
git diff --cached --name-only -z 2>/dev/null > "$changed_file" || true
# Layer 2 input: the staged diff (HEAD vs index). The 256 KB cap bounds the
# helper's deterministic scan; the model prompt is clipped again inside the
# helper. An empty diff (binary-only stages) simply has nothing to scan.
# core.quotePath=false keeps non-ASCII paths in the +++ headers raw, so a hit
# resolves against the exact staged name.
git -c core.quotePath=false diff --cached --no-color --no-textconv --no-ext-diff 2>/dev/null | head -c 262144 > "$difffile" || true
helper_ok=0
if [ -n "$runtime" ] && [ -f "$helper" ]; then
  printf '%s' "$hook_input" | CHANGED_FILE="$changed_file" DIFF_FILE="$difffile" SENSITIVE_OUT="$sensitive_out" AI_STATUS_OUT="$ai_status" ELECTRON_RUN_AS_NODE=1 "$runtime" "$helper" > "$msgfile" 2>/dev/null
  # The helper writes ai_status last, so a non-empty record means it ran to
  # completion. A launcher-style runtime returns before that and leaves only its
  # own log lines in msgfile; helper_ok keeps those out of the commit message.
  [ -s "$ai_status" ] && helper_ok=1
elif [ -z "$runtime" ]; then
  printf '%s\n' '{"status":"unavailable","reason":"no JavaScript runtime found (node/Electron)"}' > "$ai_status"
else
  printf '%s\n' '{"status":"unavailable","reason":"auto-commit-msg.cjs not found next to the hook"}' > "$ai_status"
fi
if [ ! -s "$ai_status" ]; then
  # The helper normally writes an AI record even when it has no draft; an
  # empty record here means it produced nothing at all.
  printf '%s\n' '{"status":"error","reason":"message helper produced no output"}' > "$ai_status"
fi

# Embed the helper's compact JSON as the "ai" field of last-run.json. The
# helper already bounds, single-lines and scrubs the record; only a shape
# check is needed here, and a malformed record is dropped rather than
# corrupting the state file.
ai_field=""
if [ -s "$ai_status" ]; then
  ai_json=$(tr -d '\r\n' < "$ai_status" | head -c 4096)
  case "$ai_json" in
    \{*\}) ai_field=",\"ai\":$ai_json" ;;
  esac
fi

# Layer 2 results: the deterministic content-scan hits plus whatever the model
# flagged (the helper resolves every path against the exact staged list, so a
# hallucinated path cannot unstage anything). The helper writes this file even
# when the model never ran. Exclusions stay out of the commit message.
while IFS= read -r f; do
  f=$(printf '%s' "$f" | tr -d '\r')
  [ -n "$f" ] || continue
  if ! unstage_path "$f"; then
    gate_failed="$gate_failed$f"$'\n'
  fi
done < "$sensitive_out"
# If the sensitive gate cannot unstage a flagged path, committing anyway would
# leak it. Abort, unstage everything, and surface the failure instead.
if [ -n "$gate_failed" ]; then
  report_failure "sensitive gate" "could not unstage: $(printf '%s' "$gate_failed" | tr '\n' ' ')" "$ai_field"
  git reset -q >/dev/null 2>&1 || true
  rm -f "$msgfile" "$difffile" "$sensitive_out" "$ai_status" "$changed_file"
  exit 0
fi
# If layer 2 left nothing staged, there is nothing to commit. Keep the run
# visible: otherwise last-run.json would still describe an earlier turn.
git diff --cached --quiet 2>/dev/null && {
  report_success "$ai_field" "sensitive"
  rm -f "$msgfile" "$difffile" "$sensitive_out" "$ai_status" "$changed_file"
  exit 0
}
# No usable model draft: describe what remains in the index. Both exclusion
# layers have run by now, so the message never names a file the gate removed.
# helper_ok==0 means the helper never completed, so whatever landed in msgfile
# is not a draft (a launcher runtime would put its activation-log there).
if [ "$helper_ok" -eq 0 ] || [ ! -s "$msgfile" ]; then
  changed=$(git -c core.quotePath=false diff --cached --name-only 2>/dev/null | head -n 200)
  file_count=$(git diff --cached --name-only -z 2>/dev/null | tr -cd '\000' | wc -c | tr -d ' ')
  names=$(printf '%s\n' "$changed" | head -n 2 | sed 's#.*/##' \
    | awk 'NR==1{line=$0; next} {line=line ", " $0} END{print line}')
  rest=$((file_count > 2 ? file_count - 2 : 0))
  more=""
  if [ "$rest" -eq 1 ]; then more=" and 1 more file"
  elif [ "$rest" -gt 1 ]; then more=" and $rest more files"; fi
  if [ -n "$names" ]; then
    printf 'chore: update %s%s\n' "$names" "$more" > "$msgfile"
  else
    printf 'chore: update workspace\n' > "$msgfile"
  fi
fi

commit_output=$(git -c commit.gpgsign=false commit -F "$msgfile" --no-verify 2>&1)
commit_status=$?
if [ "$commit_status" -eq 0 ]; then
  report_success "$ai_field"
else
  case "$commit_output" in
    *"nothing to commit"*|*"nothing added to commit"*|*"no changes added to commit"*)
      : ;;  # a parallel hook invocation already committed this turn
    *)
      report_failure "git commit" "$commit_output" "$ai_field"
      ;;
  esac
fi
rm -f "$msgfile" "$difffile" "$sensitive_out" "$ai_status" "$changed_file"
exit 0
