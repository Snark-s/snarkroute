# WVY-Blender-5m

Local procedural scene tool installed in Y:/Приложения/WVY-Blender-5m, isolated Python 3.12 environment and CPU PyTorch 2.6.0. Source: https://huggingface.co/StarpowerTechnology/WVY-Blender-5m . Checkpoint SHA256 7b52dca5a4d6339b85b6c9bb3564f3c78fbb4f6386aadbc607831f5d562d4077 (matches upstream demo manifest); 21036157 bytes. Upstream license is not declared: do not assume commercial rights.

Uses existing Blender 5.2 installation. Workshop → Инструменты → WVY Blender 5m; SnarkRoute API and MCP wvy_status/wvy_generate, tools:wvy. English prompts, optional previousId, separate UUID directories in workspace. No arbitrary Python, no render, no GPU inference, no new port, no automatic downloads. Scene builder creates stylized objects and animation, not arbitrary meshes. One active job at a time. Model weights are loaded per job; cost is zero. Dedicated tool, not general model provider.
