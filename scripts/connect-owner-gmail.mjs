#!/usr/bin/env node
/**
 * One-time Gmail OAuth authorization of the OWNER's mailbox for the partner mailing (docs/partner-outreach.md).
 * The owner signs in himself; this script never logs credentials, access tokens or refresh tokens.
 * Usage: node scripts/connect-owner-gmail.mjs [path/to/google-desktop-client.json]
 * Without an argument it reuses the OAuth client (client id/secret only) of Buzha's existing Gmail grant;
 * Buzha's own refresh token is not read into the new grant and the two grants stay separate files.
 */
import { readFile, mkdir, open } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const target = process.env.OWNER_GMAIL_OAUTH_FILE || 'Y:/Приложения/Бужа/data/secrets/owner-gmail-oauth.json';
const buzhaGrant = process.env.BUZHA_GMAIL_OAUTH_FILE || 'Y:/Приложения/Бужа/data/secrets/gmail-oauth.json';
const wanted = 'sirano.d.bergerac@gmail.com';
// gmail.modify: read headers, apply the «Партнёры / исходящие предложения» label, list verified From addresses, send.
const scopes = ['https://www.googleapis.com/auth/gmail.modify'];
let client;
if (process.argv[2]) client = JSON.parse(await readFile(resolve(process.argv[2]), 'utf8')).installed;
else { const grant = JSON.parse(await readFile(buzhaGrant, 'utf8')); client = { client_id: grant.client_id, client_secret: grant.client_secret }; }
if (!client?.client_id || !client?.client_secret) throw Error('Need an OAuth Desktop application client (or Buzha\'s existing Gmail grant).');
const state = randomBytes(24).toString('hex');
let done = false;
const server = createServer();
const incoming = new Promise((accept, reject) => {
  server.on('request', (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname != '/callback') { res.writeHead(404).end(); return; }
    if (url.searchParams.get('state') !== state) { res.writeHead(403).end('State mismatch'); return; }
    const code = url.searchParams.get('code');
    if (!code) { res.writeHead(400).end('Google access was not granted'); reject(Error('Google OAuth consent missing: ' + (url.searchParams.get('error') || 'no code'))); return; }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('Google authorization received. You may close this tab.');
    accept(code);
  });
  server.once('error', reject);
});
server.listen(0, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const redirect = 'http://127.0.0.1:' + server.address().port + '/callback';
const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
for (const [k, v] of Object.entries({ client_id: client.client_id, redirect_uri: redirect, response_type: 'code', scope: scopes.join(' '), access_type: 'offline', prompt: 'consent', state })) url.searchParams.set(k, v);
console.log('Open this Google authorization link and sign in as ' + wanted + ':\n' + url + '\n');
let timer;
const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('OAuth authorization timed out (10 min)')), 600000); });
try {
  const code = await Promise.race([incoming, timeout]);
  const response = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code, client_id: client.client_id, client_secret: client.client_secret, redirect_uri: redirect, grant_type: 'authorization_code' }), signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw Error('Google OAuth token exchange failed (' + response.status + ')');
  const grant = await response.json();
  if (!grant.refresh_token || !grant.access_token) throw Error('Google did not provide an offline refresh token.');
  const allowed = new Set((grant.scope || '').split(/\s+/));
  if (!scopes.every(scope => allowed.has(scope))) throw Error('The gmail.modify permission must be approved.');
  const profile = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', { headers: { authorization: 'Bearer ' + grant.access_token }, signal: AbortSignal.timeout(15000) });
  if (!profile.ok) throw Error('Gmail API did not accept the authorization (' + profile.status + ')');
  const identity = await profile.json();
  if (identity.emailAddress?.toLowerCase() !== wanted) throw Error('Wrong Google account. Not storing a grant for ' + String(identity.emailAddress || 'unknown'));
  await mkdir(dirname(target), { recursive: true });
  const f = await open(target, 'wx', 0o600);
  try { await f.writeFile(JSON.stringify({ client_id: client.client_id, client_secret: client.client_secret, refresh_token: grant.refresh_token }) + '\n', 'utf8'); } finally { await f.close(); }
  done = true;
  console.log('Gmail OAuth connected: ' + wanted + '. Grant saved to a private local file; tokens were not printed. The daily partner mailing is now enabled.');
} finally {
  clearTimeout(timer);
  server.close();
  if (!done) console.error('No credentials were saved. The partner mailing stays disconnected.');
}
