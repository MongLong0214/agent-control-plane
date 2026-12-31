#!/bin/sh
# git's commit-msg hook in a project's checkout: in a session ACP runs, no commit skips CommitLore. One that changes source
# carries a record, any other a record or a reason.
#
# It stands at commit-msg.commitlore-chained, which CommitLore's own commit-msg hook calls first; the record is in the message
# by then, because CommitLore's prepare-commit-msg hook writes it in. `cto create` puts it into the checkout it cloned
# (src/project/commit-gate.ts). git calls it for every commit, whoever makes it: Claude, a subagent, Codex, a script.
#
# A record is asked of source: over 20 lines added or taken away, blank ones not counted, tests, documents and lock files left
# out. Of anything smaller COMMITLORE_NO_RECORD="<why the diff says it all>" will do: a record nobody needs is worse than none.
# A merge, a cherry-pick, a revert and a rebase carry the records of the commits they bring. Only a session with ACP_PROJECT_ID
# (every CTO ACP starts, and all it starts) is asked: a person's own commits are theirs.
set -u
[ -n "${ACP_PROJECT_ID:-}" ] || exit 0
dir=$(git rev-parse --git-dir) || exit 0
for state in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-merge rebase-apply; do [ -e "$dir/$state" ] && exit 0; done
# Wherever it stands in the message (a Co-authored-by paragraph may follow it), and with something said.
grep -qE '^(Limit|Ruled-out|Warn):[[:space:]]*[^[:space:]]' "$1" && exit 0

changed() { # <commit> : the lines of source that differ between it and what is staged
  git -c core.quotePath=false diff --cached -M -U0 --no-color --no-ext-diff "$1" -- . \
    ':(exclude,glob)**/test/**' ':(exclude,glob)**/tests/**' ':(exclude,glob)**/__tests__/**' ':(exclude,glob)**/fixtures/**' \
    ':(exclude,glob)**/docs/**' ':(exclude,glob)**/*[._-]test.*' ':(exclude,glob)**/*[._-]spec.*' ':(exclude,glob)**/*.md' \
    ':(exclude,glob)**/*.txt' ':(exclude,glob)**/*.snap' ':(exclude,glob)**/*.lock' ':(exclude,glob)**/package-lock.json' \
    ':(exclude,glob)**/pnpm-lock.yaml' ':(exclude,glob)**/Package.resolved' |
    awk '/^diff /{ body = 0; next } /^@@/{ body = 1; next } body && /^[+-].*[^[:space:]]/ && !/^[+-][[:space:]]*$/{ n++ } END { print n + 0 }'
}
empty=$(git hash-object -t tree /dev/null)
head=$(git rev-parse -q --verify HEAD || echo "$empty")
# Nothing staged beyond HEAD: the last commit is being amended, and what it changed is what counts.
if git diff --cached --quiet "$head" --; then head=$(git rev-parse -q --verify HEAD^ || echo "$empty"); fi
lines=$(changed "$head")

if [ "$lines" -le 20 ]; then
  reason=$(printf %s "${COMMITLORE_NO_RECORD:-}" | tr -d '[:space:]')
  [ "${#reason}" -lt 10 ] || exit 0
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
