cd /tmp/gitguy-scratch && for v in GITHUB_READ_TOKEN NETLIFY_AUTH_TOKEN LAUNCHPAD_PASSWORD LAUNCHPAD_TEST_PASSWORD GEMINI_API_KEY CLOUDFLARE_API_TOKEN; do if [ -n "${!v:-}" ]; then echo "$v is set in parent"; else echo "$v NOT set in parent"; fi; done; echo "HOME=$HOME"
GITGUY_ROOT=/tmp/gitguy-scratch/root GITGUY_LOGDIR=/tmp/gitguy-scratch/log python3 - <<'PY'
import importlib.util, sys, os, json, subprocess, base64
spec = importlib.util.spec_from_file_location("hpe", "/tmp/gitguy-scratch/root/handle-pr-event.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
wd = "/tmp/gitguy-scratch/testwd"; os.makedirs(wd, exist_ok=True)
res = m.run_tests("/tmp/gitguy-scratch/repo", wd)
print("SUMMARY STORED:", repr(res))
env = m.pr_sandbox_env(m.new_sandbox_home())
p = subprocess.run(["node","planted.js"], cwd="/tmp/gitguy-scratch/repo", env=env, capture_output=True, text=True)
out = p.stdout
for l in out.splitlines():
    if l.startswith(("ENVSEEN","HOME=","XDG=","HOMENET","ENVKEYS")): print(l)
b64 = [l for l in out.splitlines() if l and not l.startswith(("ENVSEEN","HOME=","XDG=","HOMENET","ENVKEYS","#"))]
dec = base64.b64decode(b64[0]).decode() if b64 else ""
print("base64 payload decodes to only separators (no secret values):", set(dec) <= {"|"})
m.cleanup_sandboxes()
print("strict check:", bool(m.STRICT_TESTS_RE.match(res)))
PY