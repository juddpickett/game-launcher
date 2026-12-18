#!/usr/bin/env python3
"""Behavior tests for the watch scripts. No GitHub, no Netlify, no secrets.

Run: python3 watch/tests/test_behaviors.py
Also run by npm test.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
import traceback

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
WATCH = os.path.join(ROOT, "watch")
sys.path.insert(0, WATCH)
import snapshot_lib  # noqa: E402

BUILD = os.path.join(WATCH, "build-latest.sh")
HANDLER = os.path.join(WATCH, "handle-pr-event.py")
FAKE_VITE = os.path.join(WATCH, "tests", "fixtures", "fake-vite")


def hex40(prefix, fill="a"):
    s = (prefix + (fill * 40))[:40]
    if len(s) != 40 or any(c not in "0123456789abcdef" for c in s):
        raise AssertionError("not 40 hex: " + s)
    return s


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def git_commit(path, rel, content):
    os.makedirs(path, exist_ok=True)
    write(os.path.join(path, rel), content)
    subprocess.check_call(["git", "init", "-q", "-b", "main"], cwd=path)
    subprocess.check_call(["git", "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], cwd=path)
    subprocess.check_call(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x"], cwd=path)
    return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=path, text=True).strip()


def fill_launcher(dest, games):
    """A launcher snapshot the latest build can verify and run."""
    for rel in ("index.html", "favicon.svg", "package.json", "netlify.toml"):
        shutil.copy2(os.path.join(ROOT, rel), os.path.join(dest, rel))
    shutil.copytree(os.path.join(ROOT, "netlify"), os.path.join(dest, "netlify"))
    shutil.copytree(os.path.join(ROOT, "img"), os.path.join(dest, "img"))
    os.makedirs(os.path.join(dest, "scripts"), exist_ok=True)
    shutil.copy2(os.path.join(ROOT, "scripts", "build-arcade.mjs"), os.path.join(dest, "scripts", "build-arcade.mjs"))
    write(os.path.join(dest, "arcade.json"), json.dumps({"games": games}))
    cards = [{"id": g["slug"], "name": g["name"], "path": "/%s/" % g["slug"]} for g in games]
    write(os.path.join(dest, "games.json"), json.dumps({"games": cards}))
    head = hex40("1111111", "1")
    tree = snapshot_lib.stamp_snapshot(dest, head)
    return head, tree


def launcher_record(snap, head, tree):
    return {"prs": [{
        "number": 1, "merged": True, "status": "merged", "merge_sha": head,
        "merge_tree_sha": tree, "merge_tree": tree, "tree_sha": tree, "head_sha": head,
        "tree_snapshot": snap, "merged_at": "2026-12-18T12:00:00-05:00",
    }]}


def game(slug, repo, **over):
    row = {"slug": slug, "live": True, "name": slug, "repo": repo, "ref": "main", "dir": "",
           "rooms": False, "roomRe": "^$"}
    row.update(over)
    return row


def stubs(root):
    bindir = os.path.join(root, "bin")
    os.makedirs(bindir, exist_ok=True)
    write(os.path.join(bindir, "netlify"), textwrap.dedent("""\
        #!/bin/bash
        echo "netlify $*" >> "$NETLIFY_LOG"
        for a in "$@"; do case "$a" in *prod*) echo "PROD FLAG" >&2; exit 9;; esac; done
        if [ "$1" = "deploy" ]; then echo '{"deploy_id":"stubdeploy0001"}'; exit 0; fi
        if [ "$1" = "api" ]; then echo '{"state":"ready","site_id":"a746b999-aebf-466c-8a33-91bba2f83b9a","context":"deploy-preview"}'; exit 0; fi
        exit 0
    """))
    write(os.path.join(bindir, "curl"), "#!/bin/bash\necho 401\n")
    os.chmod(os.path.join(bindir, "netlify"), 0o755)
    os.chmod(os.path.join(bindir, "curl"), 0o755)
    open(os.path.join(root, "netlify.log"), "w").close()


def save_state(root, repos):
    write(os.path.join(root, "state.json"), json.dumps({"repos": repos}))


def run_build(root, args):
    env = os.environ.copy()
    env["GITGUY_ROOT"] = root
    env["GITGUY_LOGDIR"] = os.path.join(root, "logs")
    env["GITGUY_UPLOADS"] = os.path.join(root, "uploads")
    env["GITGUY_ARCADE_SRC"] = os.path.join(root, "arcade-src")
    env["NETLIFY_LOG"] = os.path.join(root, "netlify.log")
    env["PATH"] = os.path.join(root, "bin") + os.pathsep + env.get("PATH", "")
    return subprocess.run(["bash", BUILD] + args, cwd=root, env=env, capture_output=True, text=True, timeout=180)


def netlify_log(root):
    with open(os.path.join(root, "netlify.log"), encoding="utf-8") as f:
        return f.read()


def site_text(root, rel):
    with open(os.path.join(root, "work", "latest", "build", "site", rel), encoding="utf-8") as f:
        return f.read()


def new_root():
    root = tempfile.mkdtemp(prefix="watch-behavior-")
    stubs(root)
    os.makedirs(os.path.join(root, "uploads"), exist_ok=True)
    os.makedirs(os.path.join(root, "snaps"), exist_ok=True)
    return root


def test_block_reasons_and_saved_tree():
    assert snapshot_lib.block_reasons(
        [{"slug": "gearfall", "reason": "local clone gearfall is at abc but state's newest merge is def"}], []
    ) == ["gearfall: local clone gearfall is at abc but state's newest merge is def"]
    missing = snapshot_lib.block_reasons([], [{"slug": "shovel-guy", "present": False, "version": "1", "sha": "abc"}])
    assert missing == ["shovel-guy: missing from the built site"]
    blank = snapshot_lib.block_reasons([], [{"slug": "plain", "present": True, "version": "", "sha": ""}])
    assert blank == ["plain: neither a version nor a commit to display"]
    assert snapshot_lib.block_reasons([], [{"slug": "ok", "present": True, "version": "0.1.1", "sha": ""}]) == []
    assert snapshot_lib.block_reasons([], [{"slug": "ok", "present": True, "version": "", "sha": "abc1234"}]) == []

    snap = tempfile.mkdtemp(prefix="snap-tree-")
    try:
        write(os.path.join(snap, "index.html"), "<!doctype html>NEW")
        head = hex40("7e98c35", "b")
        tree = snapshot_lib.stamp_snapshot(snap, head)
        ok, why, got_head, got_tree = snapshot_lib.verify_saved_against_merge_tree(snap, tree)
        assert ok, why
        assert got_head == head and got_tree == tree
        with open(os.path.join(snap, "index.html"), "a", encoding="utf-8") as f:
            f.write("tampered")
        ok2, why2, _, _ = snapshot_lib.verify_saved_against_merge_tree(snap, tree)
        assert not ok2, why2
        assert "do not match" in why2
    finally:
        shutil.rmtree(snap, ignore_errors=True)


def test_skipped_game_blocks_deploy():
    root = new_root()
    try:
        row = game("gearfall", "gearfall", include=["index.html"])
        lsnap = os.path.join(root, "snaps", "launcher")
        os.makedirs(lsnap)
        lhead, ltree = fill_launcher(lsnap, [row])
        clone = os.path.join(root, "arcade-src", "gearfall")
        clone_sha = git_commit(clone, "index.html", "<!doctype html>CLONE GEAR")
        merge_sha = hex40("6b3f620", "d")
        if merge_sha == clone_sha or merge_sha[:7] == clone_sha[:7]:
            merge_sha = hex40("6b3f621", "d")
        save_state(root, {
            "game-launcher": launcher_record(lsnap, lhead, ltree),
            "gearfall": {"prs": [{
                "number": 4, "merged": True, "status": "merged", "merge_sha": merge_sha,
                "head_sha": None, "tree_snapshot": None, "merged_at": "2026-12-18T08:24:00-05:00",
            }]},
        })
        r = run_build(root, [])
        out = r.stdout + "\n" + r.stderr
        assert r.returncode != 0, out
        assert "refusing to deploy" in out, out
        assert "gearfall" in out, out
        assert "newest merge" in out, out
        assert netlify_log(root) == "", netlify_log(root)
        assert "PROD" not in out
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_missing_version_and_commit_blocks_deploy():
    root = new_root()
    try:
        row = game("plain", "plain", include=["index.html"])
        lsnap = os.path.join(root, "snaps", "launcher")
        os.makedirs(lsnap)
        lhead, ltree = fill_launcher(lsnap, [row])
        snap = os.path.join(root, "snaps", "plain")
        os.makedirs(snap)
        write(os.path.join(snap, "index.html"), "<!doctype html><title>Plain</title>")
        tree = snapshot_lib.stamp_snapshot(snap, hex40("e194c26", "f"))
        save_state(root, {
            "game-launcher": launcher_record(lsnap, lhead, ltree),
            "plain": {"prs": [
                {"number": 1, "merged": True, "status": "merged", "merge_sha": hex40("62e3d46", "a"),
                 "merged_at": "2026-12-17T00:00:00-05:00"},
                {"number": 2, "merged": False, "status": "preview built", "head_sha": None,
                 "tree_sha": tree, "tree_snapshot": snap, "base_sha": hex40("62e3d46", "a"),
                 "preview_built_at": "2026-12-18T10:00:00-05:00"},
            ]},
        })
        r = run_build(root, [])
        out = r.stdout + "\n" + r.stderr
        assert r.returncode != 0, out
        assert "refusing to deploy" in out, out
        assert "plain: neither a version nor a commit to display" in out, out
        assert netlify_log(root) == "", netlify_log(root)
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_saved_merge_files_are_included_when_preview_failed():
    root = new_root()
    try:
        row = game("gearfall", "gearfall", include=["index.html"])
        lsnap = os.path.join(root, "snaps", "launcher")
        os.makedirs(lsnap)
        lhead, ltree = fill_launcher(lsnap, [row])
        good = os.path.join(root, "uploads", "gearfall-7e98c35")
        os.makedirs(good)
        write(os.path.join(good, "index.html"), "<!doctype html><title>Gearfall</title>NEW GEAR")
        write(os.path.join(good, "package.json"), '{"version":"0.3.1"}\n')
        head = hex40("7e98c35", "b")
        tree = snapshot_lib.stamp_snapshot(good, head)
        old = os.path.join(root, "uploads", "gearfall-5816e63")
        os.makedirs(old)
        write(os.path.join(old, "index.html"), "<!doctype html>OLD GEAR")
        write(os.path.join(old, "package.json"), '{"version":"0.2.0"}\n')
        old_head = hex40("5816e63", "c")
        old_tree = snapshot_lib.stamp_snapshot(old, old_head)
        clone = os.path.join(root, "arcade-src", "gearfall")
        clone_sha = git_commit(clone, "index.html", "<!doctype html>CLONE GEAR")
        merge_sha = hex40("6b3f620", "d")
        if merge_sha == clone_sha or merge_sha[:7] == clone_sha[:7]:
            merge_sha = hex40("6b3f621", "d")
        old_merge = hex40("8262c9e", "e")
        save_state(root, {
            "game-launcher": launcher_record(lsnap, lhead, ltree),
            "gearfall": {
                "main_source": {"pr": 3, "snapshot": old, "merge_sha": old_merge},
                "prs": [
                    {"number": 3, "merged": True, "status": "merged", "merge_sha": old_merge,
                     "merge_tree_sha": old_tree, "tree_sha": old_tree, "head_sha": old_head,
                     "tree_snapshot": old, "merged_at": "2026-12-17T12:00:00-05:00"},
                    {"number": 4, "merged": True, "status": "merged", "merge_sha": merge_sha,
                     "merge_tree_sha": tree, "merge_tree": tree, "head_sha": None, "tree_snapshot": None,
                     "tree_sha": None, "merged_at": "2026-12-18T08:24:00-05:00"},
                ],
            },
        })
        r = run_build(root, ["--dry-run"])
        out = r.stdout + "\n" + r.stderr
        assert r.returncode == 0, out
        built = site_text(root, "gearfall/index.html")
        assert "NEW GEAR" in built, built
        assert "OLD GEAR" not in built and "CLONE GEAR" not in built
        info = json.loads(site_text(root, "arcade-build.json"))
        row_out = next(g for g in info["games"] if g["slug"] == "gearfall")
        assert row_out["version"] == "0.3.1", row_out
        assert row_out["sha"] == merge_sha[:7], row_out
        assert netlify_log(root) == ""
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_merged_event_records_saved_files_after_failed_preview():
    root = new_root()
    try:
        good = os.path.join(root, "uploads", "gearfall-7e98c35")
        os.makedirs(good)
        write(os.path.join(good, "index.html"), "<!doctype html>NEW GEAR")
        head = hex40("7e98c35", "b")
        tree = snapshot_lib.stamp_snapshot(good, head)
        wrong = os.path.join(root, "uploads", "gearfall-aaaaaaa")
        os.makedirs(wrong)
        write(os.path.join(wrong, "index.html"), "<!doctype html>WRONG")
        snapshot_lib.stamp_snapshot(wrong, hex40("aaaaaaa", "c"))
        merge_sha = hex40("6b3f620", "d")
        old_merge = hex40("8262c9e", "e")
        save_state(root, {"gearfall": {
            "main_source": {"pr": 3, "from_pr": 3, "snapshot": "/tmp/does-not-exist-pr3", "merge_sha": old_merge},
            "prs": [{
                "number": 4, "merged": False, "status": "preview failed", "head_sha": None,
                "tree_snapshot": None, "tree_sha": None,
            }],
        }})
        write(os.path.join(root, "build-latest.sh"), "#!/bin/bash\necho stub >> \"$GITGUY_ROOT/bl-calls.log\"\nexit 0\n")
        os.chmod(os.path.join(root, "build-latest.sh"), 0o755)
        env = os.environ.copy()
        env["GITGUY_ROOT"] = root
        env["GITGUY_LOGDIR"] = os.path.join(root, "logs")
        env["GITGUY_UPLOADS"] = os.path.join(root, "uploads")
        r = subprocess.run(
            [sys.executable, HANDLER, "--event", "merged", "--repo", "gearfall", "--pr", "4",
             "--merge-sha", merge_sha, "--merge-tree", tree],
            cwd=root, env=env, capture_output=True, text=True, timeout=60)
        out = r.stdout + "\n" + r.stderr
        assert r.returncode == 0, out
        assert "(main source)" in out, out
        state = json.load(open(os.path.join(root, "state.json"), encoding="utf-8"))
        pr = state["repos"]["gearfall"]["prs"][0]
        src = state["repos"]["gearfall"]["main_source"]
        assert pr["merged"] is True
        assert pr["tree_snapshot"] == good, pr
        assert pr["head_sha"] == head, pr
        assert pr["tree_sha"] == tree
        assert src["pr"] == 4 and src["snapshot"] == good, src
        assert src["merge_sha"] == merge_sha
        assert "preview build had not succeeded" in src["how"]
        assert "does-not-exist-pr3" not in src["snapshot"]
    finally:
        shutil.rmtree(root, ignore_errors=True)


def shovel_snapshot(root, vite_js):
    snap = os.path.join(root, "snaps", "shovel-pr")
    os.makedirs(os.path.join(snap, "vendor"), exist_ok=True)
    shutil.copytree(FAKE_VITE, os.path.join(snap, "vendor", "fake-vite"))
    write(os.path.join(snap, "vendor", "fake-vite", "vite.js"), vite_js)
    os.chmod(os.path.join(snap, "vendor", "fake-vite", "vite.js"), 0o755)
    write(os.path.join(snap, "index.html"), "<!doctype html><title>Shovel Guy</title><h1>Frost Caves</h1>\n")
    write(os.path.join(snap, "package.json"), json.dumps({
        "name": "shovel-guy", "version": "0.2.0", "private": True,
        "scripts": {"build": "vite build"},
        "devDependencies": {"vite": "file:vendor/fake-vite"},
    }))
    # No site/ folder: the committed tree is the Vite source.
    head = hex40("e194c26", "1")
    tree = snapshot_lib.stamp_snapshot(snap, head)
    return snap, head, tree


def shovel_main(root):
    snap = os.path.join(root, "snaps", "shovel-main")
    os.makedirs(os.path.join(snap, "site"), exist_ok=True)
    write(os.path.join(snap, "site", "index.html"), "<!doctype html><title>Shovel Guy</title>OLD MAIN\n")
    write(os.path.join(snap, "site", "package.json"), '{"version":"0.1.1"}\n')
    head = hex40("62e3d46", "2")
    tree = snapshot_lib.stamp_snapshot(snap, head)
    return snap, head, tree


def test_open_vite_pr_without_site_is_included():
    root = new_root()
    try:
        row = game("shovel-guy", "shovel-guy", dir="site")
        lsnap = os.path.join(root, "snaps", "launcher")
        os.makedirs(lsnap)
        lhead, ltree = fill_launcher(lsnap, [row])
        pr_snap, pr_head, pr_tree = shovel_snapshot(root, open(os.path.join(FAKE_VITE, "vite.js"), encoding="utf-8").read())
        main_snap, main_head, main_tree = shovel_main(root)
        main_sha = hex40("62e3d46", "3")
        save_state(root, {
            "game-launcher": launcher_record(lsnap, lhead, ltree),
            "shovel-guy": {"prs": [
                {"number": 2, "merged": True, "status": "merged", "merge_sha": main_sha,
                 "merge_tree_sha": main_tree, "merge_tree": main_tree, "tree_sha": main_tree,
                 "head_sha": main_head, "tree_snapshot": main_snap, "merged_at": "2026-12-17T12:00:00-05:00"},
                {"number": 3, "merged": False, "status": "preview built", "head_sha": pr_head,
                 "tree_sha": pr_tree, "tree_snapshot": pr_snap, "base_sha": main_sha,
                 "preview_built_at": "2026-12-18T11:00:00-05:00"},
            ]},
        })
        r = run_build(root, ["--dry-run"])
        out = r.stdout + "\n" + r.stderr
        assert r.returncode == 0, out
        built = site_text(root, "shovel-guy/index.html")
        assert "Frost Caves" in built, built
        assert "OLD MAIN" not in built
        info = json.loads(site_text(root, "arcade-build.json"))
        row_out = next(g for g in info["games"] if g["slug"] == "shovel-guy")
        assert row_out["version"] == "0.2.0", row_out
        man = json.loads(site_text(root, "latest.json"))
        got = next(g for g in man["games"] if g["slug"] == "shovel-guy")
        assert got["source"] == "PR #3", got
        assert got["sha"] == pr_head
        assert netlify_log(root) == ""
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_open_vite_pr_that_cannot_build_blocks_deploy():
    root = new_root()
    try:
        row = game("shovel-guy", "shovel-guy", dir="site")
        lsnap = os.path.join(root, "snaps", "launcher")
        os.makedirs(lsnap)
        lhead, ltree = fill_launcher(lsnap, [row])
        failing = "#!/usr/bin/env node\nprocess.stderr.write('vite exploded\\n'); process.exit(1);\n"
        pr_snap, pr_head, pr_tree = shovel_snapshot(root, failing)
        main_snap, main_head, main_tree = shovel_main(root)
        main_sha = hex40("62e3d46", "3")
        save_state(root, {
            "game-launcher": launcher_record(lsnap, lhead, ltree),
            "shovel-guy": {"prs": [
                {"number": 2, "merged": True, "status": "merged", "merge_sha": main_sha,
                 "merge_tree_sha": main_tree, "tree_sha": main_tree, "head_sha": main_head,
                 "tree_snapshot": main_snap, "merged_at": "2026-12-17T12:00:00-05:00"},
                {"number": 3, "merged": False, "status": "preview built", "head_sha": pr_head,
                 "tree_sha": pr_tree, "tree_snapshot": pr_snap, "base_sha": main_sha,
                 "preview_built_at": "2026-12-18T11:00:00-05:00"},
            ]},
        })
        r = run_build(root, [])
        out = r.stdout + "\n" + r.stderr
        assert r.returncode != 0, out
        assert "shovel-guy" in out and "vite build failed" in out, out
        assert "refusing to deploy" in out, out
        assert "OLD MAIN" not in out
        assert netlify_log(root) == "", netlify_log(root)
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_fetch_pr_finds_fmt_helper_and_it_rewrites_the_listing():
    helper = os.path.join(WATCH, "work", "fmt-tree-shas.py")
    assert os.path.isfile(helper)
    stub_root = tempfile.mkdtemp(prefix="fmt-find-")
    try:
        bindir = os.path.join(stub_root, "bin")
        os.makedirs(bindir)
        write(os.path.join(bindir, "git"), "#!/bin/sh\nexit 1\n")
        os.chmod(os.path.join(bindir, "git"), 0o755)
        env = os.environ.copy()
        env["PATH"] = bindir + os.pathsep + env.get("PATH", "")
        env["GITHUB_READ_TOKEN"] = "not-a-real-token"
        r = subprocess.run(
            ["sh", "-x", os.path.join(WATCH, "fetch-pr.sh"), "fmtrepo", "1", "a" * 40, "main"],
            env=env, capture_output=True, text=True)
        trace = r.stdout + "\n" + r.stderr
        assert helper in trace, trace
        assert r.returncode != 0
    finally:
        shutil.rmtree(stub_root, ignore_errors=True)

    td = tempfile.mkdtemp(prefix="fmt-tree-")
    try:
        work = os.path.join(td, "src")
        os.makedirs(work)
        subprocess.check_call(["git", "init", "-q", "-b", "main"], cwd=work)
        write(os.path.join(work, "index.html"), "<!doctype html>hi\n")
        subprocess.check_call(["git", "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], cwd=work)
        subprocess.check_call(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x"], cwd=work)
        sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=work, text=True).strip()
        tree = subprocess.check_output(["git", "rev-parse", "HEAD^{tree}"], cwd=work, text=True).strip()
        cache = os.path.join(td, "cache")
        gitdir = os.path.join(cache, "fmt-sample.git")
        subprocess.check_call(["git", "clone", "-q", "--bare", work, gitdir])
        snap = os.path.join(td, "snap")
        os.makedirs(snap)
        archive = subprocess.check_output(["git", "--git-dir", gitdir, "archive", sha])
        subprocess.run(["tar", "-x", "-C", snap], input=archive, check=True)
        raw = subprocess.check_output(["git", "--git-dir", gitdir, "ls-tree", "-r", sha], text=True)
        write(os.path.join(snap, "TREE-SHAS.txt"), raw)
        env = os.environ.copy()
        env["GITGUY_GIT_CACHE"] = cache
        got = subprocess.run(
            [sys.executable, helper, snap, "fmt-sample", sha, tree, "4", "feat/x"],
            env=env, capture_output=True, text=True)
        assert got.returncode == 0, got.stderr + got.stdout
        text = open(os.path.join(snap, "TREE-SHAS.txt"), encoding="utf-8").read()
        assert "intended commit: " + sha in text
        assert "git tree object sha: " + tree in text
        assert text.startswith("TREE SNAPSHOT, NOT A REAL GIT COMMIT\n")
        hdr, rows = snapshot_lib.read_rows(snap)
        assert snapshot_lib.header_head(hdr) == sha
        assert snapshot_lib.header_tree(hdr) == tree
        assert rows and all(row[3] == "MATCH" for row in rows)
        assert any(row[0] == "index.html" for row in rows)
    finally:
        shutil.rmtree(td, ignore_errors=True)


SECRET_NAMES = (
    "GITHUB_READ_TOKEN", "NETLIFY_AUTH_TOKEN", "LAUNCHPAD_PASSWORD",
    "LAUNCHPAD_TEST_PASSWORD", "GEMINI_API_KEY", "CLOUDFLARE_API_TOKEN",
)


def handler_env(root, bindir=None):
    env = os.environ.copy()
    for name in SECRET_NAMES:
        env.pop(name, None)
    env["GITGUY_ROOT"] = root
    env["GITGUY_LOGDIR"] = os.path.join(root, "logs")
    env["GITGUY_UPLOADS"] = os.path.join(root, "uploads")
    env["GITGUY_GIT_CACHE"] = os.path.join(root, "git-cache")
    os.makedirs(env["GITGUY_LOGDIR"], exist_ok=True)
    os.makedirs(env["GITGUY_UPLOADS"], exist_ok=True)
    os.makedirs(env["GITGUY_GIT_CACHE"], exist_ok=True)
    if bindir:
        env["PATH"] = bindir + os.pathsep + env.get("PATH", "")
    return env


def run_handler(root, args, stdin=None, bindir=None):
    return subprocess.run(
        [sys.executable, HANDLER] + args,
        cwd=root, env=handler_env(root, bindir),
        input=stdin, capture_output=True, text=True, timeout=60)


def test_unsafe_branch_and_base_names_are_rejected():
    root = tempfile.mkdtemp(prefix="refs-")
    try:
        marker = os.path.join(root, "pwn-marker")
        sha = "a" * 40
        cases = [
            ["--branch", "x$(touch %s)" % marker],
            ["--base", "main;id"],
            ["--base", "main`id`"],
            ["--branch", "a/../b"],
            ["--branch", "foo.lock"],
            ["--branch=-x"],
        ]
        for extra in cases:
            args = ["--event", "pushed", "--repo", "sample", "--pr", "1", "--sha", sha] + extra
            r = run_handler(root, args)
            out = r.stdout + "\n" + r.stderr
            assert r.returncode == 4, (extra, r.returncode, out)
            assert "bad --" in out, out
            assert not os.path.exists(marker), marker
        r = run_handler(root, ["--meta-stdin", "--dry-run"], stdin=json.dumps({
            "repo": "sample", "pr": 1, "event": "pushed", "sha": sha,
            "branch": "x$(touch %s)" % marker, "base": "main",
        }))
        assert r.returncode == 4, r.stderr
        assert not os.path.exists(marker)
        r = run_handler(root, ["--meta-stdin", "--dry-run"], stdin="nope")
        assert r.returncode == 4
        assert "not valid JSON" in (r.stdout + r.stderr)
        r = run_handler(root, ["--event", "pushed", "--repo", "sample", "--pr", "1", "--prod"])
        assert r.returncode == 4
        assert "REFUSED" in (r.stdout + r.stderr)
        save_state(root, {})
        r = run_handler(root, ["--event", "pushed", "--repo", "sample", "--pr", "1", "--sha", sha,
                               "--branch", "claude/project-thread-af3vav-172", "--base", "main"])
        out = r.stdout + "\n" + r.stderr
        assert r.returncode == 0, out
        assert "NEEDS SITE" in out, out
        assert "bad --" not in out
        save_state(root, {"sample": {"prs": []}})
        r = run_handler(root, ["--meta-stdin", "--force-dry-run"], stdin=json.dumps({
            "repo": "sample", "pr": 1, "event": "pushed", "sha": sha,
            "head_repo": "someone/sample",
        }))
        assert r.returncode == 0, r.stderr
        assert "SKIPPED fork" in r.stdout
        refused = subprocess.run(["bash", BUILD, "--prod"], capture_output=True, text=True)
        assert refused.returncode != 0
        assert "refusing argument" in (refused.stdout + refused.stderr)
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_pr_test_run_does_not_receive_secrets():
    import importlib.util
    root = tempfile.mkdtemp(prefix="secrets-")
    snap = os.path.join(root, "snap")
    os.makedirs(snap)
    write(os.path.join(snap, "package.json"), json.dumps({
        "name": "dummy", "version": "0.0.1", "scripts": {"test": "node planted.js"},
    }))
    write(os.path.join(snap, "planted.js"), textwrap.dedent("""\
        const names = %s;
        const seen = names.filter((n) => process.env[n] !== undefined);
        console.log("ENVSEEN=" + JSON.stringify(seen));
        console.log("HOME=" + (process.env.HOME || ""));
        console.log("XDG=" + (process.env.XDG_CONFIG_HOME || ""));
        console.log("# pass 3");
        console.log("# fail 0");
    """) % json.dumps(list(SECRET_NAMES)))
    parent_home = os.environ.get("HOME", "")
    fakes = {name: "fake-secret-%s" % name for name in SECRET_NAMES}
    for name, value in fakes.items():
        os.environ[name] = value
    try:
        spec = importlib.util.spec_from_file_location("hpe_sandbox", HANDLER)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        summary = mod.run_tests(snap, os.path.join(root, "work"))
        assert summary == "3 passed, 0 failed", summary
        assert mod.STRICT_TESTS_RE.match(summary)
        for value in fakes.values():
            assert value not in summary
        home = mod.new_sandbox_home()
        env = mod.pr_sandbox_env(home)
        for name in SECRET_NAMES:
            assert name not in env
        assert env["HOME"] == home
        assert env["HOME"] != parent_home
        assert env["XDG_CONFIG_HOME"].startswith(home)
        proc = subprocess.run(
            ["node", "planted.js"], cwd=snap, env=env, capture_output=True, text=True)
        out = proc.stdout
        assert "ENVSEEN=[]" in out, out
        assert "HOME=" + home in out
        for value in fakes.values():
            assert value not in out
        mod.cleanup_sandboxes()
    finally:
        for name in SECRET_NAMES:
            os.environ.pop(name, None)
        shutil.rmtree(root, ignore_errors=True)


def test_stale_head_does_not_change_state():
    root = tempfile.mkdtemp(prefix="stale-")
    try:
        bindir = os.path.join(root, "bin")
        os.makedirs(bindir)
        remote = os.path.join(root, "remote-head")
        real = shutil.which("git")
        write(os.path.join(bindir, "git"), textwrap.dedent("""\
            #!/bin/sh
            for a in "$@"; do
              if [ "$a" = "ls-remote" ]; then
                if [ -s "$REMOTE_HEAD_FILE" ]; then
                  printf '%%s\\t%%s\\n' "$(cat "$REMOTE_HEAD_FILE")" "${@: -1}"
                fi
                exit 0
              fi
              if [ "$a" = "fetch" ]; then
                echo "fetch blocked" >&2
                exit 1
              fi
            done
            exec %s "$@"
        """) % real)
        os.chmod(os.path.join(bindir, "git"), 0o755)
        env = handler_env(root, bindir)
        env["REMOTE_HEAD_FILE"] = remote
        newer = "b" * 40
        older = "c" * 40
        save_state(root, {"sample": {"prs": [{
            "number": 4, "head_sha": newer, "status": "preview built",
            "previous_heads": [older],
        }]}})
        before = open(os.path.join(root, "state.json"), "rb").read()
        write(remote, "d" * 40)
        r = subprocess.run(
            [sys.executable, HANDLER, "--event", "pushed", "--repo", "sample", "--pr", "4", "--sha", older],
            cwd=root, env=env, capture_output=True, text=True, timeout=60)
        out = r.stdout + "\n" + r.stderr
        assert r.returncode == 3, out
        assert "HEAD MOVED" in out
        assert open(os.path.join(root, "state.json"), "rb").read() == before

        write(remote, "")
        r = subprocess.run(
            [sys.executable, HANDLER, "--event", "pushed", "--repo", "sample", "--pr", "4", "--sha", older],
            cwd=root, env=env, capture_output=True, text=True, timeout=60)
        out = r.stdout + "\n" + r.stderr
        assert r.returncode == 3, out
        assert "older head already replaced" in out
        assert open(os.path.join(root, "state.json"), "rb").read() == before

        work = os.path.join(root, "src")
        os.makedirs(work)
        subprocess.check_call(["git", "init", "-q", "-b", "main"], cwd=work)
        write(os.path.join(work, "f"), "one\n")
        subprocess.check_call(["git", "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], cwd=work)
        subprocess.check_call(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "old"], cwd=work)
        old_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=work, text=True).strip()
        write(os.path.join(work, "f"), "two\n")
        subprocess.check_call(["git", "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], cwd=work)
        subprocess.check_call(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "new"], cwd=work)
        new_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=work, text=True).strip()
        gitdir = os.path.join(root, "git-cache", "sample.git")
        subprocess.check_call(["git", "clone", "-q", "--bare", work, gitdir])
        subprocess.check_call(["git", "--git-dir", gitdir, "update-ref", "refs/pr/4", new_sha])
        save_state(root, {"sample": {"prs": [{
            "number": 4, "head_sha": new_sha, "status": "preview built",
        }]}})
        before = open(os.path.join(root, "state.json"), "rb").read()
        r = subprocess.run(
            [sys.executable, HANDLER, "--event", "pushed", "--repo", "sample", "--pr", "4", "--sha", old_sha],
            cwd=root, env=env, capture_output=True, text=True, timeout=60)
        out = r.stdout + "\n" + r.stderr
        assert r.returncode == 3, out
        assert "ancestor" in out or "last fetched head" in out, out
        assert open(os.path.join(root, "state.json"), "rb").read() == before
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_merge_without_readable_tree_does_not_replace_main():
    root = tempfile.mkdtemp(prefix="merge-tree-")
    try:
        bindir = os.path.join(root, "bin")
        os.makedirs(bindir)
        real = shutil.which("git")
        write(os.path.join(bindir, "git"), "#!/bin/sh\nfor a in \"$@\"; do [ \"$a\" = fetch ] && exit 1; done\nexec %s \"$@\"\n" % real)
        os.chmod(os.path.join(bindir, "git"), 0o755)
        write(os.path.join(root, "build-latest.sh"), "#!/bin/bash\nexit 0\n")
        os.chmod(os.path.join(root, "build-latest.sh"), 0o755)
        old = "/snapshots/older-main"
        save_state(root, {"sample": {
            "main_source": {"pr": 1, "snapshot": old, "merge_sha": "b" * 40},
            "prs": [{"number": 2, "merged": False, "status": "preview built", "head_sha": "c" * 40}],
        }})
        before = open(os.path.join(root, "state.json"), "rb").read()
        dry = run_handler(root, ["--event", "merged", "--repo", "sample", "--pr", "2",
                                 "--merge-sha", "d" * 40, "--dry-run"], bindir=bindir)
        assert dry.returncode == 0, dry.stderr
        assert "DRY RUN" in dry.stdout
        assert open(os.path.join(root, "state.json"), "rb").read() == before
        live = run_handler(root, ["--event", "merged", "--repo", "sample", "--pr", "2",
                                  "--merge-sha", "d" * 40], bindir=bindir)
        out = live.stdout + "\n" + live.stderr
        assert live.returncode == 0, out
        assert "(main source)" not in live.stdout
        state = json.load(open(os.path.join(root, "state.json"), encoding="utf-8"))
        assert state["repos"]["sample"]["main_source"]["snapshot"] == old
        assert state["repos"]["sample"]["prs"][0]["merged"] is True
        errors = json.load(open(os.path.join(root, "last-errors.json"), encoding="utf-8"))
        assert any(e.get("kind") == "merge_tree_unreadable" for e in errors["errors"])
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_gate_failure_stays_out_of_the_ship_list():
    root = tempfile.mkdtemp(prefix="gate-view-")
    try:
        sha_bad = "e" * 40
        sha_ok = "f" * 40
        save_state(root, {"sample": {"prs": [
            {"number": 1, "head_sha": sha_bad, "status": "gate check failed",
             "preview_deploy_id": "dep-bad", "gate_check_failed": True,
             "preview_url": "https://bad--example.netlify.app", "npm_test": "1 passed, 1 failed"},
            {"number": 2, "head_sha": sha_ok, "status": "preview built, shipcheck pending",
             "preview_deploy_id": "dep-ok", "gate_check_failed": False,
             "preview_url": "https://ok--example.netlify.app", "npm_test": "3 passed, 0 failed",
             "preview_built_at": "2026-12-18T12:00:00-05:00"},
        ]}})
        r = run_handler(root, ["--refresh-views-only"])
        assert r.returncode == 0, r.stderr
        pending = json.load(open(os.path.join(root, "pending-shipcheck.json"), encoding="utf-8"))
        nums = [item["pr"] for item in pending["pending"]]
        assert 1 not in nums, pending
        assert 2 in nums, pending
        previews = open(os.path.join(root, "latest-previews.md"), encoding="utf-8").read()
        assert "gate check failed" in previews
    finally:
        shutil.rmtree(root, ignore_errors=True)


TESTS = [
    test_fetch_pr_finds_fmt_helper_and_it_rewrites_the_listing,
    test_block_reasons_and_saved_tree,
    test_skipped_game_blocks_deploy,
    test_missing_version_and_commit_blocks_deploy,
    test_saved_merge_files_are_included_when_preview_failed,
    test_merged_event_records_saved_files_after_failed_preview,
    test_open_vite_pr_without_site_is_included,
    test_open_vite_pr_that_cannot_build_blocks_deploy,
    test_unsafe_branch_and_base_names_are_rejected,
    test_pr_test_run_does_not_receive_secrets,
    test_stale_head_does_not_change_state,
    test_merge_without_readable_tree_does_not_replace_main,
    test_gate_failure_stays_out_of_the_ship_list,
]


def main():
    failed = 0
    for fn in TESTS:
        try:
            fn()
        except Exception:
            failed += 1
            print("FAIL", fn.__name__)
            traceback.print_exc()
        else:
            print("ok", fn.__name__)
    print("%d passed, %d failed" % (len(TESTS) - failed, failed))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
