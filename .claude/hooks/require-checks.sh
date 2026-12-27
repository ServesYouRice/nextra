#!/bin/bash
# Gate: blocks `git push` and pull-request creation (`gh pr create`, the
# GitHub pull-request tool) in every Claude session, web or on your own
# computer, until .claude/hooks/check.sh has passed on exactly the code being
# pushed: check.sh records the tree it passed in the marker file
# claude-checks-passed in the git directory, and it must equal the tree of HEAD.
# A branch delete passes, and so does a change that touches only docs.
# Runs on Linux, macOS's bash 3.2 and Git Bash. Needs python3 or python (to
# read the hook's JSON input), not jq. Without either, it blocks anything that
# may be a push and passes everything else.
# Known limit: the hook judges the repository of the session's working
# directory, so `cd elsewhere && git push` and `git -C elsewhere push` are
# checked against the wrong repository; and a push typed by hand in a terminal
# never reaches it.
# Tested by tests/requireChecks.test.js.
set -uo pipefail

IFS= read -r -d '' input || true

# Fast path, no subprocess: input without "push", "pull_request" or the word
# "pr" (as in `gh pr create`) is no push and no pull request. Most Bash calls
# end here.
case $input in
  *[Pp][Uu][Ss][Hh]*|*[Pp]ull_request*|*[Pp][Rr][[:space:]\\]*) ;;
  *) exit 0 ;;
esac

block_unreadable() {
  cat >&2 <<MSG
Blocked: $1, so this gate cannot tell whether the command is a push.
Tell the user; never work around this gate.
MSG
  exit 2
}

# Decide with python3, else python: prints the decision (skip, gate or
# unreadable) and the working directory, each ended by a NUL.
decide='
import json, re, shlex, sys
raw = sys.stdin.buffer.read().decode("utf-8", "replace")
git_push = re.compile(r"(^|[^\w.-])(?i:git)(\.exe)?(\s+-\S+(\s+[^-\s]\S*)?)*\s+push(\s|$)")
pr_create = re.compile(r"(^|[^\w.-])gh(\.exe)?\s+pr\s+(create|new)(\s|$)")
def deletes_only(part):
    # `git push [<remote>] --delete|-d ...` or `git push <remote> :a :b`:
    # pushes no code. Anything this cannot read counts as a push.
    try:
        words = shlex.split(part)
    except ValueError:
        return False
    if "push" not in words:
        return False
    rest = words[words.index("push") + 1:]
    if "--delete" in rest or "-d" in rest:
        return True
    names = [w for w in rest if not w.startswith("-")]
    return len(names) >= 2 and all(w.startswith(":") and len(w) > 1 for w in names[1:])
def out(decision, cwd=""):
    sys.stdout.buffer.write((decision + "\0" + cwd.replace("\0", " ") + "\0").encode("utf-8"))
    sys.exit(0)
try:
    data = json.loads(raw)
except ValueError:
    data = None
if not isinstance(data, dict):
    out("unreadable" if re.search(r"push|pull_request|pr[\s\\]", raw, re.I) else "skip")
cwd = data.get("cwd") if isinstance(data.get("cwd"), str) else ""
tool = data.get("tool_name")
if tool == "mcp__github__create_pull_request":
    out("gate", cwd)
if tool != "Bash":
    out("skip")
tool_input = data.get("tool_input") if isinstance(data.get("tool_input"), dict) else {}
cmd = tool_input.get("command") if isinstance(tool_input.get("command"), str) else ""
# Every part of a compound command is judged on its own: a branch delete
# passes only when each push in the command deletes.
for part in re.split(r"\|\||&&|[;|&\n()`]|\$\(", cmd):
    if pr_create.search(part) or (git_push.search(part) and not deletes_only(part)):
        out("gate", cwd)
out("skip")
'
decision=''
dir=''
found=''
for py in python3 python; do
  command -v "$py" >/dev/null 2>&1 || continue
  found=1
  if { IFS= read -r -d '' decision && IFS= read -r -d '' dir; } \
      < <(printf '%s' "$input" | "$py" -I -c "$decide" 2>/dev/null); then
    break
  fi
  decision=''
done
[ -n "$found" ] || block_unreadable 'neither python3 nor python is installed'
case $decision in
  skip) exit 0 ;;
  gate) ;;
  unreadable) block_unreadable 'the hook input is not valid JSON' ;;
  *) block_unreadable 'python could not read the hook input' ;;
esac

cd "${dir:-${CLAUDE_PROJECT_DIR:-.}}" 2>/dev/null || cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0
git rev-parse --git-dir >/dev/null 2>&1 || exit 0

head_tree=$(git rev-parse 'HEAD^{tree}' 2>/dev/null) || exit 0
marker="$(git rev-parse --git-dir)/claude-checks-passed"
[ -f "$marker" ] && [ "$(cat "$marker")" = "$head_tree" ] && exit 0

# Changes that touch only docs need no checks.
base=""
for ref in origin/HEAD origin/main origin/master; do
  base=$(git merge-base HEAD "$ref" 2>/dev/null) && break
done
if [ -n "$base" ]; then
  changed=$(git diff --name-only "$base" HEAD)
  if [ -z "$changed" ] || ! grep -Evq '(\.(md|txt)$|^docs/)' <<<"$changed"; then
    exit 0
  fi
fi

cat >&2 <<'MSG'
Blocked: the full checks have not passed on this exact code.
Run `.claude/hooks/check.sh` (use run_in_background if it is slow), fix any
failures, commit, then push or open the pull request again.
If the checks cannot run here (missing tool or service), say so to the user
instead of working around this gate.
MSG
exit 2
