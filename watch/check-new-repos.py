#!/usr/bin/env python3
"""check-new-repos.py - helper for Gitguy's "New repo check" routine.

usage: check-new-repos.py [--repos-json '<json array>'] [--record-asked] [--dry-run]
Reads a JSON array of repo names (or {"name": ...} objects) from --repos-json or stdin.
Non-list input is rejected with exit 1. Names and owners match case-insensitively.
Read-only by default; --record-asked writes asked_repos and must be used only AFTER Judd has been told.
Prints "NO NEW REPOS" or "NEW REPOS: a, b". Never contacts GitHub itself.
"""
import argparse, fcntl, json, os, sys, tempfile

ROOT = os.environ.get("GITGUY_ROOT") or "/workspace/gitguy"
STATE = ROOT + "/state.json"
STATE_LOCK = ROOT + "/.state.lock"
BASELINE = [
    "game-launcher", "falling-tablets", "sower-parables", "mini-mischief", "more-mini-mischief", "daily-duel",
    "liquid-sort", "liquid-sort-bible", "scroll-road", "word-duel", "reversal-gold", "othello", "spark", "2-by-2",
    "se-training", "cisco-training", "netapp-training", "verse-race", "reversal-daily", "sprocket3d", "bible-9s",
    "casting-lots", "larder-ladder", "moto-racer-eb", "moto-racer-fp", "shovel-guy", "gearfall", "star-fighter",
    "bible-snaps",
]

def norm(x):
    if isinstance(x, dict):
        x = x.get("full_name") or x.get("name") or ""
    x = str(x).strip()
    if "/" in x:
        owner, name = x.split("/", 1)
        if owner.lower() != "juddpickett":
            return None
        x = name
    return x or None

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repos-json")
    ap.add_argument("--record-asked", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    raw = a.repos_json if a.repos_json is not None else sys.stdin.read()
    try:
        data = json.loads(raw)
    except Exception:
        print("FAILED: input is not valid JSON", file=sys.stderr); return 1
    if isinstance(data, dict):
        key = "repos" if "repos" in data else ("items" if "items" in data else None)
        if key is None or not isinstance(data[key], list):
            print("FAILED: expected a JSON array of repo names (or an object with a 'repos'/'items' array)", file=sys.stderr); return 1
        data = data[key]
    if not isinstance(data, list):
        print("FAILED: expected a JSON array of repo names", file=sys.stderr); return 1
    state = json.load(open(STATE))
    known = {str(x).lower() for x in (set(BASELINE) | set(state.get("repos", {}).keys()) | set(state.get("asked_repos") or []) | set(state.get("declined_repos") or []))}
    new = []
    for x in data:
        n = norm(x)
        if n and n.lower() not in known and n.lower() not in {x.lower() for x in new}:
            new.append(n)
    if new and a.record_asked and not a.dry_run:
        with open(STATE_LOCK, "a") as lf:
            fcntl.flock(lf, fcntl.LOCK_EX)
            raw_s = open(STATE).read()
            s = json.loads(raw_s)
            asked = s.setdefault("asked_repos", [])
            for n in new:
                if n.lower() not in {str(x).lower() for x in asked}:
                    asked.append(n)
            new_s = json.dumps(s, indent=2) + ("\n" if raw_s.endswith("\n") else "")
            fd, tmp = tempfile.mkstemp(prefix="state.json.tmp-cnr-", dir=ROOT)
            with os.fdopen(fd, "w") as f:
                f.write(new_s)
            if open(STATE).read() != raw_s:
                os.unlink(tmp); print("FAILED: state.json changed; not written", file=sys.stderr); return 1
            os.replace(tmp, STATE)
    print("NEW REPOS: " + ", ".join(new) if new else "NO NEW REPOS")
    return 0

if __name__ == "__main__":
    sys.exit(main())
