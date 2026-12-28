#!/usr/bin/env bash
# Builds the website and pushes it to the branch gh-pages of origin, which
# GitHub Pages serves. The branch has one commit and no history, so the push
# replaces what was there. Needs web/pkg of the same commit
# (scripts/build-wasm.sh).
#
# Usage: scripts/publish-site.sh [remote]
set -euo pipefail
cd "$(dirname "$0")/.."
remote="${1:-origin}"

if [ -n "$(git status --porcelain)" ]; then
  echo "publish-site: commit or remove these first, so that the site is what a commit has:" >&2
  git status --short >&2
  exit 1
fi

newer="$(find crates/treapwriter-core/src crates/treapwriter-wasm/src Cargo.lock -newer web/pkg/treapwriter_wasm_bg.wasm -print -quit)"
if [ -n "$newer" ]; then
  echo "publish-site: $newer is newer than web/pkg, run scripts/build-wasm.sh first" >&2
  exit 1
fi

node scripts/build-site.mjs dist-site

# The commit is made with an index of its own, beside the repository's, and
# touches neither the branch nor the files that are checked out.
index="$(mktemp -d)"
trap 'rm -rf "$index"' EXIT
export GIT_INDEX_FILE="$index/index"
git --work-tree=dist-site add --all --force .
commit="$(git commit-tree "$(git write-tree)" -m "site: built from $(git rev-parse --short HEAD)")"
unset GIT_INDEX_FILE

git push --force "$remote" "$commit:refs/heads/gh-pages"
