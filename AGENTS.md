# Repository Instructions

## Workshop passport (always in context)

`docs/WORKSHOP-PASSPORT.md` is the map of the whole Workshop (agents, ports,
repositories, layers) and `docs/decisions/REGISTRY.md` holds the owner's binding
decisions. Read the passport before any design, before saying a task is
impossible and before creating a new registry, subsystem or function. Accepted
decisions are binding: propose a new decision instead of silently replacing one.
Context-budget mode below never excludes these two files. After changing what the
system can do, update the passport and run `node scripts/passport-check.mjs`.

## Capability awareness and delegation

### Mandatory Workshop preflight for ChatGPT, Claude, Codex and agents

For agents with filesystem/command access, run `node scripts/workshop-preflight.mjs "<full task request>"` before proposing or changing Workshop capabilities. It is a read-only wrapper over the existing live catalog plus passport and decisions; it fails closed as `PREFLIGHT_UNAVAILABLE` when the catalog cannot be read. When the full MCP connection is available, also use `workshop_knowledge_search` for notes not covered by the local-docs fallback. Never claim the CLI queried the private notes store.

For any task involving the owner's computer, SnarkRoute, tools, models, projects or new capabilities, first query the live Workshop registry through the available SnarkRoute/ SnarkBridge connection. Use MCP `agent_whoami`, `agent_capabilities` and `workshop_knowledge_search` (or equivalent actual live endpoints); inspect matching `agent_capability_detail`. Read `docs/WORKSHOP-PASSPORT.md` and binding decisions before proposing a new subsystem. For autonomous work, preview an existing route with `agent_route_preview` before delegation.

A text instruction by itself is NOT evidence that discovery ran. Report `PREFLIGHT_OK` only with actual tool results; if connection is absent or fails, report `PREFLIGHT_UNAVAILABLE` and do not invent a registry snapshot. Never create a second model selector, knowledge base or task ledger merely because existing tools were not discovered. Do not assume Chrome button UI is owned by this repository without locating its handler.



Before stating that a task cannot be done with your tools, check the SnarkRoute capability catalog
(MCP `agent_capabilities`, or `GET http://127.0.0.1:4317/api/agent-ops/catalog`) and, if a specialist
fits, delegate with `agent_delegate_submit` (goal, acceptance, machine checks, workspace, idempotencyKey).
The router picks a suitable permitted executor (local model first when it fits, then the Codex and
Claude Code subscriptions; never paid APIs); the dispatcher decides when it may run (computer mode,
GPU/RAM leases, locks, quota). Never claim availability, quota or success SnarkRoute has not reported:
an installed CLI is "discovered", not "verified", and quota without provider data is "unknown".
Heavy local GPU work needs a lease (`agent_resource_acquire`). Computer-mode background restrictions apply to autonomous work; authenticated direct owner orders have resource priority (D-27), not extra security/cost permissions. On an explicit launch request, attempt the authorized operation or the real admission immediately; never stop after a preview and imply a launch. Report a refused admission, waiting task or unavailable tool in the same response with exact reason, task ID if available, whether anything actually started, and the safe next action. An MCP agent without verified direct-order provenance must not impersonate the owner or silently wait; the authenticated Workshop can mark an existing task as a direct order. Background work yields only at its next safe stage boundary.
Details: `docs/agent-capabilities-and-delegation.md`.

## Subscription quota awareness (all agents)

Before costly work, model selection, delegation, or retry after a quota refusal, check the existing read-only `usage_status` MCP tool (SnarkRoute or SnarkBridge; ChatGPT verified 20.12.2026). For CLI agents without MCP, use `node scripts/usage-status.mjs` from SnarkRoute; this reads the existing `GET /api/agent-ops/usage-status`. See `docs/usage-monitor.md`. No inference is needed to check limits. Prefer the full SnarkRoute monitor when available (provider windows, owner reserve, freshness and warnings); the SnarkBridge projection may expose only provider windows and unknown observation time. Treat missing/stale values as unknown, never as unlimited. Report 5-hour/week remaining, reset and owner reserve if known; respect existing admission and queue policies, choose a permitted cheaper/local route or wait when necessary. Do not build a second monitor, alter limits, or launch a model to test quota. This applies to every persistent agent, delegated executor, and interactive ChatGPT/Claude session.

## Tech Radar: direct owner links (verified 19.12.2026)

