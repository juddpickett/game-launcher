# usage: fmt-tree-shas.py <snapshot-dir> <repo> <commit> <tree> <pr> <branch>
# Rewrites a raw `git ls-tree -r` TREE-SHAS.txt (from fetch-pr.sh) into the header+table format build-latest.sh verifies.
# The git cache defaults to /workspace/uploads/git-cache on the gitguy computer. GITGUY_GIT_CACHE is the same override fetch-pr.sh uses.
import sys,subprocess,os
snap,repo,commit,tree,pr,branch=sys.argv[1:7]
G=os.path.join(os.environ.get('GITGUY_GIT_CACHE') or '/workspace/uploads/git-cache','%s.git'%repo)
parents=subprocess.run(['git','--git-dir',G,'log','-1','--format=%P',commit],capture_output=True,text=True).stdout.strip()
raw=subprocess.run(['git','--git-dir',G,'ls-tree','-r',commit],capture_output=True,text=True).stdout
rows=[]
for l in raw.splitlines():
    meta,path=l.split('\t',1); mode,typ,blob=meta.split()
    if typ!='blob' or mode=='120000': continue
    h=subprocess.run(['git','hash-object',os.path.join(snap,path)],capture_output=True,text=True).stdout.strip()
    rows.append((path,blob,os.path.getsize(os.path.join(snap,path)),'MATCH' if h==blob else 'FAIL'))
out=["TREE SNAPSHOT, NOT A REAL GIT COMMIT","repo: juddpickett/"+repo,"intended commit: "+commit,"git tree object sha: "+tree,
"parent commits: "+parents,"branch: "+branch,"PR: https://github.com/juddpickett/%s/pull/%s"%(repo,pr),
"source: read-only git fetch of refs/pull/%s/head via fetch-pr.sh (token via GIT_ASKPASS)."%pr,
"files: %d; matched: %d; failed: %d"%(len(rows),sum(r[3]=='MATCH' for r in rows),sum(r[3]!='MATCH' for r in rows)),"",
"path\texpected_blob_sha\tsize\tstatus"]
out+=["\t".join(map(str,r)) for r in rows]
open(os.path.join(snap,'TREE-SHAS.txt'),'w').write("\n".join(out)+"\n")
print(len(rows),'rows; failed',sum(r[3]!='MATCH' for r in rows),'parent',parents)
