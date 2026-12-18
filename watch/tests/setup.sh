set -e
S=/tmp/gitguy-scratch; rm -rf $S; mkdir -p $S/root $S/log $S/bin $S/repo
cd /workspace/gitguy
cp -p handle-pr-event.py check-new-repos.py build-latest.sh fetch-pr.sh state.json $S/root/
cp -p /workspace/bot-logs/personal/gitguy/2026-12.md $S/log/
sha256sum state.json /workspace/bot-logs/personal/gitguy/2026-12.md > $S/baseline.sha
cat $S/baseline.sha
cat > $S/bin/git <<'EOF'
#!/bin/bash
for a in "$@"; do
  if [ "$a" = "ls-remote" ]; then
    ref="${@: -1}"; repo=$(echo "$@" | grep -o 'juddpickett/[A-Za-z0-9._-]*' | head -1)
    echo "ls-remote $repo $ref" >> /tmp/gitguy-scratch/git-calls.log
    if [ -f /tmp/gitguy-scratch/remote-head ]; then printf '%s\t%s\n' "$(cat /tmp/gitguy-scratch/remote-head)" "$ref"; fi
    exit 0
  fi
  if [ "$a" = "fetch" ]; then
    echo "fetch blocked in stub" >&2; echo "fetch $*" >> /tmp/gitguy-scratch/git-calls.log; exit 1
  fi
done
exec /usr/bin/git "$@"
EOF
cat > $S/bin/netlify <<'EOF'
#!/bin/bash
echo "netlify $*" >> /tmp/gitguy-scratch/netlify-calls.log
for a in "$@"; do case "$a" in *prod*) echo "PROD FLAG SEEN" >&2; exit 9;; esac; done
if [ "$1" = "deploy" ]; then echo '{"deploy_id":"stubdeploy0001","deploy_url":"https://stub--x.netlify.app"}'; exit 0; fi
if [ "$1" = "api" ]; then echo '{"state":"ready","site_id":"a746b999-aebf-466c-8a33-91bba2f83b9a","context":"deploy-preview"}'; exit 0; fi
exit 0
EOF
cat > $S/bin/curl <<'EOF'
#!/bin/bash
echo "${STUB_HTTP:-401}"
EOF
chmod +x $S/bin/*
R=$S/repo
cat > $R/package.json <<'EOF'
{"name":"dummy","version":"0.0.1","scripts":{"test":"node planted.js"}}
EOF
cat > $R/planted.js <<'EOF'
const fs=require('fs');
const names=['GITHUB_READ_TOKEN','NETLIFY_AUTH_TOKEN','LAUNCHPAD_PASSWORD','LAUNCHPAD_TEST_PASSWORD','GEMINI_API_KEY','CLOUDFLARE_API_TOKEN'];
const seen=names.filter(n=>process.env[n]!==undefined);
const home=process.env.HOME||'';
let homeNet=false; try{ fs.statSync(home+'/.config/netlify'); homeNet=true;}catch(e){}
let xdgNet=false; try{ fs.statSync((process.env.XDG_CONFIG_HOME||'')+'/netlify'); xdgNet=true;}catch(e){}
let absReadable=false; try{ fs.readFileSync('/home/box/.config/netlify/config.json'); absReadable=true;}catch(e){}
const leak=names.map(n=>process.env[n]||'').join('|');
console.log('ENVSEEN='+JSON.stringify(seen));
console.log('HOME='+home);
console.log('XDG='+process.env.XDG_CONFIG_HOME);
console.log('HOMENET='+homeNet+' XDGNET='+xdgNet+' ABSREADABLE='+absReadable);
console.log('ENVKEYS='+Object.keys(process.env).sort().join(','));
console.log(Buffer.from(leak).toString('base64'));
console.log('# pass 3'); console.log('# fail 0');
EOF
echo '<html><meta name="version" content="0.0.1"></html>' > $R/index.html
ls $S $S/bin
