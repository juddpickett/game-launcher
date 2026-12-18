#!/usr/bin/env bash
# build-latest.sh - rebuild the fixed "latest" TEST link: a Netlify DRAFT deploy (never production)
#   https://latest--game-launchpad-pickett.netlify.app   (site a746b999-aebf-466c-8a33-91bba2f83b9a, --alias latest)
#
# usage:  /workspace/gitguy/build-latest.sh [--force] [--dry-run] [--launcher main|newest]
#   (no args)           rebuild + deploy only if the source set changed since the last run
#   --force             deploy even if nothing changed
#   --dry-run           select, build and verify locally; do not deploy, do not touch state or log
#   --launcher main     (default) launcher = merged main. 'newest' = newest open launcher PR with a verified snapshot
#
# Per launcher game it picks the newest COMPLETE, hash-verified source:
#   1. newest open same-repo PR that is newer than current main, whose snapshot re-verifies against TREE-SHAS.txt.
#      A Vite PR with no committed publish folder (no site/) is built from source (npm run build -- --base=./).
#      If that open PR cannot be verified or built, the run stops. It does not silently keep the older main.
#   2. else its merged main: saved files whose tree equals the merge tree (the PR snapshot, or an uploads folder
#      such as /workspace/uploads/<repo>-<sha>, even when the preview build failed and state has no tree_snapshot),
#      else a clean arcade-src clone whose HEAD matches that newest merge. Clones are NOT refreshed here.
#   Recency uses merge ancestry (base_sha), then merged_at, then PR number. A missing merged_at must not make an
#   earlier PR win. Closed, merged, superseded, or older PRs never block a verified main.
#   The run stops before any deploy if a launcher game is skipped, missing from the built site, or has neither a
#   version nor a commit to show. The existing latest alias is left as it is, and the output names the game and why.
#   merge_tree and merge_tree_sha are both read. Snapshots and the launcher repo are never edited. In the
# built games.json copy only: testUrl/testBuild/testDate point at this deploy (PR version + short SHA on the test
# card); a card with no path gets one; a served game with no card gets a generated card (name/version from the
# game's files, else a name from the slug). A real card on launcher main wins. arcade.json in the build gets rows
# for games it lacks. Generated cards are marked auto_card in the manifest.
# No secrets here: the netlify CLI is already logged in. Nothing here ever passes --prod or --prod-if-unlocked.
set -Eeuo pipefail

SITE_ID="a746b999-aebf-466c-8a33-91bba2f83b9a"
ALIAS="latest"
URL="https://latest--game-launchpad-pickett.netlify.app"
# Defaults are the gitguy computer. GITGUY_* is only so a scratch copy can be tested; the routines never set them.
ROOT="${GITGUY_ROOT:-/workspace/gitguy}"
LOGDIR="${GITGUY_LOGDIR:-/workspace/bot-logs/personal/gitguy}"
BUILD_LATEST_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
export SITE_ID ALIAS URL ROOT BUILD_LATEST_DIR
export WORK="$ROOT/work/latest"
export STATE="$ROOT/state.json"
export MANIFEST="$ROOT/latest-manifest.json"
export LOGFILE="$LOGDIR/$(TZ=America/New_York date +%Y-%m).md"
export ARCADE_SRC="${GITGUY_ARCADE_SRC:-/workspace/arcade-src}"
export UPLOADS="${GITGUY_UPLOADS:-/workspace/uploads}"
export NODE_MODULES_SRC="$ROOT/work/game-launcher-main-b650615/node_modules"

FORCE=0; DRY=0; LAUNCHER_MODE=main
die() { echo "build-latest: FAILED: $*" >&2; exit 1; }
for a in "$@"; do case "$a" in *--prod*) die "refusing argument '$a': this script only makes drafts";; esac; done
while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=1;;
    --dry-run) DRY=1;;
    --launcher) shift; LAUNCHER_MODE="${1:-}"; case "$LAUNCHER_MODE" in main|newest) ;; *) die "--launcher takes main or newest";; esac;;
    -h|--help) sed -n 2,21p "$0"; exit 0;;
    *) die "unknown argument '$1'";;
  esac; shift
done
export FORCE DRY LAUNCHER_MODE
trap 'rc=$?; echo "build-latest: FAILED (exit $rc) near line $LINENO" >&2' ERR

command -v node >/dev/null || die "node not found"
command -v python3 >/dev/null || die "python3 not found"
command -v netlify >/dev/null || die "netlify CLI not found"
[ -f "$STATE" ] || die "$STATE missing"
[ -f "$BUILD_LATEST_DIR/snapshot_lib.py" ] || die "snapshot_lib.py missing next to build-latest.sh"
mkdir -p "$ROOT/work"
exec 9>"$ROOT/.build-latest.lock"
flock -w 180 9 || die "another build-latest run held the lock for over 180s"

read -r -d '' PYCODE <<'PY' || true
import json, os, sys, subprocess, hashlib, re, shutil, datetime, tempfile, copy

E = os.environ
sys.path.insert(0, E.get("BUILD_LATEST_DIR") or "")
from snapshot_lib import verify_saved_against_merge_tree, saved_snapshot_dirs, block_reasons
SITE_ID, ALIAS, URL, ROOT, WORK, STATE = E["SITE_ID"], E["ALIAS"], E["URL"], E["ROOT"], E["WORK"], E["STATE"]

# untrusted game code (vite builds of PR heads) runs with an allowlisted env and a fresh empty HOME
SANDBOX_HOMES = []
def new_sandbox_home():
    h = tempfile.mkdtemp(prefix="gitguy-latest-home-")
    for sub in (".config", os.path.join(".local", "share"), ".npm", "tmp"):
        os.makedirs(os.path.join(h, sub), exist_ok=True)
    SANDBOX_HOMES.append(h)
    return h
