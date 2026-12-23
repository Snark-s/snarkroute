#!/usr/bin/env node
// Reads the live state of the two tasks this one was told to wait for, and checks their branches against main.
const { execFileSync } = require('node:child_process');
const ids = ['t-20261220-66a21d23', 't-20261220-bfd33a48'];
const token = process.env.SNARKROUTE_AGENT_TOKEN || '';
(async () => {
  for (const id of ids) {
    let api = 'нет ответа';
    try {
      const res = await fetch(`http://127.0.0.1:4317/api/agent-ops/tasks/${id}`, { headers: { 'x-snarkroute-agent-token': token } });
      const body = await res.text();
      api = `${res.status} ${body.slice(0, 200)}`;
    } catch (err) { api = `ошибка запроса: ${err.message}`; }
    let branch = 'ветки нет';
    try {
      const head = execFileSync('git', ['rev-parse', `agent/${id}`], { encoding: 'utf8' }).trim();
      let merged = 'нет';
      try { execFileSync('git', ['merge-base', '--is-ancestor', head, 'main']); merged = 'да'; } catch { merged = 'нет'; }
      branch = `head ${head.slice(0, 8)}, предок main: ${merged}`;
    } catch { /* no such branch in this worktree */ }
    console.log(`${id}: API ${api} | ${branch}`);
  }
})();
