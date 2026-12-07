#!/usr/bin/env python3
"""Read-only Ember TESTNET finance snapshot for Workshop.

Only the public ledger is queried. This never accesses the node identity key,
never transfers Spark and never claims to know the gateway's private prepaid
site-credit accounting, for which there is no supported read-only MCP tool.
"""
import json
import re
import sys
from pathlib import Path

EMBUR_HOME=Path("/home/serge/apps/Ember")
sys.path.insert(0,str(EMBUR_HOME/"consumer"))
import ember_client as e

def account_from_ledger(rpc,address):
    value=e.chain("query","--rpc",rpc,"--path","/account/"+address)
    if not isinstance(value,dict):
        raise RuntimeError("Non-object ledger account response")
    result={}
    for field in ("balance","stake"):
        raw=value.get(field)
        if isinstance(raw,bool) or not isinstance(raw,(int,str)):
            raise RuntimeError("Invalid account "+field)
        number=int(raw)
        if number<0 or number>2**53-1:
            raise RuntimeError("Invalid account "+field)
        result[field]=number
    result["address_prefix"]=address[:12]
    return result

def load_node_address():
    # The public address is recorded in the verified installer status,
    # not in any key/config file.
    text=(EMBUR_HOME/"STATUS.md").read_text(encoding="utf-8")
    found=re.search(r"Address\s+\x60([a-fA-F0-9]{64})\x60",text)
    if not found:
        raise RuntimeError("Public node address not found in STATUS.md")
    return found.group(1).lower()

def main():
    if not e.KEY.is_file():
        raise RuntimeError("Ember consumer key has not been initialized")
    network,status=e.network()
    rpc=network.get("access",{}).get("rpc")
    if rpc not in ("http://relay.emberinfer.org:39657","http://relay2.emberinfer.org:39661"):
        raise RuntimeError("Unrecognized public ledger RPC")
    consumer_address=str(e.chain("account","--key",e.KEY)).strip().lower()
    if not re.fullmatch(r"[a-f0-9]{64}",consumer_address):
        raise RuntimeError("Invalid consumer public address")
    node_address=load_node_address()
    consumer=account_from_ledger(rpc,consumer_address)
    node=account_from_ledger(rpc,node_address)
    result={
        "network":"ember-testnet-1",
        "unit":"sub",
        "sub_per_spark":1000000,
        "consumer":consumer,
        "node":node,
        "gateway_credit":{
            "available":None,
            "source":"unavailable",
            "reason":"The public MCP tool list has no per-consumer prepaid site-credit getter"
        }
    }
    print(json.dumps(result,ensure_ascii=False,separators=(",",":")))

if __name__=="__main__":
    try: main()
    except Exception as exc:
        print("ERROR: "+str(exc)[:280],file=sys.stderr)
        sys.exit(2)
