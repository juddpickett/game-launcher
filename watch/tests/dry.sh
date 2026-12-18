cd /tmp/gitguy-scratch
export GITGUY_ROOT=/tmp/gitguy-scratch/root GITGUY_LOGDIR=/tmp/gitguy-scratch/log
export PATH=/tmp/gitguy-scratch/bin:$PATH
H=$GITGUY_ROOT/handle-pr-event.py
which netlify curl git
SHA=36e9f8ff195372300e5f5a8f274071ca40c27728
echo $SHA > remote-head
echo "== meta-stdin valid, force dry run"
python3 $H --meta-stdin --force-dry-run <<'EOF'
{"repo":"sower-parables","pr":17,"event":"pushed","sha":"36e9f8ff195372300e5f5a8f274071ca40c27728","branch":"claude/project-thread-af3vav-172","base":"main","head_repo":"juddpickett/sower-parables"}
EOF
echo "exit=$?"
echo "== stale: remote head differs"
echo 3d876e3961c1f130efe9ed3e50b0157e9843e604 > remote-head
cp $GITGUY_ROOT/state.json /tmp/gitguy-scratch/state.before
python3 $H --event pushed --repo sower-parables --pr 17 --sha $SHA --force-dry-run; echo "exit=$?"
python3 $H --event pushed --repo sower-parables --pr 17 --sha $SHA; echo "exit=$?"
cmp $GITGUY_ROOT/state.json /tmp/gitguy-scratch/state.before && echo "scratch state unchanged"
echo "== older sha recorded as previous head of same PR (ancestor), remote unreadable"
rm -f remote-head
python3 - <<'PY'
import json
p="/tmp/gitguy-scratch/root/state.json"
s=json.load(open(p))
for e in s["repos"]["gearfall"]["prs"]:
    print("gearfall", e.get("number"), e["head_sha"][:7], e.get("merged"), e.get("status"))
PY
