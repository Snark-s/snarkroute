import json,sys
sys.path.insert(0,"/home/serge/apps/Ember/consumer")
import ember_client as e
try:
 if not e.KEY.is_file():
  print("no consumer key");sys.exit(0)
 addr=str(e.chain("account","--key",e.KEY)).strip()
 n,s=e.network()
 rpc=n.get("access",{}).get("rpc")
 data=e.chain("query","--rpc",rpc,"--path","/account/"+addr)
 print(json.dumps({"account_prefix":addr[:12],"balance":data.get("balance"),"stake":data.get("stake"),"nonce":data.get("nonce"),"site_account_present":bool(s.get("site_account")),"faucet_attempted":(e.STATE/"faucet").exists(),"fund_attempted":(e.STATE/"fund").exists()},ensure_ascii=False))
except Exception as err:print(type(err).__name__,str(err)[:250])
