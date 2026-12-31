#!/bin/sh
# git's commit-msg hook in a project's checkout: in a session ACP runs, no commit skips CommitLore. One that changes source
# carries a record, any other a record or a reason.
#
# `cto create` puts it into the checkout it cloned (src/project/commit-gate.ts), and CommitLore's own commit-msg hook calls it
# first, as commit-msg.commitlore-chained. The record is in the message by then: CommitLore's prepare-commit-msg hook writes it
# in. git calls it for every commit, whoever makes it: Claude, a subagent, Codex, a script.
#
# A record is asked of source: over 20 lines added or taken away, blank ones not counted, tests, documents and lock files left
# out. Of anything smaller COMMITLORE_NO_RECORD="<why the diff says it all>" will do: a record nobody needs is worse than none.
# A merge, a cherry-pick and a revert carry the records of the commits they bring, and what a rebase moves never comes here.
# Only a session with ACP_PROJECT_ID (every CTO ACP starts, and all it starts) is asked: a person's own commits are theirs.
set -u
[ -n "${ACP_PROJECT_ID:-}" ] || exit 0
dir=$(git rev-parse --git-dir) || exit 0
for state in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD; do [ -e "$dir/$state" ] && exit 0; done
# A record is a trailer with something said: in the paragraphs of trailers that end the message, not in its subject or its prose.
awk '
  /^#/ { next }
  /^[[:space:]]*$/ { if (lines) end_of_paragraph(); next }
  { lines++; if ($0 ~ /^[A-Za-z][A-Za-z-]*:/) { key = $0 ~ /^(Limit|Ruled-out|Warn):/; value = $0; sub(/^[^:]*:/, "", value) }
    else if ($0 ~ /^[[:space:]]/ && lines > 1) value = $0
    else prose = 1
    if (key && value ~ /[^[:space:]]/) said = 1 }
  function end_of_paragraph() { paragraphs++; record = paragraphs > 1 && !prose && (said || record); lines = prose = said = key = 0 }
  END { if (lines) end_of_paragraph(); exit !record }' "$1" && exit 0

empty=$(git hash-object -t tree /dev/null)
changed() { # <commit> : the lines of source that differ between it and what is staged, whatever .gitattributes says of showing them
  GIT_ATTR_SOURCE=$empty git diff --cached -M -U0 --no-color --no-ext-diff "$1" -- . \
    ':(exclude,glob)**/test/**' ':(exclude,glob)**/tests/**' ':(exclude,glob)**/__tests__/**' ':(exclude,glob)**/fixtures/**' \
    ':(exclude,glob)**/docs/**' ':(exclude,glob)**/*[._-]test.*' ':(exclude,glob)**/*[._-]spec.*' ':(exclude,glob)**/*.md' \
    ':(exclude,glob)**/*.txt' ':(exclude,glob)**/*.snap' ':(exclude,glob)**/*.lock' ':(exclude,glob)**/package-lock.json' \
    ':(exclude,glob)**/pnpm-lock.yaml' ':(exclude,glob)**/Package.resolved' |
    awk '/^diff /{ body = 0; next } /^@@/{ body = 1; next } body && /^[+-].*[^[:space:]]/ && !/^[+-][[:space:]]*$/{ n++ } END { print n + 0 }'
}
head=$(git rev-parse -q --verify HEAD || echo "$empty")
amends() { # the git above this hook was told so; in a sandbox without ps, something staged beyond HEAD says so
  at=$PPID
  for _ in 1 2 3 4; do
    said=$(ps -o ppid=,args= -p "$at" 2>/dev/null) || { ! git diff --cached --quiet HEAD --; return; }
    case $said in *git*commit*--amend*) return 0 ;; *git*commit*-*) case $said in *commit-msg*) ;; *) return 1 ;; esac ;; esac
    at=$(echo "$said" | awk '{ print $1; exit }')
  done
  return 1
}
# An amended commit keeps its author's time, and what counts is what the whole of it changes. A commit made within the same
# second as the one before has that time too.
if [ "${GIT_AUTHOR_DATE%% *}" = "$(git log -1 --format=@%at 2>/dev/null)" ] && amends; then head=$(git rev-parse -q --verify HEAD^ || echo "$empty"); fi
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
