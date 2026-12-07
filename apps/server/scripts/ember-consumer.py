#!/usr/bin/env python3
"""Ember public TESTNET consumer, isolated from the serving node."""
import argparse, base64, hashlib, json, os, re, subprocess, sys, time, urllib.request
from pathlib import Path

HOME = Path("/home/serge/apps/Ember")
ROOT = HOME / "consumer"
KEY = ROOT / "consumer.key"
STATE = ROOT / "state"
CHAIN = HOME / "runtime-v0.10.5/bin/emberchain"
NETWORK_URL = "https://emberinfer.org/network.json"
MCP_URL = "https://relay.emberinfer.org/mcp"
CHAIN_ID = "ember-testnet-1"
BASIC = "ember-qwen2.5-1.5b-unified-v1"
STRONG = "ember-qwen3.6-35b-a3b-fp8-unified-v1"

def fail(s):
    raise RuntimeError(s)
def json_url(url, payload=None, timeout=25):
    headers = {"User-Agent":"WorkshopEmberTestnet/1","Accept":"application/json"}
    if payload is not None:
        headers["Content-Type"]="application/json"
    req=urllib.request.Request(url,data=None if payload is None else json.dumps(payload,ensure_ascii=False).encode(),
       headers=headers,method="GET" if payload is None else "POST")
    with urllib.request.urlopen(req,timeout=timeout) as reply:
        data=reply.read(2_000_001)
        if len(data)>2_000_000: fail("Oversized upstream reply")
        return json.loads(data)
