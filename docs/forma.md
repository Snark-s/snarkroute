# Forma (local procedural 3D)

Installed npm package forma-3d 0.4.5 (GPL-3.0-or-later) under Y:/Приложения/Forma, with package-lock and no lifecycle scripts. Source: https://github.com/wrong-nebula/forma. CPU-only WebAssembly. Workshop → Инструменты → Forma (/forma). No extra port or model provider.

Agents discover tools:forma and call forma_status and forma_generate via the shared SnarkRoute MCP. Inputs: Forma-Pipe code (max 32 KB), format glb/stl/3mf/step/obj; use units("mm") for physical parts. The shared runner uses the edge WASM API without a host file loader, writes only a new UUID job folder in Y:/Приложения/Forma/workspace, rejects invalid/manifold errors, one job at a time, 30-second timeout. Return geometry diagnostics, absolute artifact path and actual PNG preview. Source script is kept with each job. No arbitrary JS or direct access to original files in the shared adapter.

Example:
```
units("mm")
flange = box(30,20,4) | cut(cyl(4,10))
```

Use Forma for geometric parts, molds, housings, parametric jewelry supports and checking topology. Blender remains for sculpting, organic deformation, animation and Geometry Nodes. STEP is faceted rather than analytic CAD, STL is unitless; verify scale and real print constraints. Native CLI and upstream stdio MCP also ship with the npm package; prefer shared SnarkRoute tools for agents. Shared first version does not import existing meshes, export .blend or offer a rotating viewport; four-view render and export are supported.

Live CLI smoke: units mm, 30x20x4 plate with a hole, STL export and PNG, WT=ok, NM=0, 144 faces. Smoke for shared service: from apps/server, node --import tsx scripts/forma-smoke.ts.
