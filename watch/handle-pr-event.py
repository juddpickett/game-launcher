#!/usr/bin/env python3
"""handle-pr-event.py - shared no-AI handler for Gitguy's PR watch routines.

usage:
  handle-pr-event.py --event opened|pushed|merged|closed --repo <repo> --pr <N>
      [--sha <full sha>] [--branch <head ref>] [--base <ref>] [--base-sha <sha>]
      [--same-repo true|false] [--merge-sha <sha>] [--merge-tree <tree sha>]
      [--dry-run] [--force-dry-run]
  handle-pr-event.py --refresh-views-only

Draft Netlify previews only. Never --prod / --prod-if-unlocked. Never merges, never publishes.
GITHUB_READ_TOKEN is used only indirectly through /workspace/gitguy/fetch-pr.sh and is never printed.
Exit codes: 0 ok/skip, 1 failure, 2 NEEDS BUNDLE (fetch failed), 3 HEAD MOVED, 4 bad usage / refused flag.
"""
import argparse, contextlib, datetime, fcntl, hashlib, json, os, re, shutil, subprocess, sys, tempfile, time

# GITGUY_ROOT / GITGUY_LOGDIR exist only so scratch copies can be tested; routines never set them.
ROOT = os.environ.get("GITGUY_ROOT") or "/workspace/gitguy"
STATE = ROOT + "/state.json"
STATE_LOCK = ROOT + "/.state.lock"
BUILD_LOCK = ROOT + "/.build-latest.lock"
FETCH = ROOT + "/fetch-pr.sh"
BUILD_LATEST = ROOT + "/build-latest.sh"
PENDING = ROOT + "/pending-shipcheck.json"
PREVIEWS_MD = ROOT + "/latest-previews.md"
ERRORS = ROOT + "/last-errors.json"
LOGDIR = os.environ.get("GITGUY_LOGDIR") or "/workspace/bot-logs/personal/gitguy"
GIT_CACHE = os.environ.get("GITGUY_GIT_CACHE") or "/workspace/uploads/git-cache"
UPLOADS = os.environ.get("GITGUY_UPLOADS") or "/workspace/uploads"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from snapshot_lib import verify_saved_against_merge_tree, saved_snapshot_dirs
WORKROOT = ROOT + "/work/pr-events"
NODE_MODULES_SRC = ROOT + "/work/game-launcher-main-b650615/node_modules"
LATEST_LAUNCHER = ROOT + "/work/latest/launcher"
LATEST_SRC = ROOT + "/work/latest/src"

LAUNCHER_SITE = "a746b999-aebf-466c-8a33-91bba2f83b9a"
LAUNCHER_SITE_NAME = "game-launchpad-pickett"
NETAPP_SITE = "87fd8fb5-7f09-44fd-a507-a0257c5a1079"
NETAPP_SITE_NAME = "netapp-training"
LATEST_URL = "https://latest--%s.netlify.app" % LAUNCHER_SITE_NAME
LAUNCHER_REPO = "game-launcher"
NO_SITE_TRAINING = ("se-training", "cisco-training")
TRAINING = ("se-training", "cisco-training", "netapp-training")
SHA_RE = re.compile(r"^[0-9a-f]{40}$")

# ---------------------------------------------------------------- helpers
def secrets():
    out = []
    for k in ("GITHUB_READ_TOKEN", "NETLIFY_AUTH_TOKEN", "LAUNCHPAD_PASSWORD", "LAUNCHPAD_TEST_PASSWORD"):
        v = os.environ.get(k)
        if v and len(v) >= 6:
            out.append(v)
    return out

def clean(text):
    text = "" if text is None else str(text)
    for v in secrets():
        text = text.replace(v, "[redacted]")
    text = re.sub(r"(gh[pousr]_|github_pat_)[A-Za-z0-9_]{10,}", "[redacted]", text)
    text = re.sub(r"https://[^/\s@]+@", "https://[redacted]@", text)
    return text

def say(*a):
    print(clean(" ".join(str(x) for x in a)))

def err(*a):
    print(clean(" ".join(str(x) for x in a)), file=sys.stderr)

class Fail(Exception):
    def __init__(self, msg, code=1):
        super().__init__(msg); self.code = code

def now_et():
    return datetime.datetime.now().astimezone().strftime("%Y-%m-%d %H:%M")

def now_iso_et():
    return datetime.datetime.now().astimezone().isoformat(timespec="seconds")

def jload(p):
    with open(p) as f:
        return json.load(f)

def run(cmd, cwd=None, timeout=900, env=None, replace_env=False):
    e = dict(env) if replace_env else {**os.environ, **(env or {})}
    try:
        r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout, env=e)
        return r.returncode, clean(r.stdout), clean(r.stderr)
    except subprocess.TimeoutExpired:
        return 124, "", "timed out after %ss" % timeout

def last_line(text):
    lines = [l.strip() for l in (text or "").splitlines() if l.strip()]
    return lines[-1][:300] if lines else ""

def atomic_write(path, text):
    d = os.path.dirname(path)
    fd, tmp = tempfile.mkstemp(prefix=os.path.basename(path) + ".tmp-", dir=d)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.replace(tmp, path)

@contextlib.contextmanager
def locked(path, timeout=600):
    f = open(path, "a")
    t0 = time.time()
    while True:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB); break
        except BlockingIOError:
            if time.time() - t0 > timeout:
                f.close(); raise Fail("timed out waiting for lock " + os.path.basename(path))
            time.sleep(1)
    try:
        yield
    finally:
        fcntl.flock(f, fcntl.LOCK_UN); f.close()

def state_update(mutator):
    """Re-read state.json under lock, apply mutator, write atomically. Returns mutator result."""
    with locked(STATE_LOCK):
        for _ in range(5):
            raw = open(STATE).read()
            s = json.loads(raw)
            res = mutator(s)
            if open(STATE).read() != raw:
                continue
            new = json.dumps(s, indent=2) + ("\n" if raw.endswith("\n") else "")
            fd, tmp = tempfile.mkstemp(prefix="state.json.tmp-hpe-", dir=ROOT)
            with os.fdopen(fd, "w") as f:
                f.write(new)
            if open(STATE).read() != raw:
                os.unlink(tmp); continue
            os.replace(tmp, STATE)
            return res
        raise Fail("state.json kept changing; not written")

def log_line(text, kind="done"):
    os.makedirs(LOGDIR, exist_ok=True)
    p = os.path.join(LOGDIR, datetime.datetime.now().strftime("%Y-%m") + ".md")
    with open(p, "a") as f:
        f.write(clean("%s ET | %s | %s | %s" % (now_et(), kind, text, STATE)) + "\n")

# ---------------------------------------------------------------- sandbox for untrusted PR code
SANDBOX_HOMES = []

def new_sandbox_home():
    h = tempfile.mkdtemp(prefix="gitguy-pr-home-")
    for sub in (".config", os.path.join(".local", "share"), ".npm", "tmp"):
        os.makedirs(os.path.join(h, sub), exist_ok=True)
    SANDBOX_HOMES.append(h)
    return h