When the owner asks ChatGPT to add a GitHub project to Технорадар, use the existing server directly. Via SnarkBridge `process_start`, run `curl.exe` with argv `-sS`, `--max-time`, `20`, `-H`, `Content-Type: application/json`, `--data-binary`, JSON `{ "text": "https://github.com/owner/repo", "note": "short Russian description and relevance" }`, `http://127.0.0.1:4317/api/tech-radar/links`; use `cwd_root: snarkroute` and a stable idempotency key. Keep note under 500 characters. Read `process_output` and require `research.accepted` with `projectId`; verify with GET `/api/tech-radar/projects/:id`. `duplicate: true` means the existing card was reused and the owner's mention was recorded, not a failure. Report the actual job/wait status, not completed research. Do not involve Buzha, restart services, edit the live catalog JSON or install the project merely to add a link. The existing links endpoint is documented in `docs/tech-radar.md`; this exact route was verified on Humanoit (`tech_740a942b661f819c0d8f0d24`).

## Default mode: context-budget

Context-budget mode is mandatory for this repository unless the user explicitly requests broad analysis, architecture review, repository-wide audit, or large refactoring.

For every normal task:

- Do not scan the whole repository by default.
- First identify the smallest relevant area.
- Inspect only the minimum necessary files.
- Avoid unrelated docs, archives, generated files, old reports, and large context dumps.
- Do not refactor unrelated code.
- Make the smallest safe change.
- Prefer focused checks over full-project checks.
- Explain why any extra files were inspected.

Use the reusable workflow in:

~~~text
docs/skills/context-budget.md
~~~

When the task is to connect anything new to SnarkRoute (a model provider, a
local GPU worker, MCP tools for agents, or an agent/service), read
`docs/CONNECTING-NEW-ENTITY.md` first. It holds the owner's standing rules and
the checklist; do not ask the owner for context that is recorded there.

## Project map

Use this map to choose the smallest relevant area before reading files.

- `apps/server`: local API server, execution endpoints, settings, provider routes, local asset previews.
- `apps/studio`: BoojumRoute Lab, React Flow node editor, node panels, previews, route editing.
- `apps/snarkroute`: SnarkRoute Living Canvas experimental shell.
- `packages/core`: shared app/domain primitives used by the Living Canvas.
- `packages/executor`: route execution engine and runtime orchestration.
- `packages/nodes`: built-in node manifests, node execution helpers, `.snarknode` package system.
- `packages/protocol`: Open Route Protocol schema, validation, parsing, route compatibility surface.
- `packages/storage`: local storage helpers and run/asset persistence primitives.
- `packages/adapters`: provider-specific external model/API adapters.
- `examples`: example route documents and smoke-test routes.
- `docs`: protocol notes, architecture notes, project documentation.

Adjust this map if the actual repository structure differs.

## Never by default

- Never inspect the whole repository by default.
- Never read archive folders by default.
- Never read generated outputs by default.
- Never read old reports by default.
- Never run full-project checks if focused checks are enough.
- Never change public route format without updating examples and focused validation/tests.
- Never add dependencies unless clearly justified.
- Never modify unrelated files.

## When broad context is allowed

Broad context is allowed only when the user explicitly asks for:

- repository-wide architecture review
- full audit
- global refactor
- security review
- consistency review across the whole codebase
- project-wide documentation or migration

Otherwise, stay local and use context-budget mode.

## SnarkRoute Agent Instructions

SnarkRoute is the reference implementation. Open Route Protocol is the portable standard.

- Keep `.orp`, `.orp.yaml`, `.orp.json`, `.route.yaml`, and `.route.json` files portable across tools.
- Preserve route compatibility unless a documented protocol migration is added.
- Treat the route/workflow as the primary unit of value.
- Models, APIs, tools, and media processors are providers inside a route.
- Preserve economics and provenance metadata even when MVP execution ignores them.
- Do not add payments, marketplace features, user accounts, or cloud assumptions yet.
- Do not execute arbitrary plugin or community JavaScript code.
- Future community nodes must be declarative manifests with explicit permissions.
- Write tests before complex behavioral changes.
- Prefer a simple working implementation over a broad platform-shaped skeleton.
- Do not mix UI, API, provider, execution, and filesystem logic without a clear boundary reason.
- Keep provider-specific behavior in the adapter/provider layer.
- Do not change protocol compatibility, storage keys, route formats, or `.snarknode` behavior without an explicit migration decision.
- After changes, run focused builds/tests for the touched workspace packages; use broader checks only when the change warrants it.

## Foreman

Foreman 2.4 lives in the shared Acceptor, not a separate registry. For enrolled
tasks use `agent_task_context` after switching agents or losing context;
`agent_foreman_registry` shows proof/regression state. Read `docs/foreman-integration.md`
before changing checks/hooks/monitoring. Never create a parallel promises/inbox store.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

When the user types `/graphify`, invoke the `skill` tool with `skill: "graphify"` before doing anything else.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
