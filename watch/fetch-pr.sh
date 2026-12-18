#!/bin/sh
# usage: fetch-pr.sh <repo> <pr-number> <full-head-sha> [branch]
# Read-only fetch of a juddpickett PR head into /workspace/uploads/<repo>-<shortsha>/ using GITHUB_READ_TOKEN via GIT_ASKPASS.
# The token is never written, echoed, or put in a URL or git config.
set -eu
repo="$1"; pr="$2"; sha="$3"; branch="${4:-pr/$pr}"
case "$repo" in *[!a-zA-Z0-9._-]*) echo "bad repo" >&2; exit 2;; esac
[ -n "${GITHUB_READ_TOKEN:-}" ] || { echo "GITHUB_READ_TOKEN not set" >&2; exit 3; }
# Defaults are the gitguy computer. GITGUY_* is only for a scratch test; the routines never set them.
ROOT="${GITGUY_ROOT:-/workspace/gitguy}"
UPLOADS="${GITGUY_UPLOADS:-/workspace/uploads}"
# The helper sits next to this script in the repo (watch/work/) and, once installed, at $ROOT/work/.
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
FMT="$SCRIPT_DIR/work/fmt-tree-shas.py"
if [ ! -f "$FMT" ]; then FMT="$ROOT/work/fmt-tree-shas.py"; fi
[ -f "$FMT" ] || { echo "fmt-tree-shas.py not found next to fetch-pr.sh or in $ROOT/work" >&2; exit 2; }
short=$(printf %s "$sha" | cut -c1-7)
gitdir="${GITGUY_GIT_CACHE:-$UPLOADS/git-cache}/$repo.git"
out="$UPLOADS/$repo-$short"
mkdir -p "$(dirname "$gitdir")"
[ -d "$gitdir" ] || git -c core.hooksPath=/dev/null init -q --bare "$gitdir"
export GIT_ASKPASS="${GIT_ASKPASS:-$ROOT/git-askpass.sh}" GIT_TERMINAL_PROMPT=0
git --git-dir="$gitdir" -c credential.helper= -c core.hooksPath=/dev/null fetch -q --no-tags "https://github.com/juddpickett/$repo.git" "+refs/pull/$pr/head:refs/pr/$pr" "+refs/heads/main:refs/heads/main"
got=$(git --git-dir="$gitdir" rev-parse "refs/pr/$pr")
if [ "$got" != "$sha" ]; then echo "HEAD MOVED $got" >&2; exit 4; fi
tree=$(git --git-dir="$gitdir" rev-parse "$sha^{tree}")
rm -rf "$out"; mkdir -p "$out"
git --git-dir="$gitdir" archive "$sha" | tar -x -C "$out"
git --git-dir="$gitdir" ls-tree -r "$sha" > "$out/TREE-SHAS.txt"
# verify every blob on disk
bad=0
while read -r mode type blob path; do
  [ "$type" = blob ] || continue
  [ "$mode" = 120000 ] && continue
  h=$(git hash-object "$out/$path") || h=x
  [ "$h" = "$blob" ] || { echo "MISMATCH $path" >&2; bad=$((bad+1)); }
done < "$out/TREE-SHAS.txt"
n=$(grep -c ' blob ' "$out/TREE-SHAS.txt" || true)
python3 "$FMT" "$out" "$repo" "$sha" "$tree" "$pr" "$branch" >/dev/null
echo "repo=$repo pr=$pr sha=$sha tree=$tree snapshot=$out blobs=$n mismatches=$bad gitdir=$gitdir"
[ "$bad" -eq 0 ]
