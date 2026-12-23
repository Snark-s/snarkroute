#!/usr/bin/env node
// Refreshes the code graph for this worktree (graphify update .) and prints the tail of its output.
const { execFileSync } = require('node:child_process');
const exe = 'C:\\Users\\serge\\AppData\\Local\\Programs\\Python\\Python313\\Scripts\\graphify.exe';
try {
  const out = execFileSync(exe, ['update', '.'], { encoding: 'utf8', cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  console.log(out.trim().split('\n').slice(-6).join('\n'));
  console.log('graphify exit 0');
} catch (err) {
  console.log(`${err.stdout || ''}${err.stderr || ''}`.trim().split('\n').slice(-8).join('\n'));
  console.log('graphify exit', err.status);
  process.exitCode = 1;
}
