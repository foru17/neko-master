#!/usr/bin/env bash
set -euo pipefail

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

command -v gitleaks >/dev/null 2>&1 || fail "gitleaks is required for this test"
root=$(cd "$(dirname "$0")/.." && pwd)
repo=$(mktemp -d "$root/.secret-hook.XXXXXX")
trap 'rm -rf "$repo"' EXIT
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY
cd "$repo"
git init -q
mkdir -p .git/hooks
cp "$root/.husky/pre-commit" .git/hooks/pre-commit
chmod +x .git/hooks/pre-commit

node -e '
  const { randomInt } = require("node:crypto");
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const suffix = Array.from({ length: 36 }, () => chars[randomInt(chars.length)]).join("");
  console.log("gh" + "p_" + suffix);
' > fixture.txt
git add -- fixture.txt
if .git/hooks/pre-commit >/dev/null 2>&1; then
  fail "staged fake GitHub token was accepted"
fi
echo "PASS: staged fake GitHub token rejected"

git rm -q --cached -- fixture.txt
echo "ordinary text" > clean.txt
git add -- clean.txt
.git/hooks/pre-commit >/dev/null 2>&1 || fail "clean staged file was rejected"
echo "PASS: clean staged file accepted"
