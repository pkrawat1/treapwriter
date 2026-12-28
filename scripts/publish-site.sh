#!/usr/bin/env bash
# Builds the website and pushes it to the branch gh-pages of origin, which
# GitHub Pages serves. The branch has one commit and no history, so the push
# replaces what was there. Needs web/pkg of the same commit
# (scripts/build-wasm.sh), and that commit as the remote's main, since the
# pages link to the files there.
#
# Usage: scripts/publish-site.sh [remote]
set -euo pipefail
cd "$(dirname "$0")/.."
remote="${1:-origin}"

stop() {
  echo "publish-site: $1" >&2
  exit 1
}

# What is asked and what is pushed to are the same place, also when the remote
# has an address of its own for pushes.
url="$(git remote get-url --push "$remote" 2>/dev/null || echo "$remote")"
at() { git ls-remote "$url" "refs/heads/$1" | cut -f1; }

changed="$(git status --porcelain --untracked-files=normal)"
[ -z "$changed" ] || stop "commit or remove these first, so that the site is what a commit has:
$changed"

head="$(git rev-parse HEAD)"
main="$(at main)"
[ "$main" = "$head" ] || stop "main of $url is ${main:-not there} and this is $head, push main or check it out first"

[ -f web/pkg/treapwriter_wasm_bg.wasm ] || stop "web/pkg is missing, run scripts/build-wasm.sh first"
newer="$(find crates/treapwriter-core crates/treapwriter-wasm/src crates/treapwriter-wasm/Cargo.toml Cargo.toml Cargo.lock scripts/build-wasm.sh -type f -newer web/pkg/treapwriter_wasm_bg.wasm -print -quit)"
[ -z "$newer" ] || stop "$newer is newer than web/pkg, run scripts/build-wasm.sh first"

# Only a branch that this script made is replaced.
old="$(at gh-pages)"
if [ -n "$old" ]; then
  git fetch --quiet --no-tags --no-write-fetch-head "$url" refs/heads/gh-pages
  case "$(git log -1 --format=%s "$old")" in
    'site: built from '*) ;;
    *) stop "gh-pages of $url has something that is not from here, $old" ;;
  esac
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

echo "publish-site: $(git ls-tree -r --name-only "$commit" | wc -l | tr -d ' ') files to gh-pages of $url"
git push --no-follow-tags --force-with-lease="refs/heads/gh-pages:$old" "$url" "$commit:refs/heads/gh-pages"
