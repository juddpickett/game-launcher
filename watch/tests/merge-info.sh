cd /tmp/gitguy-scratch
export GITGUY_ROOT=/tmp/gitguy-scratch/root GITGUY_LOGDIR=/tmp/gitguy-scratch/log
export PATH=/tmp/gitguy-scratch/bin:$PATH
H=$GITGUY_ROOT/handle-pr-event.py
cp /workspace/gitguy/state.json $GITGUY_ROOT/state.json; rm -f $GITGUY_ROOT/last-errors.json
# pick a merged gearfall PR whose recorded tree equals its head commit tree in the cache
python3 - <<'PY'
import json,subprocess
s=json.load(open('/tmp/gitguy-scratch/root/state.json'))
for p in s['repos']['gearfall']['prs']:
    if p.get('merged'):
        ms=p.get('merge_sha')
        t=subprocess.run(['git','--git-dir','/workspace/uploads/git-cache/gearfall.git','rev-parse',(ms or 'x')+'^{tree}'],capture_output=True,text=True).stdout.strip()
        print(p['number'], p['head_sha'][:7], 'merge', (ms or '')[:7], 'tree', (p.get('tree_sha') or '')[:7], 'mergecommit tree', t[:7], 'mt', (p.get('merge_tree_sha') or '')[:7])
PY