def pr_sandbox_env(tmp_home):
    """Allowlisted env for any subprocess that runs untrusted PR code (npm ci/install, npm test, node --test,
    npm run build / vite, the arcade build). Nothing else from os.environ is passed."""
    env = {
        "PATH": os.environ.get("PATH") or "/usr/local/bin:/usr/bin:/bin",
        "CI": "1",
        "HOME": tmp_home,
        "XDG_CONFIG_HOME": os.path.join(tmp_home, ".config"),
        "XDG_DATA_HOME": os.path.join(tmp_home, ".local", "share"),
        "XDG_CACHE_HOME": os.path.join(tmp_home, ".cache"),
        "NPM_CONFIG_CACHE": os.path.join(tmp_home, ".npm"),
        "npm_config_cache": os.path.join(tmp_home, ".npm"),
        "TMPDIR": os.path.join(tmp_home, "tmp"),
        "npm_config_audit": "false",
        "npm_config_fund": "false",
    }
    for k in ("LANG", "LC_ALL", "TZ", "TERM"):
        if os.environ.get(k):
            env[k] = os.environ[k]
    return env

def cleanup_sandboxes():
    for h in SANDBOX_HOMES:
        shutil.rmtree(h, ignore_errors=True)

# ---------------------------------------------------------------- error recording
CTX = {"repo": None, "pr": None, "sha": None, "event": None, "dry": False}
ERR_CAP = 20

def bare_reason(msg):
    t = clean(msg).replace("\n", " ").replace("\r", " ")
    t = re.sub(r"\s+", " ", t).strip()
    return t[:160]

def record_error(code, reason, kind=None):
    entry = {"at": now_iso_et(), "repo": CTX.get("repo"), "pr": CTX.get("pr"),
             "sha": short(CTX.get("sha")) or None, "event": CTX.get("event"),
             "exit_code": code, "kind": kind or {2: "needs_bundle", 3: "head_moved", 4: "refused_or_bad_usage"}.get(code, "failed"),
             "reason": bare_reason(reason), "dry_run": bool(CTX.get("dry"))}
    try:
        with locked(STATE_LOCK, timeout=60):
            try:
                data = jload(ERRORS)
                if not isinstance(data, dict) or not isinstance(data.get("errors"), list):
                    data = {"errors": []}
            except Exception:
                data = {"errors": []}
            data["errors"] = (data["errors"] + [entry])[-ERR_CAP:]
            data["updated_at"] = now_iso_et()
            atomic_write(ERRORS, json.dumps(data, indent=2) + "\n")
    except Exception as ex:
        err("could not record error: %s" % type(ex).__name__)
    if not CTX.get("dry") and code != 4:
        try:
            who = "%s PR #%s" % (CTX.get("repo") or "?", CTX.get("pr") if CTX.get("pr") is not None else "?")
            if kind == "gate_check_failed":
                log_line("draft gate check failed for %s %s (exit %d)" % (who, short(CTX.get("sha")), code), "open")
            elif kind == "latest_rebuild_failed":
                log_line("latest rebuild failed after %s %s (exit %d)" % (who, CTX.get("event"), code), "open")
            else:
                log_line("failed %s for %s %s (exit %d)" % (CTX.get("event") or "event", who, short(CTX.get("sha")), code), "open")
        except Exception:
            pass

def recent_errors():
    try:
        data = jload(ERRORS)
        return list(data.get("errors") or [])[-ERR_CAP:]
    except Exception:
        return []

def short(sha):
    return (sha or "")[:7]

def first_sha(v):
    m = re.search(r"\b([0-9a-f]{40})\b", str(v or ""), re.I)
    return m.group(1).lower() if m else None

# ---------------------------------------------------------------- snapshot verification
def read_tree_file(snap):
    p = os.path.join(snap, "TREE-SHAS.txt")
    if not os.path.isfile(p):
        return None, []
    hdr, rows = {}, []
    for line in open(p, encoding="utf-8", errors="replace").read().split("\n"):
        parts = line.split("\t")
        if len(parts) == 4 and first_sha(parts[1]) and parts[3].strip() in ("MATCH", "FAIL", "MISSING", "SKIP"):
            rows.append(tuple(x.strip() for x in parts)); continue
        if len(parts) >= 3 and parts[1] == "blob":  # raw ls-tree output
            rows.append((parts[2].split("\t", 1)[-1], parts[2].split("\t")[0], "", "MATCH")); continue
        m = re.match(r"([A-Za-z ]+):\s*(.*)$", line)
        if m:
            hdr[m.group(1).strip().lower()] = m.group(2).strip()
    return hdr, rows

def blob_sha(path):
    rc, out, _ = run(["git", "hash-object", "--no-filters", path], timeout=60)
    return out.strip() if rc == 0 else None

def verify_snapshot(snap, expect_sha):
    if not snap or not os.path.isdir(snap):
        return False, "snapshot missing", None
    hdr, rows = read_tree_file(snap)
    if hdr is None or not rows:
        return False, "TREE-SHAS.txt missing", None
    got = first_sha(hdr.get("intended commit"))
    if got != expect_sha:
        return False, "snapshot commit %s does not match %s" % (short(got), short(expect_sha)), None
    n = 0
    for path, sha, size, status in rows:
        if path == "TREE-SHAS.txt":
            continue
        fp = os.path.join(snap, path)
        if os.path.islink(fp):
            continue
        if not os.path.isfile(fp):
            return False, "file missing: " + path, None
        if blob_sha(fp) != first_sha(sha):
            return False, "hash mismatch: " + path, None
        n += 1
    tree = first_sha(hdr.get("git tree object sha") or hdr.get("intended git tree object sha"))
    return True, "%d files hash-verified" % n, tree

# ---------------------------------------------------------------- state helpers
def prs_of(rd):
    return rd.setdefault("prs", [])

def find_entries(rd, pr):
    return [(i, p) for i, p in enumerate(rd.get("prs") or []) if p.get("number") == pr]

def shipcheck_passed(p):
    sc = p.get("shipcheck")
    if isinstance(sc, dict):
        if str(sc.get("result", "")).lower() in ("pass", "passed") and (not sc.get("sha") or sc.get("sha") == p.get("head_sha")):
            return True
    elif str(sc or "").lower() in ("pass", "passed"):
        return True
    return str(p.get("shipcheck_status") or "").lower() in ("pass", "passed")

def shipcheck_label(p):
    if shipcheck_passed(p):
        return "passed"
    sc = p.get("shipcheck")
    if isinstance(sc, dict):
        return str(sc.get("result") or "pending")
    return str(sc or p.get("shipcheck_status") or "pending")

DONE_WORDS = ("merged", "closed", "superseded")

def is_open(p):
    if p.get("merged") or p.get("closed") or p.get("superseded"):
        return False
    for k in ("status", "state"):
        v = str(p.get(k) or "").strip().lower()
        if v in DONE_WORDS or v.startswith("closed") or v.startswith("merged"):
            return False
    if p.get("merged_at") or p.get("closed_at"):
        return False
    return True

def gate_failed(p):
    return bool(p.get("gate_check_failed"))

def current_open_entries(state):
    """Open, non-superseded entries; only the newest head per (repo, PR number)."""
    out = []
    for repo, rd in state.get("repos", {}).items():
        groups = {}
        for i, p in enumerate(rd.get("prs") or []):
            if is_open(p):
                groups.setdefault(p.get("number"), []).append((i, p))
        for num, items in groups.items():
            items.sort(key=lambda ip: (ip[1].get("preview_built_at") or "", ip[0]))
            out.append((repo, rd, items[-1][1]))
    out.sort(key=lambda t: (t[0] in TRAINING, t[0], t[2].get("number") or 0))
    return out

