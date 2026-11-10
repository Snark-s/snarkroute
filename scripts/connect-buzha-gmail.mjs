#!/usr/bin/env node
/**
 * One-time Gmail OAuth authorization for Buzha, using a Google Desktop OAuth client.
 * Never logs credentials, access tokens or refresh tokens.
 * Usage: node scripts/connect-buzha-gmail.mjs path/to/google-desktop-client.json
 * Google Cloud: enable Gmail API, configure OAuth consent screen and test user if needed.
 */
import { readFile, mkdir, open } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const clientFile=process.argv[2];
if (!clientFile) { console.error('Usage: node scripts/connect-buzha-gmail.mjs <Google Desktop OAuth client JSON>'); process.exit(2); }
const target=process.env.BUZHA_GMAIL_OAUTH_FILE || 'Y:/Приложения/Бужа/data/secrets/gmail-oauth.json';
const wanted='buzha.studio@gmail.com';
const consent='https://accounts.google.com/o/oauth2/v2/auth';
const scopes=['https://www.googleapis.com/auth/gmail.readonly','https://www.googleapis.com/auth/gmail.send'];
const client=JSON.parse(await readFile(resolve(clientFile),'utf8')).installed;
if (!client?.client_id||!client?.client_secret) throw Error('Need OAuth Desktop application credentials, not a service account.');
const state=randomBytes(24).toString('hex');
let done=false;
const server=createServer();
const incoming=new Promise((accept,reject)=>{
 server.on('request',async(req,res)=>{
  const url=new URL(req.url||'/', 'http://localhost');
  if(url.pathname!='/callback'){res.writeHead(404).end();return;}
  if(url.searchParams.get('state')!==state){res.writeHead(403).end('State mismatch');return;}
  const code=url.searchParams.get('code');
  if(!code){res.writeHead(400).end('Google access was not granted');reject(Error('Google OAuth consent missing'));return;}
  res.writeHead(200,{'content-type':'text/plain; charset=utf-8'}).end('Google authorization received. You may close this tab.');
  accept(code);
 });
 server.once('error',reject);
});
server.listen(0,'127.0.0.1');
await new Promise(r=>server.once('listening',r));
const port=server.address().port;
const redirect='http://127.0.0.1:'+port+'/callback';
const url=new URL(consent);
for(const [k,v] of Object.entries({client_id:client.client_id,redirect_uri:redirect,response_type:'code',scope:scopes.join(' '),access_type:'offline',prompt:'consent',state}))url.searchParams.set(k,v);
console.log('Open this Google authorization link and choose '+wanted+':\n'+url+'\n');
let timer;
const timeout=new Promise((_, reject)=>{timer=setTimeout(()=>reject(Error("OAuth authorization timed out")),180000);});
try {
 const code=await Promise.race([incoming,timeout]);
 const response=await fetch('https://oauth2.googleapis.com/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({code,client_id:client.client_id,client_secret:client.client_secret,redirect_uri:redirect,grant_type:'authorization_code'}),signal:AbortSignal.timeout(15000)});
 if(!response.ok)throw Error('Google OAuth token exchange failed ('+response.status+')');
 const grant=await response.json();
 if(!grant.refresh_token||!grant.access_token)throw Error('Google did not provide an offline refresh token.');
 const allowed=new Set((grant.scope||'').split(/\s+/));
 if(!scopes.every(scope=>allowed.has(scope)))throw Error('Both gmail.readonly and gmail.send scopes must be approved.');
 const profile=await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile',{headers:{authorization:'Bearer '+grant.access_token},signal:AbortSignal.timeout(15000)});
 if(!profile.ok)throw Error('Gmail API did not accept the authorization ('+profile.status+')');
 const identity=await profile.json();
 if(identity.emailAddress?.toLowerCase()!==wanted)throw Error('Wrong Google account. Not storing a grant for '+String(identity.emailAddress||'unknown'));
 await mkdir(dirname(target),{recursive:true});
 const f=await open(target,'wx',0o600);
 try {await f.writeFile(JSON.stringify({client_id:client.client_id,client_secret:client.client_secret,refresh_token:grant.refresh_token})+'\n','utf8');} finally {await f.close();}
 done=true;
 console.log('Gmail OAuth connected: '+wanted+'. Grant saved to private local file; tokens were not printed.');
} finally {
 clearTimeout(timer);
 server.close();
 if(!done)console.error('No credentials were saved. Gmail API remains disconnected.');
}