def mcp(name, args=None):
    if name not in ("network_status","faucet_claim","inference","get_trace"): fail("Unsupported Ember operation")
    obj=json_url(MCP_URL,{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":name,"arguments":args or {}}},timeout=240 if name=="inference" else 25)
    if obj.get("error"): fail("MCP: "+str(obj["error"])[:250])
    r=obj.get("result") or {}
    data=r.get("content") or []
    if not data or not isinstance(data[0],dict):fail("Malformed MCP response")
    if r.get("isError"):fail("Ember rejected: "+str(data[0].get("text",""))[:250])
    return json.loads(data[0].get("text","{}"))
def network():
    n=json_url(NETWORK_URL)
    s=mcp("network_status")
    if (n.get("ledger",{}).get("chain_id")!=CHAIN_ID or s.get("chain_id")!=CHAIN_ID or n.get("public_testnet")!="active" or n.get("status")!="public-testnet-live" or "valueless" not in str(n.get("spark",{}).get("testnet","")).lower()):fail("Not the expected public TESTNET")
    return n,s
def chain(*args):
    if not CHAIN.is_file():fail("Verified emberchain CLI unavailable")
    p=subprocess.run([str(CHAIN),*map(str,args)],capture_output=True,text=True,timeout=35,check=True)
    try:return json.loads(p.stdout)
    except ValueError:return p.stdout.strip()
def init():
    os.umask(0o077)
    ROOT.mkdir(mode=0o700,parents=True,exist_ok=True)
    ROOT.chmod(0o700)
    STATE.mkdir(mode=0o700,parents=True,exist_ok=True)
    if not KEY.exists():chain("keygen","--out",KEY)
    if not KEY.is_file():fail("Key generation failed")
    KEY.chmod(0o600)
    addr=str(chain("account","--key",KEY)).strip()
    if not re.fullmatch(r"[0-9a-f]{64}",addr):fail("Unexpected account address")
    return addr
def reserve(name):
    path=STATE/name
    try:
        with os.fdopen(os.open(path,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600),"w") as file:
            file.write("attempted "+str(int(time.time())))
    except FileExistsError:fail("This step was attempted. Inspect the ledger before any retry.")
def cmd_doctor():
    print("Ember standalone TESTNET consumer; independent of the serving node")
    print("Separate key:",KEY.is_file())
    print("Faucet attempted:",(STATE/"faucet").exists())
    print("Transfer attempted:",(STATE/"fund").exists())
    try:
        n,s=network()
        print("Chain:",s.get("chain_id"))
        print("Models:",", ".join(str(p.get("id")) for p in s.get("profiles",[]) if p.get("available")))
    except Exception as exc:print("MCP unavailable:",str(exc)[:220])
def cmd_faucet():
    addr=init()
    network()
    reserve("faucet")
    r=mcp("faucet_claim",{"address":addr})
    print("TESTNET faucet:",json.dumps({k:r.get(k) for k in ("amount","unit","network","value")},ensure_ascii=False))
def cmd_fund():
    addr=init()
    n,s=network()
    site=n.get("site_account") or s.get("site_account")
    if not isinstance(site,str) or not re.fullmatch(r"[0-9a-f]{64}",site):fail("Invalid site credit account")
    rpc=n.get("access",{}).get("rpc")
    if rpc not in ("http://relay.emberinfer.org:39657","http://relay2.emberinfer.org:39661"):fail("Unknown RPC")
    a=chain("query","--rpc",rpc,"--path","/account/"+addr)
    if not isinstance(a,dict) or int(a.get("balance",0))<1000:fail("Not enough TESTNET faucet balance")
    nonce=int(a["nonce"])+1
    reserve("fund")
    action=json.dumps({"type":"transfer","to":site,"amount":1000},separators=(",",":"))
    receipt=chain("tx","--rpc",rpc,"--chain-id",CHAIN_ID,"--key",KEY,"--nonce",nonce,"--action",action)
    print("TESTNET transfer of 0.001 Spark:",json.dumps(receipt,ensure_ascii=False)[:1200])
def cmd_topup():
    """One explicitly requested fixed-size TESTNET credit transfer; never auto-retry.

    A durable nonce marker prevents duplicates after ambiguous RPC timeouts.
    Repeating a successful top-up requires a new button click and a new nonce.
    """
    addr=init()
    n,s=network()
    site=n.get("site_account") or s.get("site_account")
    if not isinstance(site,str) or not re.fullmatch(r"[0-9a-f]{64}",site):fail("Invalid site credit account")
    rpc=n.get("access",{}).get("rpc")
    if rpc not in ("http://relay.emberinfer.org:39657","http://relay2.emberinfer.org:39661"):fail("Unknown RPC")
    a=chain("query","--rpc",rpc,"--path","/account/"+addr)
    if not isinstance(a,dict) or int(a.get("balance",0))<1000:fail("Not enough valueless TESTNET Spark in the separate consumer wallet")
    nonce=int(a["nonce"])+1
    reserve("topup_nonce_"+str(nonce))
    action=json.dumps({"type":"transfer","to":site,"amount":1000},separators=(",",":"))
    receipt=chain("tx","--rpc",rpc,"--chain-id",CHAIN_ID,"--key",KEY,"--nonce",nonce,"--action",action)
    print("TESTNET site credit top-up: 1000 sub transferred. Receipt follows.")
    print(json.dumps(receipt,ensure_ascii=False)[:1200])

def cmd_models():
    _, s=network()
    profiles=s.get("profiles",[])
    models=[{"id":p["id"],"label":p.get("name") or p.get("label") or p["id"]}
            for p in profiles if isinstance(p,dict) and p.get("available") is True
            and isinstance(p.get("id"),str) and re.fullmatch(r"ember-[a-zA-Z0-9._-]{1,110}",p["id"])]
    print(json.dumps({"models":models},ensure_ascii=False))
def cmd_chat(prompt,max_tokens,model_id):
    if not KEY.is_file():fail("First create a separate consumer identity")
    if not (1<=len(prompt)<=3000 and 1<=max_tokens<=4096):fail("Prompt/token cap exceeded")
    addr=init()
    _,s=network()
    profile=model_id
    if not any(p.get("id")==profile and p.get("available") for p in s.get("profiles",[])):fail("Selected model is not available")
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    model=Ed25519PrivateKey.from_private_bytes(KEY.read_bytes()[:32])
    messages=[{"role":"user","content":prompt}]
    canonical=json.dumps(messages,separators=(",",":"),sort_keys=True,ensure_ascii=False)
    signature_text="ember-web/mcp-inference/v1\n"+addr+"\n"+profile+"\n"+hashlib.sha256(canonical.encode()).hexdigest()+"\n"+str(max_tokens)
    body={"address":addr,"model":profile,"messages":messages,"max_tokens":max_tokens,
        "pubkey":base64.b64encode(model.public_key().public_bytes_raw()).decode(),
        "signature":base64.b64encode(model.sign(signature_text.encode())).decode()}
    result=mcp("inference",body)
    answer=result.get("content") or result.get("text") or result.get("output") or result
    print("=== RESPONSE ===")
    print(answer if isinstance(answer,str) else json.dumps(answer,ensure_ascii=False))
    print("=== RECEIPT ===")
    print(json.dumps({k:result.get(k) for k in ("request_id","settlement") if k in result},ensure_ascii=False))
    # A read-only on-chain trace for the SAME request, never a second inference.
    request_id=result.get("request_id")
    if isinstance(request_id,str) and re.fullmatch(r"[a-zA-Z0-9_-]{16,128}",request_id):
        try:
            trace=mcp("get_trace",{"request_id":request_id})
            generation=trace.get("generation") or {}
            settlement=trace.get("settlement") or {}
            if not isinstance(generation,dict):generation={}
            if not isinstance(settlement,dict):settlement={}
            usage={
                "input_tokens":generation.get("input_tokens"),
                "output_tokens":generation.get("output_tokens"),
                "reasoning_tokens":generation.get("reasoning_tokens"),
                "fee_sub":settlement.get("actual"),
                "settlement_state":settlement.get("state"),
            }
            print("=== USAGE ===")
            print(json.dumps(usage,ensure_ascii=False))
        except Exception:
            # Successful model text must remain successful even if trace is unavailable.
            pass
if __name__=="__main__":
    p=argparse.ArgumentParser()
    sub=p.add_subparsers(dest="action",required=True)
    for name in ("doctor","init","faucet","fund","topup"):sub.add_parser(name)
    sub.add_parser("models")
    c=sub.add_parser("chat");c.add_argument("prompt");c.add_argument("--max-tokens",type=int,default=2048);c.add_argument("--model",required=True)
    opts=p.parse_args()
    try:
        if opts.action=="doctor":cmd_doctor()
        elif opts.action=="init":print("Separate consumer:",init()[:12]+"…")
        elif opts.action=="faucet":cmd_faucet()
        elif opts.action=="fund":cmd_fund()
        elif opts.action=="topup":cmd_topup()
        elif opts.action=="models":cmd_models()
        elif opts.action=="chat":cmd_chat(opts.prompt,opts.max_tokens,opts.model)
    except Exception as exc:
        print("ERROR:",str(exc)[:320],file=sys.stderr)
        sys.exit(2)
