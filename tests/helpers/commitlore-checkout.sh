set -eu
d=$(mktemp -d "$PWD/project.XXXXXX")
trap 'chmod -R u+w "$d"; rm -rf "$d"' EXIT
export HOME="$d" ACP_STATE_DIR="$d/state" PATH="$d/bin:$(dirname "$(command -v node)"):/usr/bin:/bin"
export GIT_CONFIG_GLOBAL="$d/gitconfig" GIT_CONFIG_NOSYSTEM=1
unset ACP_PROJECT_ID COMMITLORE_NO_RECORD ACP_WORK_PROJECT
mkdir "$d/bin" "$d/state"
node --import tsx --input-type=module -e '
import { Db } from "./src/db/database.ts"
import { seedCeo } from "./tests/helpers/ceo-in-ledger.ts"
const db = new Db(process.env.ACP_STATE_DIR + "/state.sqlite")
seedCeo(db, "c".repeat(64))
db.close()'
printf 'name: app\nowner: org\nvisibility: private\ndescription: Example\n' > "$d/project.yaml"
cat > "$d/bin/gh" <<'EOF'
#!/bin/sh
if [ "$1" = api ]; then echo '{"full_name":"org/app"}'; exit; fi
git init -q -b main "$4" && git -C "$4" remote add origin https://github.com/org/app.git
EOF
cat > "$d/bin/commitlore" <<'EOF'
#!/bin/sh
set -eu
h=$(git rev-parse --git-path hooks)
mkdir -p "$h"
# As CommitLore does: a commit-msg hook that is there is kept and called.
if [ -e "$h/commit-msg" ] && ! grep -q commitlore:commit-msg "$h/commit-msg"; then mv "$h/commit-msg" "$h/commit-msg.commitlore-chained"; fi
printf '#!/bin/sh\n# commitlore:commit-msg:v1\nx=${0%%/*}/commit-msg.commitlore-chained\nif [ -x "$x" ]; then "$x" "$@"; fi\n' > "$h/commit-msg"
printf '#!/bin/sh\n' > "$h/prepare-commit-msg"
chmod +x "$h/commit-msg" "$h/prepare-commit-msg"
if [ -f "$HOME/readonly" ]; then chmod a-w "$h"; fi
EOF
printf '#!/bin/sh\ntouch "$HOME/registered"\nexit 1\n' > "$d/bin/admit"
chmod +x "$d/bin/"*
export ACP_COMMITLORE_BINARY="$d/bin/commitlore" ACP_BUZZ_ADMISSION_COMMAND='["admit"]'
create_app() {
  rm -f "$d/registered"
  node --import tsx src/cli/agentctl.ts cto create "$d/project.yaml" || :
  test -f "$d/registered"
}
open_app() {
  cd "$d/projects/app"
  git config user.name Tester
  git config user.email test@example.org
  git commit -q --allow-empty -m base
  export ACP_PROJECT_ID=app
}