def pr_sandbox_env(tmp_home):
    env = {"PATH": E.get("PATH") or "/usr/local/bin:/usr/bin:/bin", "CI": "1", "HOME": tmp_home,
           "XDG_CONFIG_HOME": os.path.join(tmp_home, ".config"), "XDG_DATA_HOME": os.path.join(tmp_home, ".local", "share"),
           "XDG_CACHE_HOME": os.path.join(tmp_home, ".cache"), "NPM_CONFIG_CACHE": os.path.join(tmp_home, ".npm"),
           "npm_config_cache": os.path.join(tmp_home, ".npm"), "TMPDIR": os.path.join(tmp_home, "tmp"),
           "npm_config_audit": "false", "npm_config_fund": "false"}
    for k in ("LANG", "LC_ALL", "TZ", "TERM"):
        if E.get(k): env[k] = E[k]
    return env
import atexit
atexit.register(lambda: [shutil.rmtree(h, ignore_errors=True) for h in SANDBOX_HOMES])
MANIFEST, LOGFILE, ARCADE_SRC = E["MANIFEST"], E["LOGFILE"], E["ARCADE_SRC"]
LAUNCHER_MODE = E.get("LAUNCHER_MODE", "main")
TRAINING_EXCLUDE = lambda repo, rd: repo.endswith("-training") or str(rd.get("deploy", "")).startswith("none")
LAUNCHER_REPO = "game-launcher"

def die(msg):
    line = "build-latest: FAILED: " + msg
    print(line, file=sys.stderr)
    print(line)
    sys.exit(1)

def now_et():
    return subprocess.run(["date", "+%Y-%m-%d %H:%M"], env={**E, "TZ": "America/New_York"}, capture_output=True, text=True).stdout.strip()

def now_iso_et():
    return subprocess.run(["date", "+%Y-%m-%dT%H:%M:%S%:z"], env={**E, "TZ": "America/New_York"}, capture_output=True, text=True).stdout.strip()

def jload(p):
    with open(p) as f: return json.load(f)

def git(*a, cwd=None):
    r = subprocess.run(["git", *a], cwd=cwd, capture_output=True, text=True)
    return r.returncode, r.stdout.strip()