# ---------------------------------------------------------------- views
def refresh_views():
    state = jload(STATE)
    la = state.get("latest_alias") or {}
    pending, rows = [], []
    for repo, rd, p in current_open_entries(state):
        training = repo in TRAINING
        sha = p.get("head_sha") or ""
        row = {"repo": repo, "pr": p.get("number"), "short_sha": short(sha), "gate_failed": gate_failed(p),
               "draft_url": p.get("preview_url"), "page_url": p.get("preview_page_url") or p.get("preview_url"),
               "shipcheck": shipcheck_label(p), "version": None if training else p.get("version")}
        rows.append(row)
        if shipcheck_passed(p) or gate_failed(p) or not p.get("preview_deploy_id"):
            continue
        item = {"repo": repo, "pr": p.get("number"), "branch": p.get("head_ref"), "base": p.get("base"),
                "sha": sha, "short_sha": short(sha), "tree_sha": p.get("tree_sha"),
                "snapshot": p.get("tree_snapshot"), "tests": strict_tests(p.get("npm_test")),
                "draft_url": p.get("preview_url"), "page_url": p.get("preview_page_url") or p.get("preview_url"),
                "built_at": p.get("preview_built_at")}
        if training:
            item["training"] = True
        pending.append(item)
    doc = {"updated_at": now_iso_et(), "latest_url": la.get("url") or LATEST_URL,
           "latest_deploy_id": la.get("deploy_id"), "pending": pending}
    atomic_write(PENDING, json.dumps(doc, indent=2) + "\n")
    md = ["# gitguy previews", "", "updated: %s ET" % now_et(), "",
          "latest test link: %s (draft, deploy %s)" % (doc["latest_url"], doc["latest_deploy_id"] or "?"), "",
          "## open PR draft previews", ""]
    if rows:
        md += ["| repo | PR | sha | version | draft | shipcheck |", "|---|---|---|---|---|---|"]
        for r in rows:
            ver = "" if r["version"] is None else r["version"]
            link = ("[draft](%s)" % (r["page_url"] or r["draft_url"])) if (r["page_url"] or r["draft_url"]) else "none"
            sc = r["shipcheck"] + (" (gate check failed)" if r.get("gate_failed") else "")
            md.append("| %s | #%s | %s | %s | %s | %s |" % (r["repo"], r["pr"], r["short_sha"], ver, link, sc))
    else:
        md.append("none")
    md.append("")
    md += ["## Recent errors", ""]
    errs = recent_errors()
    if errs:
        md += ["| at (ET) | repo | PR | sha | event | exit | kind | reason |", "|---|---|---|---|---|---|---|---|"]
        for x in reversed(errs):
            cells = [str(x.get(k) if x.get(k) is not None else "") for k in ("at", "repo", "pr", "sha", "event", "exit_code", "kind", "reason")]
            if x.get("dry_run"):
                cells[6] += " (dry run)"
            md.append("| " + " | ".join(c.replace("|", "/") for c in cells) + " |")
    else:
        md.append("none")
    md.append("")
    atomic_write(PREVIEWS_MD, "\n".join(md))
    return len(pending), len(rows)

# ---------------------------------------------------------------- tests
STRICT_TESTS_RE = re.compile(
    r"^(?:none in repo|no tests|passed \(exit 0\)|failed \(exit \d{1,3}\)|tests not run \(exit \d{1,3}\)"
    r"|\d{1,6} passed, (?:\d{1,6} skipped, )?\d{1,6} failed(?: \(\d{1,4} suites\))?)$")

def strict_tests(v):
    """Only a strict parsed summary may be stored or shown: counts / exit codes, never raw output."""
    if v is None:
        return None
    v = str(v).strip()
    if STRICT_TESTS_RE.match(v):
        return v
    m = re.search(r"(\d{1,6})\s+passed(?:,\s*(\d{1,6})\s+skipped)?,\s*(\d{1,6})\s+failed", v)
    if m:
        return "%s passed, %s%s failed" % (m.group(1), ("%s skipped, " % m.group(2)) if m.group(2) else "", m.group(3))
    m = re.search(r"(\d{1,6})\s*/\s*\d{1,6}\s+passed", v)
    if m:
        return "%s passed, 0 failed" % m.group(1)
    if v.lower().startswith("none") or v.lower() == "no tests":
        return "none in repo"
    if "not run" in v.lower():
        return "tests not run (exit 1)"
    return "unparsed (see run output)"

def summarize_tests(out, rc):
    txt = out or ""
    def g(pat):
        m = re.findall(pat, txt, re.M)
        return int(m[-1]) if m else None
    # custom multi-suite runners print one "N passed, M failed" line per suite: sum them
    suites = re.findall(r"^\s*(\d+)\s+passed,\s+(\d+)\s+failed", txt, re.M)
    if len(suites) > 1 or (suites and rc != 0):
        p = sum(int(a) for a, _ in suites); f = sum(int(b) for _, b in suites)
        res = "%d passed, %d failed (%d suites)" % (p, f, len(suites))
        if rc != 0 and f == 0:
            res = "failed (exit %d)" % rc
        return strict_tests(res)
    p = g(r"^\s*(?:#|ℹ)\s*pass\s+(\d+)"); f = g(r"^\s*(?:#|ℹ)\s*fail\s+(\d+)")
    sk = g(r"^\s*(?:#|ℹ)\s*skipped\s+(\d+)")
    if p is None:
        m = re.findall(r"Tests\s+(?:(\d+) failed\s*\|\s*)?(\d+) passed", txt)
        if m:
            f = int(m[-1][0] or 0); p = int(m[-1][1])
    if p is None:
        p = g(r"(\d+)\s+passed"); f = g(r"(\d+)\s+failed")
    if p is None:
        return "passed (exit 0)" if rc == 0 else "failed (exit %d)" % rc
    if rc != 0 and not f:
        return "failed (exit %d)" % rc
    if sk:
        return strict_tests("%d passed, %d skipped, %d failed" % (p, sk, f or 0))
    return strict_tests("%d passed, %d failed" % (p, f or 0))

def run_tests(snap, workdir):
    pj = os.path.join(snap, "package.json")
    script = None
    if os.path.isfile(pj):
        try:
            script = (jload(pj).get("scripts") or {}).get("test")
        except Exception:
            script = None
    has_tests_dir = os.path.isdir(os.path.join(snap, "tests"))
    if not script and not has_tests_dir:
        return "none in repo"
    td = os.path.join(workdir, "test-copy")
    shutil.rmtree(td, ignore_errors=True)
    shutil.copytree(snap, td, symlinks=True, ignore=shutil.ignore_patterns("TREE-SHAS.txt", ".git", "node_modules"))
    env = pr_sandbox_env(new_sandbox_home())
    try:
        pkg = jload(pj) if os.path.isfile(pj) else {}
    except Exception:
        pkg = {}
    deps = {**(pkg.get("dependencies") or {}), **(pkg.get("devDependencies") or {})}
    if deps:
        inst = ["npm", "ci"] if os.path.isfile(os.path.join(td, "package-lock.json")) else ["npm", "install"]
        rc, o, e = run(inst + ["--no-audit", "--no-fund"], cwd=td, timeout=600, env=env, replace_env=True)
        if rc != 0:
            return "tests not run (exit %d)" % min(rc, 999)
    if script:
        rc, o, e = run(["npm", "test"], cwd=td, timeout=900, env=env, replace_env=True)
    else:
        files = sorted(os.path.join("tests", x) for x in os.listdir(os.path.join(td, "tests")) if x.endswith(".test.js"))
        if not files:
            return "none in repo"
        rc, o, e = run(["node", "--test"] + files, cwd=td, timeout=900, env=env, replace_env=True)
    return summarize_tests((o or "") + "\n" + (e or ""), rc)

