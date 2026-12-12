# ModelScope International — candidate cloud compute node

Status 2026-12-11: private Studio `Snarks/SnarkCompute` is Running; owner-provided authenticated UI screenshot verifies smoke v2, 2 logical CPUs, cgroup memory limit 17179869184 bytes (16 GiB), SHA-256 `e7ec7f1ae39cd050d976ee8b5c525ef34c1b21c98455d93f56432a27c82a403e` independently matched against the fixed synthetic payload, and 0.011652 seconds reported for hashing. API identity and free Docker tier were verified on 2026-12-09; v2 deploy accepted 2026-12-10, commit `854a536dd9d230cf5fac9d1c6d1863c79b130ff9`. Direct authenticated application calls, job submission, stop/recovery and routing are NOT verified; dispatch stays disabled. Free Notebook explicitly prohibits remote calls (owner UI notice); use it interactively only.

## Phase 3 — local preparation (2026-12-11)

`workers/snarkcompute/worker.py` implements allowlisted image_convert (PNG/JPEG/WebP), image_resize and mesh_box (OBJ/STL), bounded inputs/outputs (8 MiB binary), a separate SNARKCOMPUTE_JOB_KEY and one synchronous CPU job at a time; no shell or arbitrary file access. `python -m unittest -v test_worker` in that folder passed five tests on Pillow 12.3.0. `apps/server/src/services/snarkcompute-workshop.ts` and `apps/server/src/mcp/snarkcompute-tools.ts` implement read-only control-plane discovery and a proposed status tool; not registered in the running server. The initial atomic replacement failed with WinError 5. Windows Restart Manager identified Claude Desktop PID 58136 as holding index.ts; owner closed it, and the normal guarded patch succeeded. The catalogue entry tools:snarkcompute and MCP snarkcompute_status are now wired in source (not yet verified in the running service). Five additional focused control-plane tests passed. Dockerfile creation was refused as unsupported file type by project-source writer. These new sources have not been deployed or merged; Studio remains v2, routing remains disabled. Before v3 deployment verify official private application authentication on the international platform, use separate job credential via Studio secrets, build and test Docker image, verify remote synthetic jobs, then integrate through the existing resource/task contracts and catalogue with focused tests. No paid tier, public exposure or upload of owner assets.

## Live integration checkpoint (2026-12-12, local time)

After owner restart, `workshop-preflight.mjs` successfully returned `tools:snarkcompute` from the live catalogue (65 entries), with execution unavailable. SnarkRoute health and identity verified. ModelScope control-plane `GET /users/me` and `GET /studios/Snarks/SnarkCompute` both returned HTTP 200 for Snarks; Studio Running, private, hardware platform/2v-cpu-16g-mem. The direct runtime `https://snarks-snarkcompute.ms.fun/health` returned HTTP 403 both anonymously and using platform Bearer authentication; expected service JSON absent. Anonymous error Code 10011402001: Unauthorized, please login or input valid ModelScope SDK token. The international platform runtime proxy is therefore the current blocker, not a local file lock or an unbuilt route. No token values logged, no access-control workaround, no public visibility changes. Official Studio docs reserve Authorization to the platform, so application-level authentication remains separate. Do not deploy a job-serving v3 or enable routing before supported private runtime authentication is verified; v2 remains available to the owner through the authenticated UI.

## Resources and evidence

- Notebook: CPU 8 vCPU / 32 GB per advertised offer; account allocation and session duration must be verified in the owner's console. No official automated Notebook start or job API verified. GPU quota is account-specific, finite and must not be assumed.
- Studio: international public `GET https://modelscope.ai/openapi/v1/studios/hardware` returned `platform/2v-cpu-16g-mem`, `resource_type: free`, Docker supported. The Studio SDK/CLI supports create, deploy, stop and logs; this is not the Notebook lifecycle.
- References: https://github.com/modelscope/modelscope_hub ; https://github.com/modelscope/modelscope-skills/tree/main/skills/ms-studio-deploy ; https://modelscope.ai/my/mynotebook

## Read-only preflight

`python scripts/modelscope-probe.py --self-test`
`python scripts/modelscope-probe.py`

The second command queries the official international endpoint and optionally checks the account using MODELSCOPE_API_KEY from the environment (never prints the value). It intentionally reports dispatch_enabled=false until real execution exists. No resource is started by this script. Five offline free-tier guards and the live public hardware query passed on 2026-12-08. Account verification did not pass because no authorized session was available.

## Owner-side prerequisite

Sign in at https://modelscope.ai/ and inspect https://modelscope.ai/my/mynotebook . The isolated SnarkBrowser redirected to home and displayed Register/Login; its login is owner-only. For Studio, create a minimum-scope token in the owner account and place it in the standard server secret environment (not chat, code or logs). Do not bind a billable account or choose paid resources without separate approval.

## Integration acceptance

Use the existing agent-ops catalog, task ledger, admission and Acceptor, not a parallel registry. Add a separate remote compute capability after a successful live smoke. Notebook remains manual/unavailable until a supported remote job interface is demonstrated. Studio first: private repository and restricted authenticated API for explicitly allowed jobs, fixed free tier, explicit timeout and input/output size limits, no arbitrary command endpoint, no local credentials or client projects sent by default. Verify per-account free hardware before deployment; unknown price or quota fails closed. Start with a synthetic CPU task, return measured resources, artifact hash and duration; verify stop and recovery. Only then expose routing to agents and launcher; update passport and run focused tests. Keep local GPU workloads untouched. Budget 0.
