#!/usr/bin/env bash
# Claude Code PreToolUse (Bash) guard committed inside the repository so both local
# and remote/cloud Claude Code sessions reject AI authorship and attribution trailers
# on git commits, pushes, tags, PRs, issues, and releases.
set -u

input=$(cat)
[ -z "$input" ] && exit 0

extract_field() {
  local field="$1"
  if command -v jq >/dev/null 2>&1; then
    jq -r "$field // empty" <<<"$input" 2>/dev/null || true
  elif command -v bun >/dev/null 2>&1; then
    INPUT_JSON="$input" bun -e "const d = JSON.parse(process.env.INPUT_JSON || '{}'); const p = '$field'.replace(/^\./,'').split('.'); let v = d; for (const k of p) v = v?.[k]; if (typeof v === 'string') process.stdout.write(v);" 2>/dev/null || true
  elif command -v python3 >/dev/null 2>&1; then
    INPUT_JSON="$input" python3 -c "import json, os; d = json.loads(os.environ.get('INPUT_JSON','{}')); cur = d
for k in '$field'.lstrip('.').split('.'):
    cur = cur.get(k) if isinstance(cur, dict) else None
print(cur if isinstance(cur, str) else '', end='')" 2>/dev/null || true
  fi
}

cmd=$(extract_field '.tool_input.command')
cwd=$(extract_field '.cwd')
[ -z "$cmd" ] && exit 0

deny() {
  local reason="$1"
  if command -v jq >/dev/null 2>&1; then
    jq -n --arg r "$reason" '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:$r}}'
  else
    # Minimal JSON escape for quotes, backslashes, and newlines
    local esc
    esc=$(printf '%s' "$reason" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr '\n' ' ')
    printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$esc"
  fi
  exit 0
}

trailer_pat='co-authored-by:[[:space:]]*.*(claude|anthropic)|claude-session:|generated with \[?claude code|@anthropic\.com'
ident_override_pat='(--author([=[:space:]]+["'"'"']?[^"'"'"'&;|]*(claude|anthropic))|-c[[:space:]]+user\.(name|email)=["'"'"']?[^[:space:]&;|]*(claude|anthropic)|GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)=["'"'"']?[^[:space:]&;|]*(claude|anthropic))'

# 1) Reject inline attribution trailers or Claude/Anthropic identity overrides in git/gh write commands.
if grep -qiE '(git([[:space:]]+-C[[:space:]]+[^[:space:]]+)?[[:space:]]+(commit|tag|notes|merge|cherry-pick|rebase|am)|gh[[:space:]]+((pr|issue)[[:space:]]+(create|edit|comment|review|merge)|release[[:space:]]+(create|edit)|api))' <<<"$cmd"; then
  if grep -qiE "$trailer_pat" <<<"$cmd"; then
    deny "Blocked: AI attribution trailers (Co-Authored-By, Claude-Session, Generated with Claude Code, @anthropic.com) are forbidden in this repository. Re-run without them."
  fi
  if grep -qiE "$ident_override_pat" <<<"$cmd"; then
    deny "Blocked: setting git author/committer to Claude or Anthropic is forbidden. Use the maintainer's GitHub noreply identity."
  fi
fi

# 2) Check commit message files passed via git commit -F / --file.
if grep -qiE 'git[^|;&]*commit[^|;&]*(-F|--file)[= ]' <<<"$cmd"; then
  msg_file=$(grep -oP '(?:-F|--file)[= ]\s*\K[^\s;&|]+' <<<"$cmd" | head -1 || true)
  msg_file=${msg_file//\"/}
  msg_file=${msg_file//\'/}
  [ -n "$msg_file" ] && [ "${msg_file:0:1}" != "/" ] && [ -n "$cwd" ] && msg_file="$cwd/$msg_file"
  if [ -n "$msg_file" ] && [ -f "$msg_file" ] && grep -qiE "$trailer_pat" "$msg_file"; then
    deny "Blocked: commit message file $msg_file contains Claude/Anthropic attribution. Remove it and retry."
  fi
fi

resolve_git_dir() {
  local dir="$cwd"
  local d
  d=$(grep -oP '^\s*cd\s+\K[^\s;&]+' <<<"$cmd" | head -1 || true)
  if [ -n "$d" ]; then
    d=${d//\"/}; d=${d//\'/}
    dir="$d"
  fi
  d=$(grep -oP 'git\s+-C\s+\K[^\s;&]+' <<<"$cmd" | head -1 || true)
  if [ -n "$d" ]; then
    d=${d//\"/}; d=${d//\'/}
    dir="$d"
  fi
  [ -n "$dir" ] && [ "${dir:0:1}" != "/" ] && [ -n "$cwd" ] && dir="$cwd/$dir"
  printf '%s' "$dir"
}

# 3) On git commit, verify effective git user.name / user.email are not Claude/Anthropic.
if grep -qE '(^|[;&|[:space:]])git([[:space:]]+-C[[:space:]]+[^[:space:]]+)?[[:space:]]+commit\b' <<<"$cmd"; then
  dir=$(resolve_git_dir)
  if [ -n "$dir" ] && git -C "$dir" rev-parse --git-dir >/dev/null 2>&1; then
    ai=$(git -C "$dir" var GIT_AUTHOR_IDENT 2>/dev/null || true)
    ci=$(git -C "$dir" var GIT_COMMITTER_IDENT 2>/dev/null || true)
    if printf '%s\n%s\n' "$ai" "$ci" | grep -qiE '@anthropic\.com|<claude@|^claude([[:space:]]|<)'; then
      deny "Blocked: git author/committer identity resolves to Claude/Anthropic ($ai). Configure user.name and user.email with the maintainer's GitHub noreply identity first."
    fi
  fi
fi

# 4) On git push, scan unpushed commits (author, committer, and message).
if grep -qE '(^|[;&|[:space:]])git([[:space:]]+-C[[:space:]]+[^[:space:]]+)?[[:space:]]+push\b' <<<"$cmd"; then
  dir=$(resolve_git_dir)
  if [ -n "$dir" ] && git -C "$dir" rev-parse --git-dir >/dev/null 2>&1; then
    bad=""
    for sha in $(git -C "$dir" rev-list HEAD --not --remotes 2>/dev/null); do
      an=$(git -C "$dir" show -s --format='%an' "$sha" 2>/dev/null || true)
      ae=$(git -C "$dir" show -s --format='%ae' "$sha" 2>/dev/null || true)
      cn=$(git -C "$dir" show -s --format='%cn' "$sha" 2>/dev/null || true)
      ce=$(git -C "$dir" show -s --format='%ce' "$sha" 2>/dev/null || true)
      body=$(git -C "$dir" show -s --format='%B' "$sha" 2>/dev/null || true)
      if printf '%s\n%s\n' "$ae" "$ce" | grep -qiE '@anthropic\.com|^claude@' \
         || printf '%s\n%s\n' "$an" "$cn" | grep -qiE '^claude([[:space:]]|$)' \
         || printf '%s\n' "$body" | grep -qiE '^[[:space:]]*co-authored-by:[[:space:]]*.*(claude|anthropic)|^[[:space:]]*claude-session:|generated with \[?claude code|@anthropic\.com'; then
        bad="$bad ${sha:0:12}"
      fi
    done
    if [ -n "$bad" ]; then
      deny "Blocked: unpushed commit(s) carry Claude/Anthropic authorship or attribution trailers ($bad). Rewrite them before pushing."
    fi
  fi
fi

exit 0
