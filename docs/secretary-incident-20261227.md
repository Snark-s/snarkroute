# Secretary incident: Hydrogen to Codex, 2026-12-27

This is a short ASCII-name evidence note for the independent Acceptor. The
observations below were read from the primary local records, not copied from an
executor report:

- task: `t-20261227-c6fe447a`
- turn: `41f66519-8ddf-40a0-a46e-51334a4ab42f`
- owner message: `2026-12-27T20:25:51.284Z` UTC (`23:25:51` MSK)
- task record: `Y:/Процесс/SnarkRoute/apps/server/data/agent-ops/tasks/t-20261227-c6fe447a/task.json`
- event record: `Y:/Процесс/SnarkRoute/apps/server/data/agent-ops/tasks/t-20261227-c6fe447a/events.jsonl`
- workdir: `Y:/Процесс/SnarkRoute/apps/server/data/agent-ops/sandbox/secretary/discussions/477740a4029472bf6926eb88/41f66519-8ddf-40a0-a46e-51334a4ab42f/reply-0`
- `context.json` existed before execution and was 194386 bytes; the baseline
  entry is `context.json: 194386:1798403155537`.
- permissions were `fileWrite:true`, `shell:none`, `network:false`; the
  idempotency key was
  `secretary:discussion:41f66519-8ddf-40a0-a46e-51334a4ab42f:0`.

The actual attempts were:

1. Jabberwock / `qwen3:8b`, 20:25:57--20:26:26 UTC: `failed`,
   `failureClass=process`; the recorded error was bounded read-only
   verification returning unknown or exceeding its budget. The Acceptor allowed
   a continuation.
2. Codex CLI / `gpt-5.6-luna`, 20:26:29--20:27:56 UTC: executor outcome
   `succeeded`, but independent acceptance rejected criterion 1 because the
   response admitted that the full `context.json` was not read. Criterion 2
   (JSON answer) was accepted; the task ended `failed` with
   `diagnosis_needed`.

The Jabberwock-to-Codex change was automatic routing after continuation, not a
manual owner selection. The root cause was therefore two-stage: a technical
bounded-verification process failure, followed by a quality failure to read the
required context. The quality rejection is not replayed.

The recovery boundary is implemented in
`apps/server/src/secretary/recovery.ts` and called by
`apps/server/src/secretary/discussions.ts`: exactly one continuation is allowed
only for the Secretary's own automatic task, a final `process|network|timeout`
failure, and no external effects. The failed executor is excluded from the
next automatic route. Manual selection, quality rejection, cancelled, blocked,
unknown outcome, and verification failure remain terminal. Acceptance, budget,
permissions, idempotency, router and independent Acceptor are unchanged.

The incident was not replayed. Primary records were read read-only; the fix is
covered by focused unit/integration tests and TypeScript compilation.
