cd /tmp/gitguy-scratch
export GITGUY_ROOT=/tmp/gitguy-scratch/root GITGUY_LOGDIR=/tmp/gitguy-scratch/log
H=$GITGUY_ROOT/handle-pr-event.py
SHA=36e9f8ff195372300e5f5a8f274071ca40c27728
rm -f /tmp/pwn
echo "== branch injection"; python3 $H --event pushed --repo sower-parables --pr 17 --sha $SHA --branch 'x$(touch /tmp/pwn)' --dry-run; echo "exit=$?"
echo "== base injection"; python3 $H --event pushed --repo sower-parables --pr 17 --sha $SHA --base 'main;id' --dry-run; echo "exit=$?"
echo "== base backtick"; python3 $H --event pushed --repo sower-parables --pr 17 --sha $SHA --base 'main`id`' --dry-run; echo "exit=$?"
echo "== branch .."; python3 $H --event pushed --repo sower-parables --pr 17 --sha $SHA --branch 'a/../b' --dry-run; echo "exit=$?"
echo "== branch .lock"; python3 $H --event pushed --repo sower-parables --pr 17 --sha $SHA --branch 'foo.lock' --dry-run; echo "exit=$?"
echo "== branch -x"; python3 $H --event pushed --repo sower-parables --pr 17 --sha $SHA --branch -- '-x' --dry-run; echo "exit=$?"
ls -la /tmp/pwn 2>&1 | head -1
echo "== meta-stdin injection"; python3 $H --meta-stdin --dry-run <<'EOF'
{"repo":"sower-parables","pr":17,"event":"pushed","sha":"36e9f8ff195372300e5f5a8f274071ca40c27728","branch":"x$(touch /tmp/pwn)","base":"main"}
EOF
echo "exit=$?"
ls -la /tmp/pwn 2>&1 | head -1
echo "== meta-stdin bad json"; echo 'nope' | python3 $H --meta-stdin --dry-run; echo "exit=$?"
echo "== meta-stdin valid branch, dry run (may hit remote check stub)"; echo $SHA > /tmp/gitguy-scratch/remote-head
PATH=/tmp/gitguy-scratch/bin:$PATH python3 $H --meta-stdin --force-dry-run <<'EOF'
{"repo":"sower-parables","pr":17,"event":"pushed","sha":"36e9f8ff195372300e5f5a8f274071ca40c27728","branch":"claude/project-thread-af3vav-172","base":"main","head_repo":"juddpickett/sower-parables"}
EOF
echo "exit=$?"
echo "== meta-stdin fork"; PATH=/tmp/gitguy-scratch/bin:$PATH python3 $H --meta-stdin --force-dry-run <<'EOF'
{"repo":"sower-parables","pr":17,"event":"pushed","sha":"36e9f8ff195372300e5f5a8f274071ca40c27728","head_repo":"someone/sower-parables"}
EOF
echo "exit=$?"
cat /tmp/gitguy-scratch/root/last-errors.json | python3 -c "import json,sys; d=json.load(sys.stdin); [print(e['exit_code'],e['kind'],e['reason']) for e in d['errors']]"
