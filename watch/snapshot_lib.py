"""Shared checks for a saved PR folder (files + TREE-SHAS.txt).

Used by build-latest.sh and handle-pr-event.py. Re-hashes the saved files and
rebuilds the git tree. Does not talk to GitHub and does not read tokens.
"""
import os
import re
import subprocess
import tempfile

SHA_RE = re.compile(r"^[0-9a-f]{40}$")


def first_git_sha(value):
    if not value:
        return None
    m = re.search(r"\b([0-9a-f]{40})\b", str(value), re.I)
    return m.group(1).lower() if m else None


def blob_sha(path):
    r = subprocess.run(["git", "hash-object", "--no-filters", path], capture_output=True, text=True)
    sha = (r.stdout or "").strip().lower()
    return sha if r.returncode == 0 and SHA_RE.match(sha) else None


def read_rows(snap):
    """Return (header, rows) from TREE-SHAS.txt, or (None, None).

    rows are (path, sha, size, status). Accepts the labeled table and raw ls-tree lines.
    """
    p = os.path.join(snap or "", "TREE-SHAS.txt")
    if not snap or not os.path.isfile(p):
        return None, None
    hdr, rows, intable = {}, [], False
    for line in open(p, encoding="utf-8", errors="replace").read().split("\n"):
        if not line.strip():
            continue
        parts = line.split("\t")
        if line.startswith("path\texpected_blob_sha"):
            intable = True
            continue
        if len(parts) >= 4 and first_git_sha(parts[1]) and parts[-1].strip() in ("MATCH", "FAIL", "MISSING", "SKIP"):
            rows.append((parts[0], first_git_sha(parts[1]), parts[2], parts[-1].strip()))
            intable = True
            continue
        if len(parts) >= 2 and " blob " in parts[0]:
            bits = parts[0].split()
            sha = first_git_sha(bits[-1] if bits else "")
            path = parts[-1]
            if sha and path:
                rows.append((path, sha, "", "MATCH"))
            continue
        if not intable:
            m = re.match(r"([A-Za-z ]+):\s*(.*)$", line)
            if m:
                hdr[m.group(1).strip().lower()] = m.group(2).strip()
    return hdr, rows


def compute_tree(snap, rows):
    """git write-tree for the listed files. None if a file is missing or its hash differs."""
    if not rows:
        return None
    with tempfile.TemporaryDirectory() as td:
        gitdir, index = os.path.join(td, "g"), os.path.join(td, "index")
        env = {**os.environ, "GIT_DIR": gitdir, "GIT_INDEX_FILE": index}
        r = subprocess.run(["git", "init", "--bare", "--quiet", gitdir], capture_output=True)
        if r.returncode != 0:
            return None
        n = 0
        for path, sha, size, status in rows:
            if path == "TREE-SHAS.txt" or not sha:
                continue
            fp = os.path.join(snap, path)
            if os.path.islink(fp) or not os.path.isfile(fp):
                return None
            expect = first_git_sha(sha)
            r = subprocess.run(["git", "hash-object", "-w", "--no-filters", fp], env=env, capture_output=True, text=True)
            if r.returncode != 0 or first_git_sha(r.stdout) != expect:
                return None
            mode = "100755" if os.access(fp, os.X_OK) else "100644"
            r = subprocess.run(["git", "update-index", "--add", "--cacheinfo", "%s,%s,%s" % (mode, expect, path)], env=env, capture_output=True)
            if r.returncode != 0:
                return None
            n += 1
        if n == 0:
            return None
        r = subprocess.run(["git", "write-tree"], env=env, capture_output=True, text=True)
        tree = first_git_sha(r.stdout)
        return tree if r.returncode == 0 else None


def header_tree(hdr):
    if not hdr:
        return None
    return first_git_sha(hdr.get("git tree object sha") or hdr.get("intended git tree object sha"))


def header_head(hdr):
    if not hdr:
        return None
    return first_git_sha(hdr.get("intended commit"))