def blob_sha(path):
    r = subprocess.run(["git", "hash-object", "--no-filters", path], capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else None

def first_git_sha(value):
    """First 40-hex token in a header value, ignoring trailing notes."""
    if not value: return None
    m = re.search(r"\b([0-9a-f]{40})\b", str(value), re.I)
    return m.group(1).lower() if m else None

def read_snapshot(snapdir):
    """Return (header dict, rows list of (path, sha, size, status)) from TREE-SHAS.txt."""
    p = os.path.join(snapdir, "TREE-SHAS.txt")
    if not os.path.isfile(p): return None, None
    hdr, rows, intable = {}, [], False
    for line in open(p, encoding="utf-8", errors="replace").read().split("\n"):
        parts = line.split("\t")
        if line.startswith("path\texpected_blob_sha"): intable = True; continue
        # some snapshots omit the table header; a 4-column sha row is still a file list
        if (intable or (len(parts) >= 4 and first_git_sha(parts[1]) and parts[-1].strip() in ("MATCH", "FAIL", "MISSING", "SKIP"))) and not line.startswith("path\t"):
            if len(parts) >= 4 and first_git_sha(parts[1]):
                rows.append((parts[0], parts[1], parts[2], parts[3])); intable = True
            continue
        if not intable:
            m = re.match(r"([a-z ]+):\s*(.*)$", line)
            if m:
                k, v = m.group(1).strip(), m.group(2).strip()
                if "sha" in k or k in ("intended commit", "parent commit"):
                    hdr[k] = first_git_sha(v) or v
                else:
                    hdr[k] = v
    return hdr, rows

def write_tree_sha(snapdir, rows):
    """git write-tree for a snapshot (not a repo), using --no-filters blob shas. Never writes into the snapshot."""
    if not rows: return None
    with tempfile.TemporaryDirectory() as td:
        gitdir, index = os.path.join(td, "g"), os.path.join(td, "index")
        env = {**os.environ, "GIT_DIR": gitdir, "GIT_INDEX_FILE": index}
        r = subprocess.run(["git", "init", "--bare", "--quiet", gitdir], capture_output=True)
        if r.returncode != 0: return None
        for path, sha, size, status in rows:
            if path == "TREE-SHAS.txt" or not first_git_sha(sha): continue
            fp = os.path.join(snapdir, path)
            if not os.path.isfile(fp): continue
            mode = "100755" if os.access(fp, os.X_OK) else "100644"
            expect = first_git_sha(sha)
            r = subprocess.run(["git", "hash-object", "-w", "--no-filters", fp], env=env, capture_output=True, text=True)
            if r.returncode != 0 or first_git_sha(r.stdout) != expect: return None
            r = subprocess.run(["git", "update-index", "--add", "--cacheinfo", "%s,%s,%s" % (mode, expect, path)], env=env, capture_output=True)
            if r.returncode != 0: return None
        r = subprocess.run(["git", "write-tree"], env=env, capture_output=True, text=True)
        sha = (r.stdout or "").strip()
        return first_git_sha(sha) if r.returncode == 0 else None

def publish_prefixes(g):
    base = g.get("dir", "")
    if g.get("include"): return [os.path.join(base, i) for i in g["include"]]
    return [base]

def under(path, prefix):
    if prefix in ("", "."): return True
    prefix = prefix.rstrip("/")
    return path == prefix or path.startswith(prefix + "/")

def pretty_slug(slug):
    parts = []
    for p in (slug or "").replace("_", "-").split("-"):
        if not p: continue
        parts.append(p[0].upper() + p[1:] if p.isalpha() and len(p) > 1 else p)
    return " ".join(parts) or slug

def game_name_from_files(src_path, g):
    slug, repo = g.get("slug") or "", g.get("repo") or ""
    pub = (g.get("dir") or "").strip("/")
    html_paths = []
    if pub: html_paths.append(os.path.join(src_path, pub, "index.html"))
    html_paths += [os.path.join(src_path, p) for p in ("index.html", "site/index.html", "game/index.html")]
    seen = set()
    for hp in html_paths:
        if hp in seen or not os.path.isfile(hp): continue
        seen.add(hp)
        try: html = open(hp, encoding="utf-8", errors="replace").read(8000)
        except Exception: continue
        m = re.search(r"<title[^>]*>\s*([^<]+?)\s*</title>", html, re.I)
        if m:
            t = re.sub(r"\s+", " ", m.group(1)).strip()
            if t: return t
    pkg = os.path.join(src_path, "package.json")
    if os.path.isfile(pkg):
        try: d = jload(pkg)
        except Exception: d = {}
        for k in ("displayName", "title", "productName"):
            if isinstance(d.get(k), str) and d[k].strip(): return d[k].strip()
        n = d.get("name")
        if isinstance(n, str) and n.strip() and n.strip() not in (slug, repo) and " " in n.strip():
            return n.strip()
    arcade_name = (g.get("name") or "").strip()
    if arcade_name and arcade_name != slug: return arcade_name
    return pretty_slug(slug)

def find_card(games, slug):
    for x in games:
        if (x.get("path") or "").strip("/") == slug: return x
    for x in games:
        if x.get("id") == slug: return x
    return None

def verify_snapshot(snapdir, g, expect_head=None, expect_tree=None, whole=False):
    """Re-hash every file the build will copy. Returns (ok, reason)."""
    hdr, rows = read_snapshot(snapdir)
    if rows is None: return False, "snapshot or TREE-SHAS.txt missing"
    got_head = first_git_sha(hdr.get("intended commit")) or hdr.get("intended commit")
    if expect_head and got_head != expect_head: return False, "snapshot commit does not match state head"
    if expect_tree:
        got_tree = first_git_sha(hdr.get("git tree object sha") or hdr.get("intended git tree object sha"))
        if got_tree != expect_tree:
            computed = write_tree_sha(snapdir, rows)
            if computed != expect_tree:
                return False, "snapshot tree does not match state tree"
    prefixes = [""] if whole else publish_prefixes(g)
    rel = [r for r in rows if any(under(r[0], pf) for pf in prefixes)]
    if not rel: return False, "no files under " + ", ".join(prefixes or ["(root)"])
    bad = [r for r in rel if r[3] != "MATCH"]
    if bad: return False, "incomplete: %d of %d files under %s not verified (e.g. %s)" % (len(bad), len(rel), "/".join(prefixes) or "root", bad[0][0])
    for path, sha, size, _ in rel:
        fp = os.path.join(snapdir, path)
        if not os.path.isfile(fp): return False, "file missing on disk: " + path
        if blob_sha(fp) != sha: return False, "hash mismatch on disk: " + path
    return True, "%d files hash-verified" % len(rel)

def clone_info(repo):
    p = os.path.join(ARCADE_SRC, repo)
    if not os.path.isdir(os.path.join(p, ".git")): return None
    rc, head = git("rev-parse", "HEAD", cwd=p)
    rc2, dirty = git("status", "--porcelain", cwd=p)
    if rc or rc2: return None
    return {"path": p, "sha": head, "dirty": bool(dirty)}

def toml_scalar(text, key):
    """Read a TOML key: double or single quotes, unquoted, spacing, and # comments."""
    m = re.search(r"^\s*" + re.escape(key) + r"\s*=\s*(?:\"([^\"]*)\"|'([^']*)'|([^#\n]+?))\s*(?:#.*)?$", text, re.M)
    if not m: return None
    v = m.group(1) if m.group(1) is not None else (m.group(2) if m.group(2) is not None else m.group(3))
    return (v or "").strip()

def toml_section(text, name):
    m = re.search(r"(?ims)^\s*\[" + re.escape(name) + r"\]\s*$([\s\S]*?)(?=^\s*\[|\Z)", text)
    return m.group(1) if m else None

def toml_publish(srcdir):
    p = os.path.join(srcdir, "netlify.toml")
    if not os.path.isfile(p): return None, None
    txt = open(p, encoding="utf-8", errors="replace").read()
    section = toml_section(txt, "build") or txt
    return toml_scalar(section, "publish"), toml_scalar(section, "command")

def resolve_publish_dir(srcdir, declared):
    """Use the declared publish path (quotes already stripped; may be a subpath), else common folders or root index.html."""
    if declared is not None:
        rel = declared.strip().replace("\\", "/").strip("/")
        base = os.path.join(srcdir, rel) if rel else srcdir
        if os.path.isdir(base) or os.path.isfile(os.path.join(base, "index.html")):
            return rel
    for folder in ("game", "site", "dist", "public"):
        if os.path.isfile(os.path.join(srcdir, folder, "index.html")):
            return folder
    if os.path.isfile(os.path.join(srcdir, "index.html")):
        return ""
    return None

def prs_of(rd): return rd.get("prs") or []

def merge_sha_of(p):
    return first_git_sha(p.get("merge_sha") or p.get("merged_sha"))

def merge_tree_of(p):
    return first_git_sha(p.get("merge_tree_sha") or p.get("merge_tree"))

def is_open_pr(p):
    """Same-repo PR that is still a candidate: not merged, closed, or superseded."""
    return (not p.get("merged") and not p.get("closed") and not p.get("superseded")
            and bool(p.get("tree_snapshot")))

def merged_prs(rd):
    return [p for p in prs_of(rd) if p.get("merged") and merge_sha_of(p)]

def merge_parent(p, by_sha, by_ref):
    """Earlier merge this one was based on, via base_sha or a named head_ref."""
    base = first_git_sha(p.get("base_sha"))
    parent = by_sha.get(base) if base else None
    if parent is None:
        base_ref = (p.get("base") or "").strip()
        if base_ref and base_ref not in ("main", "master", "trunk"):
            parent = by_ref.get(base_ref)
    if parent is p:
        return None
    return parent

def merge_index(merged):
    by_sha, by_ref = {}, {}
    for p in merged:
        for s in (merge_sha_of(p), first_git_sha(p.get("head_sha"))):
            if s and s not in by_sha:
                by_sha[s] = p
        ref = (p.get("head_ref") or "").strip()
        if ref and ref not in by_ref:
            by_ref[ref] = p
    return by_sha, by_ref

def merge_depth(p, by_sha, by_ref, seen=None):
    """How many recorded merges sit under this one, via base_sha or head_ref."""
    seen = seen if seen is not None else set()
    ident = id(p)
    if ident in seen:
        return 0
    seen.add(ident)
    parent = merge_parent(p, by_sha, by_ref)
    if parent is not None:
        return 1 + merge_depth(parent, by_sha, by_ref, seen)
    return 0

def merge_effective_time(p, by_sha, by_ref, memo, seen=None):
    """Own merged_at, or the latest timestamp among ancestors. A child with no
    merged_at still outranks a dated ancestor via depth; a later dated PR,
    even if unlinked, outranks an earlier inherited time."""
    ident = id(p)
    if ident in memo:
        return memo[ident]
    seen = seen if seen is not None else set()
    if ident in seen:
        return p.get("merged_at") or ""
    seen.add(ident)
    t = p.get("merged_at") or ""
    parent = merge_parent(p, by_sha, by_ref)
    if parent is not None:
        pt = merge_effective_time(parent, by_sha, by_ref, memo, seen)
        if pt > t:
            t = pt
    memo[ident] = t
    return t

def merge_sort_key(p, by_sha=None, by_ref=None, time_memo=None):
    """Newest merge first. Missing merged_at must not rank an earlier PR above a later one.
    Prefer inherited/own merge time, then ancestry depth, then PR number."""
    depth = merge_depth(p, by_sha, by_ref or {}) if by_sha is not None else 0
    if time_memo is not None and by_sha is not None:
        when = merge_effective_time(p, by_sha, by_ref or {}, time_memo)
    else:
        when = p.get("merged_at") or ""
    return (when, depth, p.get("number") or 0)

def newest_merge_of(rd):
    merged = merged_prs(rd)
    if not merged:
        return None
    by_sha, by_ref = merge_index(merged)
    memo = {}
    return sorted(merged, key=lambda p: merge_sort_key(p, by_sha, by_ref, memo), reverse=True)[0]

def open_pr_newer_than_main(p, newest_merge):
    """Use an open PR only if it is newer than current main. A stale lower-numbered
    PR must never block a verified main, even if state still lists it as open."""
    if not newest_merge:
        return True
    pnum = p.get("number") or 0
    mnum = newest_merge.get("number") or 0
    pbase = first_git_sha(p.get("base_sha"))
    main_tip = merge_sha_of(newest_merge)
    if pbase and main_tip and pbase == main_tip:
        return True
    if pnum <= mnum:
        return False
    return True

def open_recency_key(p):
    return (p.get("preview_built_at") or p.get("updated_at") or "", p.get("number") or 0)

def snapshot_matches_merge_tree(p):
    mt = merge_tree_of(p)
    tt = first_git_sha(p.get("tree_sha") or p.get("real_tree_sha"))
    return bool(mt and tt and mt == tt)

def is_vite_game(path):
    pj = os.path.join(path, "package.json")
    if not os.path.isfile(pj): return False
    try: pk = jload(pj)
    except Exception: return False
    b = str((pk.get("scripts") or {}).get("build") or "")
    deps = {**(pk.get("dependencies") or {}), **(pk.get("devDependencies") or {})}
    return "vite" in deps and re.search(r"(^|[\s&|;])vite(\s|$)", b) is not None

def open_pr_source(p, g):
    """The open PR's files, or a Vite source tree that has no committed publish folder."""
    snap = p.get("tree_snapshot")
    head = p.get("head_sha") or None
    tree = p.get("tree_sha") or None
    ok, why = verify_snapshot(snap, g, head, tree)
    if ok:
        return {"kind": "pr", "pr": p["number"], "sha": head or "", "path": snap,
                "how": "open PR #%d snapshot (%s)" % (p["number"], why)}, None
    if snap and is_vite_game(snap):
        ok2, why2 = verify_snapshot(snap, g, head, tree, whole=True)
        if ok2:
            return {"kind": "pr", "pr": p["number"], "sha": head or "", "path": snap,
                    "how": "open PR #%d vite source, no committed publish folder (%s)" % (p["number"], why2)}, None
        return None, why2
    return None, why or "snapshot not verified"

def saved_main_source(repo, rd, g, newest_merge):
    """Merged files on disk whose tree equals the merge, even if state never stored the snapshot.

    Covers a preview that failed before tree_snapshot was written: fetch still left
    /workspace/uploads/<repo>-<sha>, and that folder's tree can match the merge.
    """
    if not newest_merge:
        return None
    mt = merge_tree_of(newest_merge)
    if not mt:
        return None
    cands = []
    ms = rd.get("main_source") if isinstance(rd.get("main_source"), dict) else None
    if ms and ms.get("snapshot"):
        cands.append(ms["snapshot"])
    if newest_merge.get("tree_snapshot"):
        cands.append(newest_merge["tree_snapshot"])
    cands.extend(saved_snapshot_dirs(E.get("UPLOADS") or "/workspace/uploads", repo))
    seen = set()
    for snap in cands:
        if not snap or snap in seen:
            continue
        seen.add(snap)
        ok, why, head, tree = verify_saved_against_merge_tree(snap, mt)
        if not ok:
            continue
        vok, vwhy = verify_snapshot(snap, g, None, tree)
        how_tail = why
        if not vok and is_vite_game(snap):
            vok, vwhy = verify_snapshot(snap, g, None, tree, whole=True)
            how_tail = "vite source; " + vwhy
        if not vok:
            continue
        return {"kind": "main", "pr": None, "sha": merge_sha_of(newest_merge) or "", "path": snap,
                "from_pr": newest_merge.get("number"),
                "how": "main at merge of PR #%s (saved files match merge tree; %s)" % (newest_merge.get("number"), how_tail)}
    return None

def pick_source(repo, rd, g, skipped, notes):
    """Return a source dict or None (and append to skipped)."""
    slug = g["slug"]
    newest_merge = newest_merge_of(rd)
    openprs = [p for p in prs_of(rd) if is_open_pr(p) and open_pr_newer_than_main(p, newest_merge)]
    openprs = sorted(openprs, key=open_recency_key, reverse=True)
    why_not = []
    if openprs:
        # The newest open PR is the one the test launcher must ship. If it cannot be
        # built, stop. Do not quietly keep an older PR or main.
        src, why = open_pr_source(openprs[0], g)
        if src:
            return src
        skipped.append({"slug": slug, "repo": repo, "reason": "open PR #%d cannot be built: %s" % (openprs[0]["number"], why)})
        return None
    if newest_merge and newest_merge.get("tree_snapshot") and snapshot_matches_merge_tree(newest_merge):
        ok, why = verify_snapshot(newest_merge["tree_snapshot"], g, newest_merge.get("head_sha"), newest_merge.get("tree_sha"))
        if ok:
            return {"kind": "main", "pr": None, "sha": merge_sha_of(newest_merge), "path": newest_merge["tree_snapshot"], "from_pr": newest_merge["number"],
                    "how": "main at merge of PR #%d (snapshot tree equals merge tree; %s)" % (newest_merge["number"], why)}
        why_not.append("merged PR #%d snapshot: %s" % (newest_merge["number"], why))
    saved = saved_main_source(repo, rd, g, newest_merge)
    if saved:
        return saved
    c = clone_info(repo)
    newest_sha = merge_sha_of(newest_merge) if newest_merge else None
    if c and not c["dirty"]:
        if newest_sha and c["sha"] != newest_sha:
            why_not.append("local clone %s is at %s but state's newest merge is %s" % (repo, c["sha"][:7], newest_sha[:7]))
        else:
            ok = all(os.path.exists(os.path.join(c["path"], pf)) for pf in publish_prefixes(g))
            if ok:
                return {"kind": "main", "pr": None, "sha": c["sha"], "path": c["path"], "how": "main from clean local clone (not refreshed by this script)"}
            why_not.append("local clone is missing the publish folder")
    elif c and c["dirty"]:
        why_not.append("local clone has uncommitted changes")
    else:
        why_not.append("no local clone and no verified merged snapshot")
    skipped.append({"slug": slug, "repo": repo, "reason": "; ".join(why_not)})
    return None

def versions_of(srcdir, g, outsite):
    return None

def stage_build():
    state = jload(STATE)
    launcher_rd = state["repos"].get(LAUNCHER_REPO) or die("game-launcher not in state.json")
    skipped, needs_entry, info = [], [], []

    # ---- launcher source ----
    lsrc = None
    lprs = prs_of(launcher_rd)
    lg = {"slug": "launcher", "dir": ""}
    if LAUNCHER_MODE == "newest":
        l_newest = newest_merge_of(launcher_rd)
        for p in sorted([p for p in lprs if is_open_pr(p) and open_pr_newer_than_main(p, l_newest)], key=open_recency_key, reverse=True):
            ok, why = verify_snapshot(p["tree_snapshot"], lg, p.get("head_sha"), p.get("tree_sha"), whole=True)
            if ok: lsrc = {"kind": "pr", "pr": p["number"], "sha": p["head_sha"], "path": p["tree_snapshot"], "how": "open launcher PR #%d snapshot (%s)" % (p["number"], why)}; break
            info.append("launcher PR #%d not usable: %s" % (p["number"], why))
    if not lsrc:
        p = newest_merge_of(launcher_rd)
        if p and p.get("tree_snapshot") and snapshot_matches_merge_tree(p):
            ok, why = verify_snapshot(p["tree_snapshot"], lg, p.get("head_sha"), p.get("tree_sha"), whole=True)
            if ok: lsrc = {"kind": "main", "pr": None, "sha": merge_sha_of(p), "path": p["tree_snapshot"], "from_pr": p["number"], "how": "launcher main at merge of PR #%d (snapshot tree equals merge tree; %s)" % (p["number"], why)}
            else: info.append("launcher merged PR #%d snapshot not usable: %s" % (p["number"], why))
    if not lsrc: die("no verified launcher source (need a snapshot whose tree equals the merge tree, or an open PR snapshot)")

    # ---- fresh work dir ----
    for d in ("launcher", "src", "build"):
        shutil.rmtree(os.path.join(WORK, d), ignore_errors=True)
    os.makedirs(WORK, exist_ok=True)
    ldir = os.path.join(WORK, "launcher")
    shutil.copytree(lsrc["path"], ldir, symlinks=True, ignore=shutil.ignore_patterns("TREE-SHAS.txt", ".git", "node_modules", "build", ".netlify"))
    if os.path.isdir(E["NODE_MODULES_SRC"]):
        os.symlink(E["NODE_MODULES_SRC"], os.path.join(ldir, "node_modules"))
        # the deploy runs from $WORK/build; its functions/edge functions resolve @netlify/blobs from the parent folder
        if not os.path.lexists(os.path.join(WORK, "node_modules")): os.symlink(E["NODE_MODULES_SRC"], os.path.join(WORK, "node_modules"))
    arc = jload(os.path.join(ldir, "arcade.json"))
    games_json = jload(os.path.join(ldir, "games.json"))
    lver = jload(os.path.join(ldir, "package.json")).get("version", "")
    launcher_paths = {(x.get("path") or "").strip("/"): x for x in games_json.get("games", [])}
    arc_by_repo = {g["repo"]: g for g in arc["games"]}

    # ---- which repos are launcher games ----
    repos = {}
    for repo, rd in state["repos"].items():
        if repo == LAUNCHER_REPO or TRAINING_EXCLUDE(repo, rd): continue
        if repo in arc_by_repo or rd.get("launcher"):
            repos[repo] = rd
        else:
            info.append("%s is not a launcher game (not in arcade.json, no launcher flag in state): ignored" % repo)

    chosen, entries = {}, []
    for repo, rd in repos.items():
        g = copy.deepcopy(arc_by_repo.get(repo))
        synth = False
        if g is None:
            synth = True
            slug = rd.get("slug") or repo
            g = {"slug": slug, "live": True, "name": rd.get("name") or slug, "repo": repo, "ref": "main", "dir": "", "rooms": False, "roomRe": "^[A-Z0-9]{5}$"}
            # the publish dir comes from the game's own netlify.toml in the newest repo source; try snapshots first
            probe = None
            for p in sorted(prs_of(rd), key=lambda p: -p["number"]):
                if p.get("tree_snapshot") and os.path.isdir(p["tree_snapshot"]): probe = p["tree_snapshot"]; break
            probe = probe or (clone_info(repo) or {}).get("path")
            if not probe:
                skipped.append({"slug": slug, "repo": repo, "reason": "no source yet"}); continue
            pub, cmd = toml_publish(probe)
            pub = resolve_publish_dir(probe, pub)
            if pub is None:
                skipped.append({"slug": slug, "repo": repo, "reason": "cannot determine the publish folder"}); continue
            if cmd and not re.match(r"^\s*(echo\b.*|true|:)?\s*$", cmd):
                skipped.append({"slug": slug, "repo": repo, "reason": "netlify.toml has a build command (%r); needs a real build" % cmd}); continue
            g["dir"] = pub.strip("/")
        src = pick_source(repo, rd, g, skipped, info)
        if not src: continue
        chosen[repo] = (g, src, synth)

    for g0 in arc["games"]:
        if g0["repo"] not in chosen and not any(s.get("repo") == g0["repo"] for s in skipped):
            skipped.append({"slug": g0["slug"], "repo": g0["repo"], "reason": "in arcade.json but no source was selected"})
    blocked = block_reasons(skipped, [])
    if blocked:
        die("refusing to deploy; latest alias unchanged. " + " | ".join(blocked))

    # ---- vite games: build a temp copy (never the snapshot or clone) and serve its dist/ ----
    # An open PR that fails this build stops the run. It is not replaced with main.
    vite_tmp_root = os.path.join(WORK, "vite-build")
    shutil.rmtree(vite_tmp_root, ignore_errors=True)
    vite_built = {}
    def vite_build(repo, src):
        key = (repo, src["path"])
        if key in vite_built: return vite_built[key]
        slug = chosen[repo][0]["slug"]
        base = os.path.join(vite_tmp_root, repo + "-" + ((src.get("sha") or "nosha")[:7]))
        cp = base + "-src"
        shutil.rmtree(base, ignore_errors=True); os.makedirs(base, exist_ok=True)
        shutil.copytree(src["path"], cp, symlinks=True, ignore=shutil.ignore_patterns("TREE-SHAS.txt", ".git", "node_modules", "dist", ".netlify"))
        inst = ["npm", "ci"] if os.path.isfile(os.path.join(cp, "package-lock.json")) else ["npm", "install"]
        env = pr_sandbox_env(new_sandbox_home())
        r1 = subprocess.run(inst + ["--no-audit", "--no-fund"], cwd=cp, capture_output=True, text=True, env=env, timeout=600)
        if r1.returncode != 0: die("%s: vite build: %s failed: %s; refusing to deploy, latest alias unchanged" % (slug, " ".join(inst), (r1.stderr or r1.stdout)[-500:]))
        r2 = subprocess.run(["npm", "run", "build", "--", "--base=./"], cwd=cp, capture_output=True, text=True, env=env, timeout=600)
        dist = os.path.join(cp, "dist")
        if r2.returncode != 0 or not os.path.isfile(os.path.join(dist, "index.html")):
            die("%s: vite build failed or produced no dist/index.html: %s; refusing to deploy, latest alias unchanged" % (slug, ((r2.stdout or "") + (r2.stderr or ""))[-500:]))
        # keep version/name readable for the manifest and the generated card (not copied into the site: package.json is skipped)
        if os.path.isfile(os.path.join(cp, "package.json")): shutil.copy2(os.path.join(cp, "package.json"), os.path.join(dist, "package.json"))
        # serve dist/ as the game's publish folder
        gdir = (chosen[repo][0].get("dir") or "").strip("/")
        if gdir:
            wrap = base + "-wrap"; os.makedirs(os.path.join(wrap, os.path.dirname(gdir)) or wrap, exist_ok=True)
            shutil.copytree(dist, os.path.join(wrap, gdir)); out = wrap
        else:
            out = dist
        vite_built[key] = out
        info.append("%s: vite game; built a temp copy (npm run build -- --base=./) and served dist/" % chosen[repo][0]["slug"])
        return out

    def attempt():
        shutil.rmtree(os.path.join(WORK, "src"), ignore_errors=True)
        shutil.rmtree(os.path.join(WORK, "build"), ignore_errors=True)
        os.makedirs(os.path.join(WORK, "src"))
        entries = []
        for repo, (g, src, synth) in chosen.items():
            link_path = src["path"]
            if is_vite_game(src["path"]):
                link_path = vite_build(repo, src)
            elif is_vite_game(os.path.join(src["path"], (g.get("dir") or "").strip("/"))) if (g.get("dir") or "").strip("/") else False:
                link_path = vite_build(repo, src)
            os.symlink(link_path, os.path.join(WORK, "src", repo))
            entries.append(g)
        a2 = copy.deepcopy(arc)
        a2["games"] = entries
        json.dump(a2, open(os.path.join(ldir, "arcade.json"), "w"), indent=2)
        r = subprocess.run(["node", "scripts/build-arcade.mjs", "--src", os.path.join(WORK, "src"), "--out", os.path.join(WORK, "build")], cwd=ldir, capture_output=True, text=True, env=pr_sandbox_env(new_sandbox_home()))
        return r
    for _ in range(4):
        r = attempt()
        if r.returncode == 0: break
        out = (r.stdout or "") + (r.stderr or "")
        open(os.path.join(WORK, "build-failure.log"), "a").write(out + "\n----\n")
        problems = (r.stderr or "").split("STOPPED", 1)[-1]
        switched = False
        # a new level/folder the arcade.json include list does not know yet: add it (build-time config only), if it exists in the source
        for repo, (g, src, synth) in list(chosen.items()):
            if not g.get("include"): continue
            for m in re.finditer(r"^\s*-?\s*" + re.escape(g["slug"]) + r": \S+ links to a missing file: (?:\.\./)+([\w.-]+)/", problems, re.M):
                name = m.group(1)
                if name not in g["include"] and os.path.isdir(os.path.join(src["path"], g.get("dir", ""), name)):
                    g["include"].append(name); switched = True
                    info.append("%s: added '%s' to the build's include list (new folder in the source; the launcher's arcade.json does not list it yet)" % (g["slug"], name))
        if switched: continue
        sys.stderr.write(out[-3000:] + "\n")
        snippet = " ".join((problems or "").strip().splitlines()[:4])[:400]
        die("refusing to deploy; latest alias unchanged. " + (snippet or "arcade build failed"))
    else:
        die("refusing to deploy; latest alias unchanged. Arcade build kept failing after include updates")
    sys.stdout.write("".join(l + "\n" for l in r.stdout.strip().split("\n") if l and not l.startswith("Draft (free)")) + "\n")

    site = os.path.join(WORK, "build", "site")
    # snapshot metadata never ships: drop any TREE-SHAS.txt the arcade copied into a game folder
    for dp, dn, fn in os.walk(site):
        if "TREE-SHAS.txt" in fn: os.remove(os.path.join(dp, "TREE-SHAS.txt"))
    built = jload(os.path.join(site, "arcade-build.json")) if os.path.isfile(os.path.join(site, "arcade-build.json")) else None
    vers = {}
    if built:
        items = built if isinstance(built, list) else (built.get("games") or [])
        for it in items:
            vers[it.get("slug")] = it.get("version") or ""
    by_slug = {}
    if isinstance(built, dict):
        by_slug = {it.get("slug"): it for it in (built.get("games") or []) if isinstance(it, dict)}
    elif isinstance(built, list):
        by_slug = {it.get("slug"): it for it in built if isinstance(it, dict)}
    # The page reads arcade-build.json. A handoff that is not a git checkout has no sha
    # until we write the commit we already verified. A game with neither stays a failed build.
    for repo, (g, src, synth) in chosen.items():
        it = by_slug.get(g["slug"])
        if not isinstance(it, dict):
            continue
        if not str(it.get("sha") or "").strip() and str(src.get("sha") or "").strip():
            it["sha"] = str(src["sha"]).strip()[:7]
        if not str(it.get("version") or "").strip():
            for cand in (os.path.join(src["path"], "package.json"), os.path.join(src["path"], (g.get("dir") or ""), "package.json")):
                if os.path.isfile(cand):
                    try:
                        v = jload(cand).get("version") or ""
                    except Exception:
                        v = ""
                    if v:
                        it["version"] = v
                        break
    if isinstance(built, dict):
        with open(os.path.join(site, "arcade-build.json"), "w") as bf:
            json.dump(built, bf, indent=1)
            bf.write("\n")
    included = []
    for repo, (g, src, synth) in chosen.items():
        it = by_slug.get(g["slug"]) or {}
        included.append({"slug": g["slug"], "version": it.get("version") or "", "sha": it.get("sha") or "",
                         "present": os.path.isfile(os.path.join(site, g["slug"], "index.html"))})
    gaps = block_reasons([], included)
    if gaps:
        die("refusing to deploy; latest alias unchanged. " + " | ".join(gaps))
    # ---- point the built launcher's test links at this deploy (data file in the built copy only) ----
    # never edit snapshots or the launcher repo; only the built games.json / arcade.json copies.
    gj_path = os.path.join(site, "games.json")
    gj = jload(gj_path)
    today = now_et()[:10]
    manifest_games = []
    for repo, (g, src, synth) in chosen.items():
        slug = g["slug"]
        it = by_slug.get(slug) or {}
        ver = it.get("version") or vers.get(slug) or ""
        sha = src.get("sha") or it.get("sha") or ""
        short = str(sha)[:7]
        label = ("PR #%d" % src["pr"]) if src["kind"] == "pr" else "main"
        test_build = "v%s (%s %s)" % (ver, label, short) if ver else ("%s %s" % (label, short) if short else label)
        test_url = "%s/%s/" % (URL, slug)
        games_list = gj.setdefault("games", [])
        entry = find_card(games_list, slug)
        auto_card = False
        if entry is None:
            entry = {"id": slug, "name": game_name_from_files(src["path"], g), "path": "/%s/" % slug,
                     "liveUrl": None, "testUrl": test_url, "testBuild": test_build, "testDate": today}
            games_list.append(entry)
            auto_card = True
            info.append("%s: generated a test card in the built games.json (not written back to the launcher)" % slug)
        else:
            if not (entry.get("path") or "").strip("/"):
                entry["path"] = "/%s/" % slug
                info.append("%s: filled path /%s/ on the existing built card" % (slug, slug))
        entry["testUrl"] = test_url
        entry["testBuild"] = test_build
        entry["testDate"] = today
        rec = {"slug": slug, "repo": repo, "source": label, "pr": src["pr"], "sha": sha, "short_sha": short, "version": ver,
               "how": src["how"], "on_launcher_list": True, "auto_card": auto_card}
        manifest_games.append(rec)
    json.dump(gj, open(gj_path, "w"), indent=2)
    if os.path.isfile(os.path.join(WORK, "build", "games.json")):
        json.dump(gj, open(os.path.join(WORK, "build", "games.json"), "w"), indent=2)

    manifest_games.sort(key=lambda m: m["slug"])
    key_src = [(m["slug"], m["source"], m["sha"]) for m in manifest_games] + [("launcher", lsrc["kind"], lsrc["sha"])]
    plan_key = hashlib.sha256(json.dumps(sorted(key_src)).encode()).hexdigest()[:16]
    man = {"generated_at": now_iso_et(), "url": URL, "alias": ALIAS, "site_id": SITE_ID, "production": False, "plan_key": plan_key,
           "launcher": {"source": ("PR #%d" % lsrc["pr"]) if lsrc["kind"] == "pr" else "main", "pr": lsrc["pr"], "sha": lsrc["sha"], "short_sha": lsrc["sha"][:7], "version": lver, "how": lsrc["how"]},
           "games": manifest_games, "skipped": skipped, "needs_launcher_entry": needs_entry, "notes": info}
    json.dump(man, open(os.path.join(site, "latest.json"), "w"), indent=2)
    json.dump(man, open(os.path.join(WORK, "manifest.json"), "w"), indent=2)

    # ---- readable summary ----
    print("launcher: %s %s v%s" % (man["launcher"]["source"], man["launcher"]["short_sha"], lver))
    print("%-18s %-9s %-8s %-8s" % ("game", "source", "sha", "version"))
    for m in manifest_games:
        extra = "  (auto card)" if m.get("auto_card") else ""
        print("%-18s %-9s %-8s %-8s%s" % (m["slug"], m["source"], m["short_sha"], m["version"], extra))
    for s in skipped: print("SKIPPED %s: %s" % (s["slug"], s["reason"]))
    for n in info: print("note: " + n)
    # sanity: every game folder + launcher index + latest.json present
    for must in ["index.html", "latest.json"] + ["%s/index.html" % m["slug"] for m in manifest_games]:
        if not os.path.isfile(os.path.join(site, must)): die("built site is missing " + must)
    print("PLAN_KEY=" + plan_key, file=sys.stderr)
    open(os.path.join(WORK, "plan_key"), "w").write(plan_key)

def stage_unchanged():
    s = jload(STATE); la = s.get("latest_alias") or {}
    key = open(os.path.join(WORK, "plan_key")).read().strip()
    sys.exit(0 if (la.get("plan_key") == key and la.get("deploy_id")) else 3)

def atomic_state_update(mutator):
    for _ in range(5):
        raw = open(STATE).read(); s = json.loads(raw)
        mutator(s)
        if open(STATE).read() != raw: continue
        tmp = STATE + ".tmp-latest"
        json.dump(s, open(tmp, "w"), indent=2); open(tmp, "a").write("\n")
        if open(STATE).read() != raw: os.unlink(tmp); continue
        os.replace(tmp, STATE); return
    die("state.json kept changing; not written")

def stage_record(deploy_id):
    man = jload(os.path.join(WORK, "manifest.json"))
    man["deploy_id"] = deploy_id
    json.dump(man, open(MANIFEST, "w"), indent=2)
    def mut(s):
        s["latest_alias"] = {"alias": ALIAS, "url": URL, "site_id": SITE_ID, "deploy_id": deploy_id, "deployed_at": man["generated_at"], "draft": True,
                             "plan_key": man["plan_key"], "launcher": man["launcher"], "games": [{k: m[k] for k in ("slug", "repo", "source", "short_sha", "sha", "version")} for m in man["games"]],
                             "skipped": man["skipped"], "needs_launcher_entry": man["needs_launcher_entry"]}
    atomic_state_update(mut)
    line = "%s ET | done | rebuilt the latest test link as a netlify draft (alias latest, no production deploy): %d games, launcher %s %s, %d skipped. | /workspace/gitguy/state.json" % (
        now_et(), len(man["games"]), man["launcher"]["source"], man["launcher"]["short_sha"], len(man["skipped"]))
    open(LOGFILE, "a").write(line + "\n")
    print("recorded in state.json and log")

cmd = sys.argv[1]
if cmd == "build": stage_build()
elif cmd == "unchanged": stage_unchanged()
elif cmd == "record": stage_record(sys.argv[2])
else: die("bad stage")
PY

py() { python3 -c "$PYCODE" "$@"; }

echo "== build-latest: selecting sources and building the arcade (launcher: $LAUNCHER_MODE)"
py build

if [ "$DRY" -eq 1 ]; then echo "build-latest: --dry-run: built and verified locally in $WORK/build/site; no deploy, no state or log changes."; exit 0; fi
if [ "$FORCE" -eq 0 ]; then
  if py unchanged; then echo "build-latest: nothing changed since the last deploy; use --force to redeploy. Done."; exit 0; fi
fi

echo "== deploying a DRAFT with alias '$ALIAS'"
DEPLOY_ARGS=(deploy --site "$SITE_ID" --dir site --no-build --alias "$ALIAS" --json)
for a in "${DEPLOY_ARGS[@]}"; do case "$a" in *prod*) die "internal error: production flag in deploy args";; esac; done
( cd "$WORK/build" && netlify "${DEPLOY_ARGS[@]}" > "$WORK/deploy.json" 2> "$WORK/deploy.err" ) || { tail -5 "$WORK/deploy.err" >&2; die "netlify deploy failed (see $WORK/deploy.err)"; }
DEPLOY_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("deploy_id",""))' "$WORK/deploy.json")"
[ -n "$DEPLOY_ID" ] || die "no deploy_id in the netlify output"