# ---------------------------------------------------------------- arcade build (mirrors build-latest.sh)
IGNORE = shutil.ignore_patterns("TREE-SHAS.txt", ".git", "node_modules", "build", ".netlify", ".source-sha")

def is_vite(path):
    pj = os.path.join(path, "package.json")
    if not os.path.isfile(pj):
        return False
    try:
        pk = jload(pj)
    except Exception:
        return False
    b = str((pk.get("scripts") or {}).get("build") or "")
    deps = {**(pk.get("dependencies") or {}), **(pk.get("devDependencies") or {})}
    return "vite" in deps and re.search(r"(^|[\s&|;])vite(\s|$)", b) is not None

def toml_publish(srcdir):
    p = os.path.join(srcdir, "netlify.toml")
    if not os.path.isfile(p):
        return None
    txt = open(p, encoding="utf-8", errors="replace").read()
    m = re.search(r"(?ims)^\s*\[build\]\s*$([\s\S]*?)(?=^\s*\[|\Z)", txt)
    sec = m.group(1) if m else txt
    m = re.search(r"^\s*publish\s*=\s*(?:\"([^\"]*)\"|'([^']*)'|([^#\n]+?))\s*(?:#.*)?$", sec, re.M)
    if not m:
        return None
    v = m.group(1) if m.group(1) is not None else (m.group(2) if m.group(2) is not None else m.group(3))
    return (v or "").strip()

def resolve_publish_dir(srcdir, declared):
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

def vite_build(repo, snap, gdir, workdir, notes):
    base = os.path.join(workdir, "vite-" + repo)
    cp = base + "-src"
    shutil.rmtree(base, ignore_errors=True); os.makedirs(base, exist_ok=True)
    shutil.copytree(snap, cp, symlinks=True, ignore=shutil.ignore_patterns("TREE-SHAS.txt", ".git", "node_modules", "dist", ".netlify"))
    inst = ["npm", "ci"] if os.path.isfile(os.path.join(cp, "package-lock.json")) else ["npm", "install"]
    env = pr_sandbox_env(new_sandbox_home())
    rc, o, e = run(inst + ["--no-audit", "--no-fund"], cwd=cp, timeout=600, env=env, replace_env=True)
    if rc != 0:
        raise Fail("%s: vite build: %s failed: %s" % (repo, " ".join(inst), last_line(e or o)))
    rc, o, e = run(["npm", "run", "build", "--", "--base=./"], cwd=cp, timeout=600, env=env, replace_env=True)
    dist = os.path.join(cp, "dist")
    if rc != 0 or not os.path.isfile(os.path.join(dist, "index.html")):
        raise Fail("%s: vite build failed or produced no dist/index.html: %s" % (repo, last_line(e or o)))
    if os.path.isfile(os.path.join(cp, "package.json")):
        shutil.copy2(os.path.join(cp, "package.json"), os.path.join(dist, "package.json"))
    if gdir:
        wrap = base + "-wrap"
        os.makedirs(wrap, exist_ok=True)
        shutil.copytree(dist, os.path.join(wrap, gdir))
        out = wrap
    else:
        out = dist
    notes.append("%s: vite game; built a temp copy (npm run build -- --base=./) and served dist/" % repo)
    return out

def refresh_latest_stage():
    rc, o, e = run([BUILD_LATEST, "--dry-run", "--launcher", "newest"], timeout=1200)
    if rc != 0:
        raise Fail("build-latest --dry-run failed: " + last_line(e or o))
    if not os.path.isdir(LATEST_LAUNCHER) or not os.path.isdir(LATEST_SRC):
        raise Fail("latest staging folders missing after build-latest --dry-run")

def game_version(snap, gdir):
    for c in (os.path.join(snap, "package.json"), os.path.join(snap, gdir or "", "package.json")):
        if os.path.isfile(c):
            try:
                v = jload(c).get("version")
                if v:
                    return str(v)
            except Exception:
                pass
    for c in (os.path.join(snap, gdir or "", "index.html"), os.path.join(snap, "index.html")):
        if os.path.isfile(c):
            m = re.search(r'<meta\s+name="version"\s+content="([^"]+)"', open(c, encoding="utf-8", errors="replace").read(20000))
            if m:
                return m.group(1)
    return ""

def build_arcade_preview(repo, rd, pr, sha, snap, workdir):
    """Build the launcher site with this PR's snapshot. Returns (site_dir, slug, version, notes)."""
    notes = []
    refresh_latest_stage()
    ldir = os.path.join(workdir, "launcher")
    src = os.path.join(workdir, "src")
    out = os.path.join(workdir, "build")
    for d in (ldir, src, out):
        shutil.rmtree(d, ignore_errors=True)
    os.makedirs(src)
    if repo == LAUNCHER_REPO:
        shutil.copytree(snap, ldir, symlinks=True, ignore=IGNORE)
    else:
        shutil.copytree(LATEST_LAUNCHER, ldir, symlinks=True, ignore=IGNORE)
    if os.path.lexists(os.path.join(ldir, "node_modules")):
        if os.path.islink(os.path.join(ldir, "node_modules")) or os.path.isdir(os.path.join(ldir, "node_modules")):
            (os.unlink if os.path.islink(os.path.join(ldir, "node_modules")) else shutil.rmtree)(os.path.join(ldir, "node_modules"))
    if os.path.isdir(NODE_MODULES_SRC):
        os.symlink(NODE_MODULES_SRC, os.path.join(ldir, "node_modules"))
        if not os.path.lexists(os.path.join(workdir, "node_modules")):
            os.symlink(NODE_MODULES_SRC, os.path.join(workdir, "node_modules"))
    for n in os.listdir(LATEST_SRC):
        lp = os.path.join(LATEST_SRC, n)
        os.symlink(os.path.realpath(lp), os.path.join(src, n))
    arc_path = os.path.join(ldir, "arcade.json")
    arc = jload(arc_path)
    games = arc.setdefault("games", [])
    slug, version = None, ""
    if repo != LAUNCHER_REPO:
        g = next((x for x in games if x.get("repo") == repo), None)
        if g is None:
            pub = resolve_publish_dir(snap, toml_publish(snap))
            if pub is None:
                raise Fail("cannot determine the publish folder for " + repo)
            g = {"slug": rd.get("slug") or repo, "live": True, "name": rd.get("name") or repo, "repo": repo,
                 "ref": "main", "dir": pub.strip("/"), "rooms": False, "roomRe": "^[A-Z0-9]{5}$"}
            games.append(g)
            notes.append("%s: added a temp arcade.json entry in the build copy (launcher arcade.json does not list it)" % g["slug"])
        slug = g["slug"]
        gdir = (g.get("dir") or "").strip("/")
        link = snap
        if is_vite(snap):
            link = vite_build(repo, snap, gdir, workdir, notes)
        dst = os.path.join(src, repo)
        if os.path.lexists(dst):
            os.unlink(dst) if os.path.islink(dst) else shutil.rmtree(dst)
        os.symlink(link, dst)
        json.dump(arc, open(arc_path, "w"), indent=2)
        version = game_version(snap, gdir)
    else:
        slug = "launcher"
        try:
            version = str(jload(os.path.join(ldir, "package.json")).get("version", ""))
        except Exception:
            version = ""
    r_out = ""
    for attempt in range(4):
        shutil.rmtree(out, ignore_errors=True)
        # the launcher copy can be a game-launcher PR, so the arcade build also runs sandboxed
        rc, o, e = run(["node", "scripts/build-arcade.mjs", "--src", src, "--out", out], cwd=ldir, timeout=900,
                       env=pr_sandbox_env(new_sandbox_home()), replace_env=True)
        r_out = (o or "") + (e or "")
        if rc == 0:
            break
        problems = (e or "").split("STOPPED", 1)[-1]
        changed = False
        for g in games:
            if not g.get("include"):
                continue
            gsrc = os.path.realpath(os.path.join(src, g.get("repo") or "")) if g.get("repo") else ""
            for m in re.finditer(r"^\s*-?\s*" + re.escape(g["slug"]) + r": \S+ links to a missing file: (?:\.\./)+([\w.-]+)/", problems, re.M):
                name = m.group(1)
                if name not in g["include"] and gsrc and os.path.isdir(os.path.join(gsrc, g.get("dir", ""), name)):
                    g["include"].append(name); changed = True
                    notes.append("%s: added '%s' to the build's include list (new folder in the source)" % (g["slug"], name))
        if changed:
            json.dump(arc, open(arc_path, "w"), indent=2); continue
        raise Fail("arcade build stopped: " + " | ".join(l for l in r_out.strip().splitlines()[-6:])[:800])
    else:
        raise Fail("arcade build kept failing")
    site = os.path.join(out, "site")
    for dp, dn, fn in os.walk(site):
        if "TREE-SHAS.txt" in fn:
            os.remove(os.path.join(dp, "TREE-SHAS.txt"))
    must = ["index.html"] + ([] if repo == LAUNCHER_REPO else ["%s/index.html" % slug])
    for m in must:
        if not os.path.isfile(os.path.join(site, m)):
            raise Fail("built site is missing " + m)
    return site, slug, version, notes

