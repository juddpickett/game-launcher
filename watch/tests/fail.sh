cd /tmp/gitguy-scratch
export GITGUY_ROOT=/tmp/gitguy-scratch/root GITGUY_LOGDIR=/tmp/gitguy-scratch/log
export PATH=/tmp/gitguy-scratch/bin:$PATH
H=$GITGUY_ROOT/handle-pr-event.py
# stub build-latest in scratch root only
cat > $GITGUY_ROOT/build-latest.sh <<'EOF'
#!/bin/bash
echo "stub build-latest $*" >> /tmp/gitguy-scratch/bl-calls.log
for a in "$@"; do [ "$a" = "--dry-run" ] && exit 0; done
[ -f /tmp/gitguy-scratch/bl-fail ] && { echo "stub failure" >&2; exit 1; }
exit 0
EOF
chmod +x $GITGUY_ROOT/build-latest.sh
# the dry-run staging check needs work/latest; keep symlinks
reset_state() { cp /workspace/gitguy/state.json $GITGUY_ROOT/state.json; rm -f $GITGUY_ROOT/last-errors.json; cp /workspace/bot-logs/personal/gitguy/2026-12.md $GITGUY_LOGDIR/2026-12.md; }
show_pending() { python3 -c "
import json;d=json.load(open('$GITGUY_ROOT/pending-shipcheck.json'));print('pending',len(d['pending']),[(x['repo'],x['pr'],x['short_sha'],x['tests']) for x in d['pending'] if x['repo']=='gearfall'])"; }
show_err() { python3 -c "
import json;d=json.load(open('$GITGUY_ROOT/last-errors.json'));[print('  err:',e['at'],e['repo'],e['pr'],e['sha'],e['event'],e['exit_code'],e['kind'],e['reason']) for e in d['errors']]"; }

echo "===== A: non-401 (http 200) on gearfall PR 3"
reset_state
G=$(python3 -c "import json;s=json.load(open('$GITGUY_ROOT/state.json'));print([p for p in s['repos']['gearfall']['prs'] if p['number']==3][0]['head_sha'])")
echo $G > remote-head
STUB_HTTP=200 python3 $H --event pushed --repo gearfall --pr 3 --sha $G --force-dry-run >/dev/null 2>&1
# force-dry-run does not deploy; run real (stubbed) path by clearing deploy id
python3 - <<PY
import json
p="$GITGUY_ROOT/state.json"; s=json.load(open(p))
for e in s['repos']['gearfall']['prs']:
    if e['number']==3: e.pop('preview_deploy_id',None)
json.dump(s,open(p,'w'),indent=2)
PY
STUB_HTTP=200 python3 $H --event pushed --repo gearfall --pr 3 --sha $G; echo "exit=$?"
show_err; show_pending
python3 -c "
import json;s=json.load(open('$GITGUY_ROOT/state.json'))
for e in s['repos']['gearfall']['prs']:
  if e['number']==3: print('  entry status=',e.get('status'),'gate_check_failed=',e.get('gate_check_failed'),'http=',e.get('gate_http'))"
tail -2 $GITGUY_LOGDIR/2026-12.md | cut -c1-150
grep -A6 'Recent errors' $GITGUY_ROOT/latest-previews.md

echo "===== B: build-latest fails after preview"
reset_state
python3 - <<PY
import json
p="$GITGUY_ROOT/state.json"; s=json.load(open(p))
for e in s['repos']['gearfall']['prs']:
    if e['number']==3: e.pop('preview_deploy_id',None)
json.dump(s,open(p,'w'),indent=2)
PY
touch bl-fail
STUB_HTTP=401 python3 $H --event pushed --repo gearfall --pr 3 --sha $G; echo "exit=$?"
rm -f bl-fail
show_err
tail -2 $GITGUY_LOGDIR/2026-12.md | cut -c1-150

echo "===== C: happy path stubbed 401"
reset_state
python3 - <<PY
import json
p="$GITGUY_ROOT/state.json"; s=json.load(open(p))
for e in s['repos']['gearfall']['prs']:
    if e['number']==3: e.pop('preview_deploy_id',None)
json.dump(s,open(p,'w'),indent=2)
PY
STUB_HTTP=401 python3 $H --event pushed --repo gearfall --pr 3 --sha $G; echo "exit=$?"
show_pending

echo "===== D: stale older sha (moto-racer-eb PR 4 older head fc5e5fc), remote unreadable"
reset_state; rm -f remote-head
cp $GITGUY_ROOT/state.json state.before
python3 $H --event pushed --repo moto-racer-eb --pr 4 --sha fc5e5fcddb3fcc1b50ff490d58a720918f374921; echo "exit=$?"
cmp $GITGUY_ROOT/state.json state.before && echo "scratch state unchanged"
echo "===== D2: stale: remote head differs, non-dry, duplicate sha"
echo 3d876e3961c1f130efe9ed3e50b0157e9843e604 > remote-head
python3 $H --event pushed --repo sower-parables --pr 17 --sha 36e9f8ff195372300e5f5a8f274071ca40c27728; echo "exit=$?"
cmp $GITGUY_ROOT/state.json state.before && echo "scratch state unchanged"
show_err
echo "===== E: merged event without --merge-tree (fetch stubbed to fail)"
python3 $H --event merged --repo gearfall --pr 2 --merge-sha eca1e8c144f7231bcea1c3ad5e6e1bb8613c7dd1 --dry-run; echo "exit=$?"
cat git-calls.log | sort | uniq -c
cat netlify-calls.log | sort | uniq -c