echo "== confirming deploy $DEPLOY_ID is a draft (not production)"
export DEPLOY_ID
for i in 1 2 3 4 5 6 7 8; do
  netlify api getDeploy --data "{\"deploy_id\":\"$DEPLOY_ID\"}" > "$WORK/getdeploy.json" 2>/dev/null || true
  if python3 - <<'PY'
import json, os, sys
try: d = json.load(open(os.path.join(os.environ["WORK"], "getdeploy.json")))
except Exception: sys.exit(1)
if d.get("site_id") != os.environ["SITE_ID"]: print("wrong site", file=sys.stderr); sys.exit(2)
if d.get("published_at") or d.get("context") == "production": print("DEPLOY IS PRODUCTION", file=sys.stderr); sys.exit(2)
sys.exit(0 if d.get("state") == "ready" else 1)
PY
  then rc=0; else rc=$?; fi
  [ "$rc" = 0 ] && break
  [ "$rc" = 2 ] && die "deploy $DEPLOY_ID is NOT a draft on the right site; stop and check Netlify"
  sleep 4
done
[ "$rc" = 0 ] || die "deploy $DEPLOY_ID did not reach ready"
python3 - <<'PY'
import json, os
d = json.load(open(os.path.join(os.environ["WORK"], "getdeploy.json")))
print("draft confirmed: context=%s state=%s published_at=%s alias=%s" % (d.get("context"), d.get("state"), d.get("published_at"), d.get("deploy_ssl_url") or d.get("subdomain")))
PY

code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$URL/" || true)"
echo "curl $URL/ -> HTTP $code (401 = draft login, fine)"
case "$code" in 200|401|302|303) ;; *) echo "build-latest: warning: unexpected HTTP $code from $URL/ (deploy itself is confirmed)" >&2;; esac

py record "$DEPLOY_ID"
echo "build-latest: OK deploy $DEPLOY_ID -> $URL (draft). Manifest: $MANIFEST"
