#!/usr/bin/env bash
# Points the SHARED member proxy (PROXY_HOST/PORT/USERNAME/PASSWORD) at one IPRoyal entry taken from PROXYPOOL2, entirely on this server.
# Never prints a password. Refuses entry 1 (that is the LIVE TESTING proxy). Tests the proxy first; writes nothing if the test fails.
# Usage: sudo bash swap-member-proxy.sh 5        (entry number 2-5 from the pool list)   then:  systemctl restart thesystem
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this as root (sudo)."; exit 1; }
N="${1:?usage: swap-member-proxy.sh <entry 2-5>}"; ENVF=/etc/thesystem/env
[[ "$N" =~ ^[2-9]$ ]] || { echo "Entry must be 2 or higher. Entry 1 is the LIVE TESTING proxy and is never used for members."; exit 1; }
python3 - "$N" "$ENVF" <<'PY'
import sys, re, subprocess, shutil, time
n=int(sys.argv[1]); envf=sys.argv[2]
env={}
for l in open(envf):
    m=re.match(r"^([A-Z][A-Z0-9_]*)='(.*)'\s*$", l.rstrip("\n"))
    if m: env[m[1]]=m[2]
pool=env.get("PROXYPOOL2","").split()
if n>len(pool): sys.exit(f"The pool only has {len(pool)} entries.")
line=pool[n-1]; bare=re.sub(r"^(socks5h?|http|https)://","",line,flags=re.I)
host=port=user=pw=None
if "@" in bare:
    cred,hp=bare.rsplit("@",1); host,port=hp.split(":"); user,pw=cred.split(":",1)
else:
    p=bare.split(":"); host,port,user=p[0],p[1],p[2]; pw=":".join(p[3:])
if "'" in pw or "'" in user: sys.exit("Credentials contain a quote; cannot store safely. Nothing changed.")
def test(proto,prt):
    cfg=f'proxy = "{proto}://{host}:{prt}"\nproxy-user = "{user}:{pw}"\n'
    r=subprocess.run(["curl","-sS","-m","20","-K","-","-w","\\n%{http_code}","https://api.ipify.org"],input=cfg,capture_output=True,text=True)
    out=r.stdout.strip().split("\n"); return r.returncode==0 and out[-1]=="200", " ".join(out[:-1])[:20]
chosen=None
for prt in ([ "12324", port ] if port!="12324" else [port]):
    ok,ip=test("socks5h",prt)
    print(f"test socks5 on port {prt}: {'OK exit-ip '+ip if ok else 'failed'}")
    if ok: chosen=prt; break
if not chosen: sys.exit("This entry did not work as a SOCKS5 proxy. Nothing changed.")
bak=f"{envf}.bak-proxy-{int(time.time())}"; shutil.copy2(envf,bak)
keep=[l for l in open(envf) if not re.match(r"^(PROXY_HOST|PROXY_PORT|PROXY_USERNAME|PROXY_PASSWORD)=",l)]
keep+= [f"PROXY_HOST='{host}'\n",f"PROXY_PORT='{chosen}'\n",f"PROXY_USERNAME='{user}'\n",f"PROXY_PASSWORD='{pw}'\n"]
open(envf,"w").writelines(keep)
print(f"Shared member proxy now {host}:{chosen} (entry {n}). Old settings saved to {bak}.")
PY
chown root:thesystem "$ENVF"; chmod 640 "$ENVF"
echo "Now restart:  systemctl restart thesystem"
