#!/bin/sh
# In a session ACP runs, no commit skips CommitLore: one that changes source carries a record, any other a record or a reason.
#
#   commitlore-gate.sh install [<checkout>]   puts this file into the checkout's git hooks, and CommitLore's own beside it
#   commitlore-gate.sh <message file>         the hook: git calls it for every commit, whoever makes it (Claude, a subagent,
#                                             Codex, a script)
#
# CommitLore's commit-msg hook calls commit-msg.commitlore-chained first; this file stands there, and calls what stood there
# before it. The record is in the message by then: CommitLore's prepare-commit-msg hook writes it in.
#
# A record is asked of source: over 20 changed lines, blanks and moved files not counted, tests, documents and lock files left
# out. Of anything smaller, COMMITLORE_NO_RECORD="<why the diff says it all>" will do: a record nobody needs is worse than none.
# A merge, a cherry-pick, a revert and a rebase carry the records of the commits they bring. Only a session with ACP_PROJECT_ID
# (every CTO ACP starts, and all it starts) is asked: a person's own commits are theirs.
set -u
MARK=acp:commitlore-gate

if [ "${1:-}" = install ]; then
  self=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
  cd "${2:-.}" && hooks=$(git rev-parse --path-format=absolute --git-path hooks 2>/dev/null) || exit 0
  PATH=$PATH:$HOME/.local/bin # a launch's PATH may lack it
  command -v commitlore >/dev/null 2>&1 || { echo "commitlore is not on PATH: no gate in $PWD" >&2; exit 0; }
  # Only .git is written: nothing in the working tree, no registration, no policy.
  grep -qs commitlore "$hooks/prepare-commit-msg" || commitlore init --mcp-scope none --no-agent-hooks --no-unattended >/dev/null 2>&1
  gate=$hooks/commit-msg.commitlore-chained
  if [ -e "$gate" ] && ! grep -q "$MARK" "$gate"; then mv "$gate" "$hooks/commit-msg.acp-chained"; fi
  # Whole or not at all: another session may be committing.
  cp "$self" "$gate.$$" && chmod 755 "$gate.$$" && mv -f "$gate.$$" "$gate"
  exit 0
fi

before=${0%/*}/commit-msg.acp-chained
if [ -x "$before" ]; then "$before" "$@" || exit $?; fi
[ -n "${ACP_PROJECT_ID:-}" ] || exit 0
dir=$(git rev-parse --git-dir) || exit 0
for state in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-merge rebase-apply; do [ -e "$dir/$state" ] && exit 0; done
git interpret-trailers --parse "$1" | grep -qE '^(Limit|Ruled-out|Warn|Record-Id):' && exit 0
lines=$(git diff --cached -M -w --ignore-blank-lines --numstat | awk -F '\t' '
  $3 ~ /(^|\/)(tests?|__tests__|fixtures|docs)\// || $3 ~ /[._-](test|spec)\.[a-z]+$/ || $3 ~ /\.(md|txt|lock|snap)$/ || $3 ~ /(^|\/)(package-lock\.json|pnpm-lock\.yaml|Package\.resolved)$/ { next }
  { n += $1 + $2 } END { print n + 0 }')
reason=${COMMITLORE_NO_RECORD:-}
if [ "$lines" -le 20 ]; then
  [ "${#reason}" -lt 12 ] || exit 0
  cat >&2 <<EOF
CommitLore: nobody has said whether this commit carries something the diff cannot show, so it was not made. When it does not:
  COMMITLORE_NO_RECORD="<why the diff says it all>" git commit ...
When it does:
EOF
else
  cat >&2 <<EOF
CommitLore: this commit changes $lines lines of source and carries no record, so it was not made (the owner, 2026-12-31: every
session on ACP uses CommitLore when it commits). COMMITLORE_NO_RECORD does not pass here.
EOF
fi
cat >&2 <<EOF
Say what the diff cannot show: a limit that shaped it (Limit), a way weighed and dropped, and why (Ruled-out), or what the next
one to touch it must know (Warn). One true record is enough. Write a draft.json:
  {"records":[{"trailers":[{"key":"Warn","value":"<what it is>"}],
    "evidence":[{"key":"Warn","source":"diff","quote":"<one added line of the staged diff, word for word>","locator":"@@"}]}]}
("source":"transcript" quotes the session instead; a Ruled-out reads "<way> | <why>" and its quote has to show it dropped:
"instead", "rather than", "rejected".) Then, in place of git commit:
  commitlore commit -m "<message>" --transcript <this session's .jsonl, or its last lines in a file> --records draft.json
EOF
exit 1