def build_netapp_preview(snap, workdir):
    d = os.path.join(workdir, "site")
    shutil.rmtree(d, ignore_errors=True)
    pub = resolve_publish_dir(snap, toml_publish(snap))
    srcd = os.path.join(snap, pub) if pub else snap
    shutil.copytree(srcd, d, symlinks=True, ignore=shutil.ignore_patterns("TREE-SHAS.txt", ".git", "node_modules", ".netlify"))
    for dp, dn, fn in os.walk(d):
        if "TREE-SHAS.txt" in fn:
            os.remove(os.path.join(dp, "TREE-SHAS.txt"))
    if not os.path.isfile(os.path.join(d, "index.html")) and not any(f.endswith(".html") for f in os.listdir(d)):
        raise Fail("netapp-training snapshot has no html to publish")
    return d

# ---------------------------------------------------------------- netlify draft deploy
def deploy_draft(site_dir, site_id, site_name, alias, workdir):
    args = ["netlify", "deploy", "--site", site_id, "--dir", site_dir, "--no-build", "--alias", alias, "--json"]
    for a in args:
        if "prod" in a.lower():
            raise Fail("internal error: production flag in deploy args")
    rc, o, e = run(args, cwd=os.path.dirname(site_dir), timeout=900)
    if rc != 0:
        raise Fail("netlify deploy failed: " + last_line(e or o))
    try:
        dep = json.loads(o[o.index("{"):])
    except Exception:
        raise Fail("could not read netlify deploy output")
    deploy_id = dep.get("deploy_id")
    if not deploy_id:
        raise Fail("no deploy_id in netlify output")
    info = {}
    for _ in range(10):
        rc, o2, _ = run(["netlify", "api", "getDeploy", "--data", json.dumps({"deploy_id": deploy_id})], timeout=60)
        try:
            info = json.loads(o2)
        except Exception:
            info = {}
        if info.get("state") == "ready" or info.get("published_at") or info.get("context") == "production":
            break
        time.sleep(4)
    if info.get("site_id") != site_id:
        raise Fail("deploy %s is on the wrong site" % deploy_id)
    if info.get("published_at") or info.get("context") == "production":
        raise Fail("deploy %s is NOT a draft; stop and check Netlify" % deploy_id)
    if info.get("state") != "ready":
        raise Fail("deploy %s did not reach ready" % deploy_id)
    url = "https://%s--%s.netlify.app" % (alias, site_name)
    code = ""
    for _ in range(3):
        rc, code, _ = run(["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "20", url + "/"], timeout=40)
        code = code.strip()
        if code == "401":
            break
        time.sleep(3)
    return {"deploy_id": deploy_id, "url": url, "context": info.get("context"), "published_at": info.get("published_at"),
            "http": code, "unique_url": dep.get("deploy_url")}

# ---------------------------------------------------------------- events
def snapshot_dir(repo, sha):
    return os.path.join(UPLOADS, "%s-%s" % (repo, short(sha)))

def fetch_snapshot(repo, pr, sha, branch):
    cmd = [FETCH, repo, str(pr), sha] + ([branch] if branch else [])
    rc, o, e = run(cmd, timeout=600)
    if rc == 0:
        return snapshot_dir(repo, sha), o
    msg = (e or "") + "\n" + (o or "")
    m = re.search(r"HEAD MOVED\s+([0-9a-f]{7,40})", msg)
    if m or "HEAD MOVED" in msg:
        raise Fail("HEAD MOVED: %s PR #%d expected %s, head is now %s" % (repo, pr, short(sha), short(m.group(1)) if m else "?"), 3)
    raise Fail("NEEDS BUNDLE: %s PR #%d %s: %s" % (repo, pr, short(sha), last_line(e) or last_line(o) or "fetch failed (exit %d)" % rc), 2)

# ---------------------------------------------------------------- git: remote head, ancestry, main tree
def git_env():
    return {**os.environ, "GIT_ASKPASS": "/workspace/gitguy/git-askpass.sh", "GIT_TERMINAL_PROMPT": "0"}

GIT_SAFE = ["-c", "credential.helper=", "-c", "core.hooksPath=/dev/null"]

def remote_pr_head(repo, pr):
    """Live remote PR head via read-only ls-remote. Returns sha or None if it could not be read."""
    try:
        r = subprocess.run(["git"] + GIT_SAFE + ["ls-remote", "https://github.com/juddpickett/%s.git" % repo,
                                                "refs/pull/%d/head" % pr],
                           capture_output=True, text=True, timeout=120, env=git_env(), cwd="/tmp")
    except subprocess.TimeoutExpired:
        return None
    if r.returncode != 0:
        return None
    for line in r.stdout.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[1] == "refs/pull/%d/head" % pr and SHA_RE.match(parts[0].lower()):
            return parts[0].lower()
    return None

def cache_dir(repo):
    d = os.path.join(GIT_CACHE, repo + ".git")
    return d if os.path.isdir(d) else None

def have_commit(gitdir, sha):
    rc, _, _ = run(["git", "--git-dir", gitdir, "-c", "core.hooksPath=/dev/null", "cat-file", "-e", sha + "^{commit}"], timeout=30)
    return rc == 0

def is_ancestor(gitdir, a_, b_):
    rc, _, _ = run(["git", "--git-dir", gitdir, "-c", "core.hooksPath=/dev/null", "merge-base", "--is-ancestor", a_, b_], timeout=30)
    return rc == 0

def check_not_stale(repo, rd, pr, sha):
    """Raise HEAD MOVED if --sha is not the live remote head, or is older than a head already recorded."""
    entries = [p for _, p in find_entries(rd, pr)]
    remote = remote_pr_head(repo, pr)
    if remote and remote != sha:
        raise Fail("HEAD MOVED: %s PR #%d event sha %s, remote head is now %s" % (repo, pr, short(sha), short(remote)), 3)
    gitdir = cache_dir(repo)
    if remote is None and gitdir:
        rc, o, _ = run(["git", "--git-dir", gitdir, "rev-parse", "--verify", "-q", "refs/pr/%d" % pr], timeout=30)
        cached = o.strip().lower()
        if rc == 0 and SHA_RE.match(cached) and cached != sha and have_commit(gitdir, sha) and is_ancestor(gitdir, sha, cached):
            raise Fail("HEAD MOVED: %s PR #%d event sha %s, last fetched head is %s (remote unreadable)" % (repo, pr, short(sha), short(cached)), 3)
    # an older head of this PR that was already replaced by a newer one
    heads = {(p.get("head_sha") or "").lower() for p in entries}
    for p in entries:
        if (p.get("head_sha") or "").lower() == sha and (p.get("superseded") or str(p.get("status") or "").lower() == "superseded") \
                and any(h and h != sha for h in heads):
            raise Fail("HEAD MOVED: %s PR #%d %s is an older head that was already superseded" % (repo, pr, short(sha)), 3)
    for p in entries:
        h = (p.get("head_sha") or "").lower()
        if not h or h == sha:
            continue
        prev = []
        for x in (p.get("previous_heads") or []):
            if isinstance(x, str):
                prev.append(x.lower())
            elif isinstance(x, dict) and x.get("head_sha"):
                prev.append(str(x["head_sha"]).lower())
        if p.get("previous_head_sha"):
            prev.append(str(p["previous_head_sha"]).lower())
        if sha in prev or sha[:len(sha)] in prev:
            raise Fail("HEAD MOVED: %s PR #%d %s is an older head already replaced by %s" % (repo, pr, short(sha), short(h)), 3)
        if gitdir and have_commit(gitdir, sha) and have_commit(gitdir, h) and is_ancestor(gitdir, sha, h):
            raise Fail("HEAD MOVED: %s PR #%d %s is an ancestor of recorded head %s" % (repo, pr, short(sha), short(h)), 3)

def is_done(p):
    return not is_open(p)

def merge_snapshot_candidates(repo, p, event_sha):
    """Places a merged PR's files might be, including a failed preview that never recorded a snapshot."""
    out = []
    for c in (p.get("tree_snapshot"), p.get("main_snapshot")):
        if c:
            out.append(c)
    for sha in (p.get("head_sha"), event_sha):
        if sha and SHA_RE.match(str(sha).lower()):
            out.append(snapshot_dir(repo, str(sha).lower()))
    out.extend(saved_snapshot_dirs(UPLOADS, repo))
    seen, uniq = set(), []
    for c in out:
        if c and c not in seen:
            seen.add(c)
            uniq.append(c)
    return uniq

def adopt_merge_files(repo, rd, p, mt, ms, training, mt_how, event_sha):
    """Record this PR's saved files as main when they match the merge tree.

    A failed preview leaves head_sha and tree_snapshot empty. The files can still
    be the merge: the uploads folder is checked, and a squash merge keeps the PR tree.
    """
    if not mt:
        return False
    for snap in merge_snapshot_candidates(repo, p, event_sha):
        ok, why, head, tree = verify_saved_against_merge_tree(snap, mt)
        if not ok:
            continue
        p["tree_snapshot"] = snap
        p["tree_sha"] = tree
        p["real_tree_sha"] = tree
        if not p.get("head_sha") and head:
            p["head_sha"] = head
        p["main_snapshot"] = snap
        p["merge_tree_matches_snapshot"] = True
        if not training:
            how = "merge tree equals saved files"
            if not p.get("preview_deploy_id"):
                how += " (preview build had not succeeded)"
            rd["main_source"] = {"pr": p.get("number"), "from_pr": p.get("number"), "merge_sha": ms, "snapshot": snap,
                                 "tree_sha": tree, "merge_tree_sha": mt, "version": p.get("version"), "how": how,
                                 "recorded_at": now_iso_et(), "merge_tree_source": mt_how}
        return True
    return False

def build_latest_failure(text):
    """The line that names the game and why the latest deploy was refused."""
    lines = [l.strip() for l in (text or "").splitlines() if l.strip()]
    for l in reversed(lines):
        if "refusing to deploy" in l or "FAILED:" in l:
            return l[:300]
    for l in reversed(lines):
        if "near line" in l:
            continue
        return l[:300]
    return "build-latest.sh failed"

def fetch_merge_tree(repo, merge_sha):
    """Fetch merge_sha read-only into the local cache and return merge_sha^{tree}, or None."""
    if not merge_sha or not SHA_RE.match(merge_sha):
        return None
    gitdir = os.path.join(GIT_CACHE, repo + ".git")
    url = "https://github.com/juddpickett/%s.git" % repo
    def rev_tree():
        r2 = subprocess.run(["git", "--git-dir", gitdir, "rev-parse", "--verify", merge_sha + "^{tree}"],
                            capture_output=True, text=True, timeout=30)
        t = r2.stdout.strip().lower()
        return t if r2.returncode == 0 and SHA_RE.match(t) else None
    try:
        os.makedirs(GIT_CACHE, exist_ok=True)
        if not os.path.isdir(gitdir):
            subprocess.run(["git", "init", "-q", "--bare", gitdir], capture_output=True, timeout=60)
        t = rev_tree()
        if t:
            return t
        r = subprocess.run(["git", "--git-dir", gitdir] + GIT_SAFE + ["fetch", "-q", "--no-tags", "--depth=1", url, merge_sha],
                           capture_output=True, text=True, timeout=300, env=git_env(), cwd="/tmp")
        if r.returncode == 0:
            t = rev_tree()
            if t:
                return t
        # Fallback if server rejects direct sha fetch: fetch main history, still rev-parse merge_sha^{tree} only.
        r = subprocess.run(["git", "--git-dir", gitdir] + GIT_SAFE + ["fetch", "-q", "--no-tags", url, "+refs/heads/main:refs/gitguy/main"],
                           capture_output=True, text=True, timeout=300, env=git_env(), cwd="/tmp")
        if r.returncode != 0:
            return None
        return rev_tree()
    except Exception:
        return None

def handle_open(a, repo, rd_deploy):
    pr, sha = a.pr, a.sha
    training = repo in TRAINING
    state = jload(STATE)
    rd = state["repos"][repo]
    dry = a.dry_run or a.force_dry_run
    CTX["dry"] = dry
    check_not_stale(repo, rd, pr, sha)
    for _, p in find_entries(rd, pr):
        if p.get("head_sha") == sha and p.get("preview_deploy_id") and not p.get("gate_check_failed") and not a.force_dry_run:
            say("SKIPPED duplicate: %s PR #%d %s" % (repo, pr, short(sha)))
            return 0
    snap = snapshot_dir(repo, sha)
    ok, why, tree = verify_snapshot(snap, sha)
    if dry and ok:
        fetched = "reused existing verified snapshot"
    else:
        if dry:
            # dry-run never fetches into /workspace/uploads if a snapshot is there but unverifiable
            pass
        snap, out = fetch_snapshot(repo, pr, sha, a.branch)
        fetched = "fetched"
        ok, why, tree = verify_snapshot(snap, sha)
        if not ok:
            raise Fail("NEEDS BUNDLE: %s PR #%d %s: snapshot not verified: %s" % (repo, pr, short(sha), why), 2)
    workdir = os.path.join(WORKROOT, "%s-pr%d-%s%s" % (repo, pr, short(sha), "-dry" if dry else ""))
    shutil.rmtree(workdir, ignore_errors=True); os.makedirs(workdir, exist_ok=True)
    tests = run_tests(snap, workdir)
    if repo == "netapp-training":
        site = build_netapp_preview(snap, workdir)
        slug, notes = "", []
        version = ""
        site_id, site_name, alias = NETAPP_SITE, NETAPP_SITE_NAME, "pr%d-%s" % (pr, short(sha))
    else:
        site, slug, version, notes = build_arcade_preview(repo, rd, pr, sha, snap, workdir)
        site_id, site_name = LAUNCHER_SITE, LAUNCHER_SITE_NAME
        alias = "%s-pr%d-%s" % ("launcher" if repo == LAUNCHER_REPO else (rd.get("slug") or repo), pr, short(sha))
    if dry:
        n = sum(len(f) for _, _, f in os.walk(site))
        say("DRY RUN OK: %s PR #%d %s | snapshot %s (%s) | tests: %s | built %s (%d files)%s | would deploy draft alias %s to site %s | no deploy, no state or log change"
            % (repo, pr, short(sha), snap, why, tests, site, n, (" v" + version) if version and not training else "", alias, site_id))
        for x in notes:
            say("note: " + x)
        return 0
    dep = deploy_draft(site, site_id, site_name, alias, workdir)
    page = dep["url"] + "/" + (slug + "/" if slug and slug != "launcher" else "")
    built_at = now_iso_et()
    gate_ok = dep["http"] == "401"
    tests = strict_tests(tests)
    # re-check right before writing state: a newer push may have landed during the build
    check_not_stale(repo, jload(STATE)["repos"][repo], pr, sha)

    def mut(s):
        rd2 = s["repos"][repo]
        entries = find_entries(rd2, pr)
        target = None
        for _, p in entries:
            if p.get("head_sha") == sha:
                target = p
        for _, p in entries:
            if p is not target and p.get("head_sha") != sha and is_open(p):
                p["superseded"] = True
                p.setdefault("previous_heads", [])
                if p.get("head_sha") and p["head_sha"] not in p["previous_heads"]:
                    p["previous_heads"].append(p["head_sha"])
        if target is None:
            target = {"number": pr, "head_sha": sha}
            rd2.setdefault("prs", []).append(target)
        target.update({
            "head_sha": sha, "same_repo": True, "tree_snapshot": snap, "tree_sha": tree,
            "preview_deploy_id": dep["deploy_id"], "preview_url": dep["url"], "preview_page_url": page,
            "preview_alias": alias, "preview_unique_url": dep.get("unique_url"), "preview_built_at": built_at,
            "preview_site_id": site_id, "npm_test": tests, "shipcheck": "pending", "shipcheck_status": "pending",
            "ready": False, "merged": bool(target.get("merged", False)),
            "status": "preview built, shipcheck pending" if gate_ok else "gate check failed",
            "superseded": False, "gate_check_failed": not gate_ok, "gate_http": dep["http"],
        })
        if gate_ok:
            target.pop("gate_check_failed", None); target["gate_check_failed"] = False
        if a.branch: target["head_ref"] = a.branch
        if a.base: target["base"] = a.base
        if a.base_sha: target["base_sha"] = a.base_sha
        if version and not training: target["version"] = version
        return None
    state_update(mut)
    if not gate_ok:
        refresh_views()
        raise Fail("GATE CHECK FAILED: http=%s: %s PR #%d %s draft %s did not return 401; not listed for ShipCheck"
                   % (dep["http"] or "none", repo, pr, short(sha), dep["url"]), 5)
    log_line("%s PR %d %s draft preview built, shipcheck pending" % (repo, pr, short(sha)))
    latest_note = ""
    latest_failed = False
    if repo != "netapp-training":
        rc, o, e = run([BUILD_LATEST, "--launcher", "newest"], timeout=1200)
        latest_failed = rc != 0
        latest_note = "latest rebuilt" if rc == 0 else "LATEST REBUILD FAILED (exit %d): %s" % (rc, build_latest_failure((e or "") + "\n" + (o or "")))
    refresh_views()
    if training:
        say("PREVIEW BUILT: netapp-training PR #%d %s | draft %s | deploy %s context=%s published_at=%s http=%s | shipcheck pending"
            % (pr, short(sha), dep["url"], dep["deploy_id"], dep["context"], dep["published_at"], dep["http"]))
    else:
        say("PREVIEW BUILT: %s PR #%d %s%s | %s | tests: %s | draft %s | deploy %s context=%s published_at=%s http=%s%s"
            % (repo, pr, short(sha), (" v" + version) if version else "", page, tests, dep["url"], dep["deploy_id"],
               dep["context"], dep["published_at"], dep["http"], (" | " + latest_note) if latest_note else ""))
        for x in notes:
            say("note: " + x)
    say("NEEDS SHIPCHECK: %s PR #%d %s snapshot %s tree %s (listed in %s)" % (repo, pr, sha, snap, tree, PENDING))
    if latest_failed:
        raise Fail("LATEST REBUILD FAILED: %s PR #%d preview is built, but %s" % (repo, pr, build_latest_failure((e or "") + "\n" + (o or ""))), 1)
    return 0

def handle_close(a, repo):
    pr, ev = a.pr, a.event
    dry = a.dry_run or a.force_dry_run
    ms, mt = a.merge_sha, a.merge_tree
    training = repo in TRAINING
    result = {}
    mt_how = "merge tree"
    if ev == "merged" and not mt and not dry:
        if ms and SHA_RE.match(ms):
            mt = fetch_merge_tree(repo, ms)
            mt_how = "merge commit tree"
            if not mt:
                record_error(1, "could not read merge commit tree for %s" % short(ms), "merge_tree_unreadable")
        else:
            record_error(1, "merged event missing merge_sha and merge_tree", "merge_tree_unreadable")

    def mut(s):
        rd = s["repos"][repo]
        entries = find_entries(rd, pr)
        if not entries:
            p = {"number": pr}
            rd.setdefault("prs", []).append(p)
            entries = [(len(rd["prs"]) - 1, p)]
        matched_main = False
        for _, p in entries:
            if ev == "merged":
                p["merged"] = True; p["status"] = "merged"
                if ms: p["merge_sha"] = ms
                if mt: p["merge_tree_sha"] = mt; p["merge_tree"] = mt
                p.setdefault("merged_at", now_iso_et())
                if mt and adopt_merge_files(repo, rd, p, mt, ms, training, mt_how, a.sha):
                    matched_main = True
            else:
                p["closed"] = True; p["status"] = "closed"; p.setdefault("closed_at", now_iso_et())
        result["main"] = matched_main
        result["n"] = len(entries)
    if dry:
        say("DRY RUN: would record %s PR #%d %s %s; no state or log change" % (repo, pr, ev, short(ms)))
        return 0
    state_update(mut)
    log_line("%s PR %d %s (%s)%s" % (repo, pr, ev, short(ms) or "-", ", recorded as main source" if result.get("main") else ""))
    note = ""
    latest_failed = False
    if not training:
        rc, o, e = run([BUILD_LATEST, "--launcher", "newest"], timeout=1200)
        latest_failed = rc != 0
        note = " | latest rebuilt" if rc == 0 else " | LATEST REBUILD FAILED (exit %d): %s" % (rc, build_latest_failure((e or "") + "\n" + (o or "")))
    refresh_views()
    say("STATE UPDATE: %s PR #%d %s %s%s%s" % (repo, pr, ev, short(ms) or "-", " (main source)" if result.get("main") else "", note))
    if latest_failed:
        raise Fail("LATEST REBUILD FAILED: %s PR #%d %s recorded, but %s" % (repo, pr, ev, build_latest_failure((e or "") + "\n" + (o or ""))), 1)
    return 0

# ---------------------------------------------------------------- refs
REF_RE = re.compile(r"^[A-Za-z0-9._/-]+$")

def valid_ref(name):
    if name is None or name == "":
        return True
    if not isinstance(name, str) or len(name) > 255 or not REF_RE.match(name):
        return False
    if ".." in name or name.startswith("-") or name.startswith("/") or name.endswith("/") or "//" in name:
        return False
    for part in name.split("/"):
        if part.startswith(".") or part.endswith(".lock") or part.endswith("."):
            return False
    return True

META_KEYS = {"repo": "repo", "pr": "pr", "event": "event", "sha": "sha", "branch": "branch", "base": "base",
             "base_sha": "base_sha", "head_repo": "head_repo", "same_repo": "same_repo",
             "merge_sha": "merge_sha", "merge_tree": "merge_tree"}

def read_meta_stdin():
    raw = sys.stdin.read()
    try:
        m = json.loads(raw)
    except Exception:
        raise Fail("FAILED: --meta-stdin input is not valid JSON", 4)
    if not isinstance(m, dict):
        raise Fail("FAILED: --meta-stdin expects one JSON object", 4)
    out = {}
    for k, v in m.items():
        if k not in META_KEYS:
            continue
        if v is None:
            continue
        if isinstance(v, bool):
            v = "true" if v else "false"
        if not isinstance(v, (str, int)):
            raise Fail("FAILED: --meta-stdin field %s must be a string" % k, 4)
        out[k] = str(v)
    if "head_repo" in out and "repo" in out:
        hr = out["head_repo"].strip().lower()
        rp = out["repo"].strip().lower()
        if not rp.startswith("juddpickett/"):
            rp = "juddpickett/" + rp
        if hr != rp:
            out["same_repo"] = "false"
    return out

# ---------------------------------------------------------------- main
def main(argv):
    try:
        return _main(argv)
    finally:
        cleanup_sandboxes()

def _main(argv):
    for x in argv:
        if "prod" in x.lower():
            err("REFUSED: production flag is never allowed; this script only makes drafts")
            record_error(4, "refused production flag", "refused_or_bad_usage")
            return 4
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument("--event", choices=["opened", "pushed", "merged", "closed"])
    ap.add_argument("--repo")
    ap.add_argument("--pr", type=int)
    ap.add_argument("--sha")
    ap.add_argument("--branch")
    ap.add_argument("--base")
    ap.add_argument("--base-sha")
    ap.add_argument("--same-repo", default=None)
    ap.add_argument("--merge-sha")
    ap.add_argument("--merge-tree")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--force-dry-run", action="store_true", help="dry run that bypasses the duplicate-SHA check")
    ap.add_argument("--refresh-views-only", action="store_true")
    ap.add_argument("--meta-stdin", action="store_true", help="read PR metadata JSON from stdin")
    try:
        a = ap.parse_args(argv)
    except SystemExit:
        record_error(4, "bad usage", "refused_or_bad_usage")
        return 4
    CTX["dry"] = bool(a.dry_run or a.force_dry_run)
    code, msg = 1, "failed"
    try:
        if a.meta_stdin:
            meta = read_meta_stdin()
            for k, v in meta.items():
                if k == "head_repo":
                    continue
                if k == "pr":
                    if a.pr is None:
                        try:
                            a.pr = int(v)
                        except ValueError:
                            raise Fail("FAILED: pr must be a number", 4)
                    continue
                if getattr(a, k, None) in (None, ""):
                    setattr(a, k, v)
            for v in meta.values():
                if "prod" in v.lower() and v == meta.get("event"):
                    raise Fail("REFUSED: bad event", 4)
        if a.same_repo is None:
            a.same_repo = "true"
        CTX.update({"repo": (a.repo or "").strip()[:60] or None, "pr": a.pr, "sha": (a.sha or "").strip().lower() or None,
                    "event": a.event})
        if a.refresh_views_only:
            np, nr = refresh_views()
            say("VIEWS REFRESHED: %s (%d pending) | %s (%d open PR rows)" % (PENDING, np, PREVIEWS_MD, nr))
            return 0
        if not a.event or not a.repo or a.pr is None:
            raise Fail("usage: --event, --repo and --pr are required", 4)
        if a.event not in ("opened", "pushed", "merged", "closed"):
            raise Fail("FAILED: bad event", 4)
        repo = a.repo.strip()
        if repo.lower().startswith("juddpickett/"):
            repo = repo[len("juddpickett/"):]
        if not re.match(r"^[A-Za-z0-9._-]+$", repo):
            raise Fail("bad repo name", 4)
        for k in ("branch", "base"):
            v = getattr(a, k)
            if v and not valid_ref(v):
                raise Fail("FAILED: bad --%s (ref names may only use letters, digits, . _ / -)" % k, 4)
        state = jload(STATE)
        if repo not in state.get("repos", {}):
            say("NEEDS SITE: %s PR #%d" % (repo, a.pr)); return 0
        CTX["repo"] = repo
        if str(a.same_repo).strip().lower() in ("false", "0", "no"):
            say("SKIPPED fork: %s PR #%d" % (repo, a.pr)); return 0
        rd = state["repos"][repo]
        no_site = repo in NO_SITE_TRAINING or str(rd.get("deploy", "")).startswith("none")
        if a.event in ("opened", "pushed"):
            a.sha = (a.sha or "").strip().lower()
            if no_site:
                say("NEEDS SITE: %s PR #%d %s" % (repo, a.pr, short(a.sha))); return 0
            if not SHA_RE.match(a.sha):
                raise Fail("FAILED: %s PR #%d: --sha must be a full 40-hex commit sha" % (repo, a.pr), 4)
            return handle_open(a, repo, rd.get("deploy"))
        for k in ("merge_sha", "merge_tree"):
            v = getattr(a, k)
            if v and not SHA_RE.match(v.strip().lower()):
                raise Fail("FAILED: --%s must be a 40-hex sha" % k.replace("_", "-"), 4)
            if v: setattr(a, k, v.strip().lower())
        if no_site:
            say("STATE UPDATE: %s PR #%d %s %s" % (repo, a.pr, a.event, short(a.merge_sha) or "-")); return 0
        return handle_close(a, repo)
    except Fail as f:
        err(str(f))
        kind = None
        if str(f).startswith("GATE CHECK FAILED"):
            kind = "gate_check_failed"
        elif str(f).startswith("LATEST REBUILD FAILED"):
            kind = "latest_rebuild_failed"
        record_error(f.code, str(f), kind)
        if not CTX["dry"]:
            try:
                refresh_views()
            except Exception:
                pass
        return f.code
    except Exception as ex:
        msg = "FAILED: %s: %s" % (type(ex).__name__, ex)
        err(msg)
        record_error(1, msg)
        return 1

if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