def verify_saved_against_merge_tree(snap, merge_tree):
    """Return (ok, reason, head_sha, tree_sha).

    The folder's files must hash-match TREE-SHAS.txt, and the tree those files
    make must equal merge_tree. The folder's intended commit does not have to
    be the merge commit: a squash merge keeps the pull request's tree.
    """
    expect = first_git_sha(merge_tree)
    if not expect:
        return False, "merge tree missing", None, None
    if not snap or not os.path.isdir(snap):
        return False, "snapshot missing", None, None
    hdr, rows = read_rows(snap)
    if not rows:
        return False, "TREE-SHAS.txt missing", None, None
    bad = [r for r in rows if r[0] != "TREE-SHAS.txt" and r[3] != "MATCH"]
    if bad:
        return False, "incomplete snapshot (%s)" % bad[0][0], None, None
    tree = compute_tree(snap, rows)
    if not tree:
        return False, "saved files do not match TREE-SHAS.txt", None, None
    claimed = header_tree(hdr)
    if claimed and claimed != tree:
        return False, "TREE-SHAS.txt tree does not match the files", None, None
    if tree != expect:
        return False, "saved tree %s does not match merge tree %s" % (tree[:7], expect[:7]), header_head(hdr), tree
    n = len([r for r in rows if r[0] != "TREE-SHAS.txt"])
    return True, "saved files match merge tree (%d files)" % n, header_head(hdr), tree


def saved_snapshot_dirs(uploads, repo):
    """Directories named <repo>-<7 to 40 hex chars> under the uploads folder."""
    if not uploads or not repo or not os.path.isdir(uploads):
        return []
    if not re.match(r"^[A-Za-z0-9._-]+$", repo):
        return []
    rx = re.compile("^" + re.escape(repo) + "-[0-9a-f]{7,40}$")
    out = []
    try:
        names = sorted(os.listdir(uploads))
    except OSError:
        return []
    for name in names:
        if not rx.match(name):
            continue
        path = os.path.join(uploads, name)
        if os.path.isdir(path):
            out.append(path)
    return out


def block_reasons(skipped, included):
    """Why the latest test build must not deploy. An empty list means it may."""
    reasons, seen = [], set()

    def add(line):
        if line not in seen:
            seen.add(line)
            reasons.append(line)

    for s in skipped or []:
        slug = s.get("slug") or s.get("repo") or "?"
        add("%s: %s" % (slug, s.get("reason") or "skipped"))
    for g in included or []:
        slug = g.get("slug") or "?"
        if not g.get("present"):
            add("%s: missing from the built site" % slug)
        elif not (str(g.get("version") or "").strip() or str(g.get("sha") or "").strip()):
            add("%s: neither a version nor a commit to display" % slug)
    return reasons


def write_tree_shas(snap, head, tree, rows):
    """Write TREE-SHAS.txt in the labeled form both scripts already read."""
    lines = [
        "repo: test",
        "intended commit: %s" % head,
        "git tree object sha: %s" % tree,
        "path\texpected_blob_sha\tsize\tstatus",
    ]
    for path, sha, size, status in rows:
        lines.append("%s\t%s\t%s\t%s" % (path, sha, size, status))
    text = "\n".join(lines) + "\n"
    with open(os.path.join(snap, "TREE-SHAS.txt"), "w", encoding="utf-8") as f:
        f.write(text)


def stamp_snapshot(snap, head):
    """Hash the folder as it is now (except TREE-SHAS.txt) and return its tree sha."""
    rows = []
    for dirpath, dirs, files in os.walk(snap):
        dirs[:] = sorted(d for d in dirs if d not in (".git", "node_modules"))
        for name in sorted(files):
            if name == "TREE-SHAS.txt":
                continue
            fp = os.path.join(dirpath, name)
            if os.path.islink(fp) or not os.path.isfile(fp):
                continue
            rel = os.path.relpath(fp, snap).replace(os.sep, "/")
            sha = blob_sha(fp)
            if not sha:
                raise RuntimeError("could not hash " + rel)
            rows.append((rel, sha, str(os.path.getsize(fp)), "MATCH"))
    # Tree first, then the listing. The listing is not part of the tree.
    tree = compute_tree(snap, rows)
    if not tree:
        raise RuntimeError("could not write a tree for " + snap)
    write_tree_shas(snap, head, tree, rows)
    return tree
