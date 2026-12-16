import contextlib
import hashlib
import importlib.util
import io
import json
import os
import subprocess
import tempfile
import unittest
import zipfile
from unittest.mock import patch
from pathlib import Path
from types import SimpleNamespace

MODULE_PATH = Path(__file__).with_name("snarkdeploy.py")
SPEC = importlib.util.spec_from_file_location("snarkdeploy", MODULE_PATH)
SNARKDEPLOY = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(SNARKDEPLOY)


class SnarkDeployTests(unittest.TestCase):
    def test_copy_bundle_restores_to_new_root_without_touching_service_registry(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "source"
            source.mkdir()
            (source / "settings.json").write_text('{"version":1}', encoding="utf-8")
            manifest_file = root / "copy.json"
            manifest_file.write_text(json.dumps({
                "variables": {},
                "components": [{"id": "workshop", "path": str(source), "strategy": "copy", "snapshot": True}],
            }), encoding="utf-8")
            with patch.object(SNARKDEPLOY, "write_registry", side_effect=AssertionError("registry must not be written")):
                self.assertEqual(SNARKDEPLOY.snapshot(SimpleNamespace(
                    manifest=manifest_file, output=root / "bundles", components=["workshop"],
                )), 0)
                bundle, = (root / "bundles").glob("*.zip")
                destination = root / "isolated"
                args = SimpleNamespace(bundle=bundle, staging_root=destination, dry_run=False)
                self.assertEqual(SNARKDEPLOY.restore(args), 0)
                restored = destination / "workshop" / "settings.json"
                self.assertEqual(restored.read_bytes(), (source / "settings.json").read_bytes())
                restored.write_text("keep", encoding="utf-8")
                with self.assertRaisesRegex(RuntimeError, "new directory"):
                    SNARKDEPLOY.restore(args)
                self.assertEqual(restored.read_text(encoding="utf-8"), "keep")

    def test_staging_rejects_incomplete_copy_before_publishing(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bundle = root / "incomplete.zip"
            with zipfile.ZipFile(bundle, "w") as archive:
                archive.writestr("files/first/first.txt", "complete component")
            records = [
                {"id": name, "present": True, "mode": "copy", "copy_stats": {"files": 1}}
                for name in ("first", "second")
            ]
            destination = root / "isolated"
            with self.assertRaisesRegex(RuntimeError, "file count mismatch for component second"):
                SNARKDEPLOY.stage_copy_components(bundle, {"components": records}, destination)
            self.assertEqual(list(root.iterdir()), [bundle])

    def test_offline_restore_never_falls_back_to_remote_fetch(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bundle = root / "offline.zip"
            with zipfile.ZipFile(bundle, "w") as archive:
                archive.writestr("manifest.json", json.dumps({
                    "variables": {},
                    "components": [{"id": "repo", "path": str(root / "restore")}],
                }))
                archive.writestr("state.json", json.dumps({"components": [{
                    "id": "repo", "present": True, "mode": "git", "commit": "a" * 40,
                    "remote": "https://example.invalid/repo.git",
                }]}))
                archive.writestr("system.json", "{}")
                archive.writestr("heavy-inventory.json", "[]")
            with patch.object(SNARKDEPLOY, "run", return_value=SimpleNamespace(returncode=1)) as git:
                with self.assertRaisesRegex(RuntimeError, "Offline restore lacks commit"):
                    SNARKDEPLOY.restore(SimpleNamespace(bundle=bundle, dry_run=False, offline=True))
                self.assertEqual([call.args[0][1] for call in git.call_args_list], ["init", "remote", "cat-file"])

    def test_unshallow_never_recursively_downloads_submodule_history(self):
        replies = [SimpleNamespace(stdout='true',stderr='',returncode=0),
                   SimpleNamespace(stdout='fixture-origin',stderr='',returncode=0),
                   SimpleNamespace(stdout='',stderr='',returncode=0),
                   SimpleNamespace(stdout='false',stderr='',returncode=0)]
        with patch.object(SNARKDEPLOY, 'run', side_effect=replies) as commands:
            SNARKDEPLOY.ensure_full_git_history(Path('fixture-repo'))
        self.assertIn('--no-recurse-submodules', commands.call_args_list[2].args[0])

    def test_verify_rejects_windows_and_posix_archive_traversal(self):
        for member in ('files/demo/../../outside.txt', 'files/demo/..\\outside.txt',
                       '/outside.txt', 'C:/outside.txt', 'files/demo/file.txt:stream'):
            with self.subTest(member=member), tempfile.TemporaryDirectory() as temp:
                bundle = Path(temp) / 'recovery.zip'
                with zipfile.ZipFile(bundle, 'w') as archive:
                    for name, value in [('state.json', '{"components":[]}'), ('manifest.json', '{}'),
                                        ('system.json', '{}'), ('heavy-inventory.json', '[]'), (member, 'payload')]:
                        archive.writestr(name, value)
                with self.assertRaisesRegex(RuntimeError, 'unsafe archive'):
                    SNARKDEPLOY.verify_bundle(bundle, quiet=True)

    def test_git_component_keeps_listed_ignored_data(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for rel in ('data/memory/persona.db', 'data/raw/2026/event.json',
                        'data/runtime/agent/tasks/task.json', 'data/cache/logs/trace.txt',
                        'config/local.cloud.json', 'config/secrets.extension-token', 'app/main.py'):
                (root / rel).parent.mkdir(parents=True, exist_ok=True)
                (root / rel).write_text('fixture', encoding='utf-8')
            excludes = ['logs', 'config/secrets.*', 'data/runtime/agent/tasks/**']
            found = SNARKDEPLOY.ignored_data_files(root, ['data', 'config/local.cloud.json', 'missing'], excludes)
            self.assertEqual(sorted(found), ['config/local.cloud.json', 'data/memory/persona.db', 'data/raw/2026/event.json'])
            with self.assertRaisesRegex(ValueError, 'escapes component root'):
                SNARKDEPLOY.ignored_data_files(root / 'data', ['../config'], [])

    def test_ignored_data_skips_excluded_folders_and_keys(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for rel in ('apps/server/data/agent-ops/tasks/t1/task.json',
                        'apps/server/data/agent-ops/worktrees/t1/src/app.ts',
                        'apps/server/data/agent-ops/secret.key',
                        'apps/server/data/agent-ops/telegram-bot.json',
                        'apps/server/data/agent-ops/goals.json'):
                (root / rel).parent.mkdir(parents=True, exist_ok=True)
                (root / rel).write_text('fixture', encoding='utf-8')
            manifest = SNARKDEPLOY.load_manifest()
            snark = next(c for c in manifest['components'] if c['id'] == 'snarkroute')
            excludes = manifest['snapshot_excludes'] + snark['snapshot_excludes']
            found = SNARKDEPLOY.ignored_data_files(root, ['apps/server/data/agent-ops'], excludes)
            self.assertEqual(sorted(found), ['apps/server/data/agent-ops/goals.json',
                                             'apps/server/data/agent-ops/tasks/t1/task.json'])

    def test_manifest_covers_current_workshop_agents(self):
        manifest = SNARKDEPLOY.load_manifest()
        ids = {c['id'] for c in manifest['components']}
        for required in ('snarkroute', 'snarkbridge', 'personacore', 'tove', 'factory', 'buzha', 'white-rabbit'):
            self.assertIn(required, ids)
        for component in manifest['components']:
            if component['id'] in ('tove', 'factory', 'buzha'):
                self.assertIn('secrets', component['snapshot_excludes'])
                self.assertIn('client_secret*.json', component['snapshot_excludes'])

    def test_restore_refuses_symlink_destination_escape(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            target, outside = root/'target', root/'outside'
            target.mkdir()
            outside.mkdir()
            try:
                (target/'redirect').symlink_to(outside, target_is_directory=True)
            except OSError:
                self.skipTest('Symlink creation requires OS permission')
            with self.assertRaisesRegex(RuntimeError, 'escapes restore target'):
                SNARKDEPLOY.restore_destination(target, 'redirect/file.txt')

    def test_restored_registry_and_pointer_follow_new_roots(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            route = root / 'SnarkRoute'
            route.mkdir()
            registry = {'schemaVersion':1,'host':'127.0.0.1','services':{
                'snarkroute': {'port':24317,'protocol':'http','healthPath':'/health'}}}
            (route / 'service-endpoints.json').write_text(json.dumps(registry), encoding='utf-8')
            variables = {name:{'default':str(root / name)} for name in [
                'SNARK_MIXAR_BACKEND','SNARK_MIXAR_SOURCE','SNARK_MIXAR_PROFILE','PERSONA_HOME','SNARKBRIDGE_ROOT','SNARK_BONSAI']}
            variables['SNARKROUTE_ROOT'] = {'default':str(route)}
            variables['SNARK_REGISTRY_PATH'] = {'default':str(root / 'service-registry.json')}
            manifest = {'variables':variables,'services':[{'id':'snarkroute','registry_service':'snarkroute'}]}
            old_registry = root / 'original-registry.json'
            old_registry.write_text(json.dumps(registry), encoding='utf-8')
            original_content = old_registry.read_bytes()
            with patch.dict(SNARKDEPLOY.os.environ, {'LOCALAPPDATA':str(root / 'LocalAppData'),
                    'SNARKROUTE_PORT_REGISTRY':str(old_registry)}, clear=True):
                generated = SNARKDEPLOY.write_registry(manifest, registry_path=route / 'service-endpoints.json')
            self.assertEqual(old_registry.read_bytes(), original_content)
            self.assertEqual(json.loads(generated.read_text())['services'][0]['endpoint'], 'http://127.0.0.1:24317')
            canonical = json.loads((route / 'service-endpoints.json').read_text())
            self.assertEqual(canonical['paths']['snarkroute'], str(route))
            pointer = root / 'LocalAppData/SnarkDream/service-endpoints.path'
            self.assertEqual(pointer.read_text(), str((route / 'service-endpoints.json').resolve()))

    def test_registry_keeps_unmanaged_paths_and_unchanged_file(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            route = root / 'SnarkRoute'
            route.mkdir()
            variables = {name:{'default':str(root / name)} for name in [
                'SNARK_MIXAR_BACKEND','SNARK_MIXAR_SOURCE','SNARK_MIXAR_PROFILE','PERSONA_HOME','SNARKBRIDGE_ROOT','SNARK_BONSAI']}
            variables['SNARKROUTE_ROOT'] = {'default':str(route)}
            variables['SNARK_REGISTRY_PATH'] = {'default':str(root / 'service-registry.json')}
            paths = {'snarkroute': '.', 'mixar_local': '../SNARK_MIXAR_BACKEND', 'mixar_source': str(root / 'SNARK_MIXAR_SOURCE'),
                     'mixar_runtime': str(root / 'SNARK_MIXAR_INSTALL'), 'mixar_startup': str(root / 'SNARK_MIXAR_PROFILE' / 'scripts' / 'startup'),
                     'personacore': str(root / 'PERSONA_HOME'), 'snarkbridge': str(root / 'SNARKBRIDGE_ROOT'),
                     'bonsai_home': str(root / 'SNARK_BONSAI'), 'buzha': '../Бужа'}
            variables['SNARK_MIXAR_INSTALL'] = {'default':str(root / 'SNARK_MIXAR_INSTALL')}
            registry = {'schemaVersion':1,'host':'127.0.0.1','services':{
                'snarkroute': {'port':24317,'protocol':'http','healthPath':'/health'}}, 'paths': paths}
            original = json.dumps(registry, ensure_ascii=False)
            (route / 'service-endpoints.json').write_text(original, encoding='utf-8')
            manifest = {'variables':variables,'services':[{'id':'snarkroute','registry_service':'snarkroute'}]}
            with patch.dict(SNARKDEPLOY.os.environ, {'LOCALAPPDATA':str(root / 'LocalAppData')}, clear=True):
                SNARKDEPLOY.write_registry(manifest, registry_path=route / 'service-endpoints.json')
                self.assertEqual((route / 'service-endpoints.json').read_text(encoding='utf-8'), original)
                variables['PERSONA_HOME'] = {'default':str(root / 'moved')}
                SNARKDEPLOY.write_registry(manifest, registry_path=route / 'service-endpoints.json')
            canonical = json.loads((route / 'service-endpoints.json').read_text(encoding='utf-8'))
            self.assertEqual(canonical['paths']['buzha'], '../Бужа')
            self.assertEqual(canonical['paths']['snarkroute'], '.')
            self.assertEqual(canonical['paths']['personacore'], str(root / 'moved'))

    def test_service_inventory_uses_authoritative_ports(self):
        registry = {'schemaVersion': 1, 'host': '127.0.0.1', 'services': {
            'bonsai_inference': {'port': 18081, 'protocol': 'http', 'healthPath': '/v1/models'},
        }}
        manifest = {'variables': {}, 'services': [{
            'id': 'bonsai-local', 'registry_service': 'bonsai_inference', 'endpoint': 'http://127.0.0.1:8080/v1',
        }]}
        item = SNARKDEPLOY.resolved_services(manifest, registry)[0]
        self.assertEqual(item['endpoint'], 'http://127.0.0.1:18081')
        self.assertEqual(item['probe']['path'], '/v1/models')

    def test_http_probe_rejects_success_from_foreign_service(self):
        class Reply:
            status = 200
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self, *args): return b'{"service":"foreign","apiVersion":1}'
        with patch.object(SNARKDEPLOY.urllib.request.OpenerDirector, 'open', return_value=Reply()):
            ok, detail = SNARKDEPLOY.probe_http('http://127.0.0.1:4317/health', identity={'field':'service','value':'snarkroute-server'}, api_version=1)
        self.assertFalse(ok)
        self.assertIn('identity', detail)

    def test_http_probe_requires_exact_status_200(self):
        class Reply:
            status = 404
            def __enter__(self): return self
            def __exit__(self, *args): pass
        with patch.object(SNARKDEPLOY.urllib.request.OpenerDirector, 'open', return_value=Reply()):
            self.assertFalse(SNARKDEPLOY.probe_http('http://127.0.0.1:4317/health')[0])

    def test_expand_resolves_nested_variables(self):
        variables = {
            "ROOT": {"default": r"C:\Snark"},
            "APP": {"default": r"{{ROOT}}\App"},
        }
        self.assertEqual(SNARKDEPLOY.expand(r"{{APP}}\data", variables), r"C:\Snark\App\data")

    def test_should_exclude_matches_path_parts_and_globs(self):
        self.assertTrue(SNARKDEPLOY.should_exclude("extension/node_modules/a.js", ["node_modules"]))
        self.assertTrue(SNARKDEPLOY.should_exclude("cache/file.tmp", ["*.tmp"]))
        self.assertFalse(SNARKDEPLOY.should_exclude("extension/dist/app.js", ["node_modules", "*.tmp"]))

    def test_snapshot_component_filter_accepts_only_manifest_components(self):
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp)
            args = SimpleNamespace(output=str(output), components=["missing"])
            with self.assertRaisesRegex(ValueError, "Unknown snapshot component"):
                SNARKDEPLOY.snapshot(args)

    def test_snapshot_probe_timeout_marks_inventory_and_continues(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            manifest = {
                "variables": {},
                "prerequisites": [{"id": "python", "command": "python"}],
                "components": [{
                    "id": "demo",
                    "path": str(root / "missing"),
                    "strategy": "copy",
                    "snapshot": True,
                }],
                "heavy_inventories": [],
                "wsl_inventories": [],
                "inventories": [],
                "secret_requirements": [],
            }
            args = SimpleNamespace(output=str(root), components=[], probe_timeout=0.01)
            hanging_probe = subprocess.TimeoutExpired([SNARKDEPLOY.sys.executable, "--version"], 0.01)
            with patch.object(SNARKDEPLOY, "load_manifest", return_value=manifest), \
                    patch.object(SNARKDEPLOY.shutil, "which", return_value="python"), \
                    patch.object(SNARKDEPLOY, "run", side_effect=hanging_probe), \
                    patch.object(SNARKDEPLOY, "load_hash_cache", return_value={}), \
                    patch.object(SNARKDEPLOY, "save_hash_cache"):
                self.assertEqual(SNARKDEPLOY.snapshot(args), 0)

            bundles = list(root.glob("snark-recovery-*.zip"))
            self.assertEqual(len(bundles), 1)
            with zipfile.ZipFile(bundles[0]) as archive:
                system = json.loads(archive.read("system.json"))
            self.assertEqual(system["commands"]["python"]["probe"], "probe timed out")
            self.assertEqual(system["commands"]["python"]["probe_timeout_seconds"], 0.01)

    def test_snapshot_component_filter_skips_system_probes(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            manifest = {
                "variables": {},
                "prerequisites": [{"id": "python", "command": "python"}],
                "components": [{
                    "id": "demo",
                    "path": str(root / "missing"),
                    "strategy": "copy",
                    "snapshot": True,
                }],
                "heavy_inventories": [{"id": "heavy"}],
                "wsl_inventories": [{"id": "wsl", "command": "echo test"}],
                "inventories": [str(root / "inventory.json")],
                "secret_requirements": [],
            }
            args = SimpleNamespace(output=str(root), components=["demo"], probe_timeout=0.01)
            with patch.object(SNARKDEPLOY, "load_manifest", return_value=manifest), \
                    patch.object(SNARKDEPLOY, "capture_system_inventory") as capture_system:
                self.assertEqual(SNARKDEPLOY.snapshot(args), 0)
            capture_system.assert_not_called()

            bundles = list(root.glob("snark-recovery-*.zip"))
            self.assertEqual(len(bundles), 1)
            with zipfile.ZipFile(bundles[0]) as archive:
                system = json.loads(archive.read("system.json"))
            self.assertTrue(system["skipped"])
            self.assertEqual(system["skip_reason"], "component filter")

    def test_snapshot_keeps_files_dated_before_1980(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "app"
            source.mkdir()
            old = source / "epoch.txt"
            old.write_text("from 1970", encoding="utf-8")
            os.utime(old, (0, 0))
            manifest = {
                "variables": {}, "prerequisites": [],
                "components": [{"id": "demo", "path": str(source), "strategy": "copy", "snapshot": True}],
                "heavy_inventories": [], "wsl_inventories": [], "inventories": [], "secret_requirements": [],
            }
            out = root / "out"
            out.mkdir()
            args = SimpleNamespace(output=str(out), components=["demo"], probe_timeout=0.01)
            with patch.object(SNARKDEPLOY, "load_manifest", return_value=manifest):
                self.assertEqual(SNARKDEPLOY.snapshot(args), 0)
            with zipfile.ZipFile(next(out.glob("snark-recovery-*.zip"))) as archive:
                self.assertEqual(archive.read("files/demo/epoch.txt"), b"from 1970")

    def test_copy_skips_a_file_a_running_app_keeps_locked(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "data").mkdir()
            (root / "data" / "app.sqlite3").write_text("db", encoding="utf-8")
            (root / "data" / "app.lock").write_text("lock", encoding="utf-8")
            real_write = zipfile.ZipFile.write

            def refuse_lock(self, filename, arcname=None, *args, **kwargs):
                if str(filename).endswith("app.lock"):
                    raise PermissionError(13, "Permission denied", str(filename))
                return real_write(self, filename, arcname, *args, **kwargs)

            with zipfile.ZipFile(root / "out.zip", "w") as zf, patch.object(zipfile.ZipFile, "write", refuse_lock):
                stats = SNARKDEPLOY.copy_tree_into_zip(zf, root / "data", "files/demo", [])
            self.assertEqual(stats["files"], 1)
            self.assertEqual(len(stats["skipped"]), 1)
            with zipfile.ZipFile(root / "out.zip") as archive:
                self.assertEqual(archive.namelist(), ["files/demo/app.sqlite3"])

    def test_gpu_probe_timeout_is_recorded_without_running_gpu(self):
        hanging_probe = subprocess.TimeoutExpired(["nvidia-smi"], 0.01)
        with patch.object(SNARKDEPLOY, "command_exists", side_effect=[True, False, False, False]), \
                patch.object(SNARKDEPLOY, "run", side_effect=hanging_probe):
            system = SNARKDEPLOY.capture_system_inventory({"variables": {}}, probe_timeout=0.01)
        self.assertEqual(system["gpu"], "probe timed out")
        self.assertEqual(system["gpu_probe_timeout_seconds"], 0.01)

    def test_run_always_closes_probe_stdin(self):
        completed = subprocess.CompletedProcess(["mock-command"], 0, "", "")
        with patch.object(SNARKDEPLOY.subprocess, "run", return_value=completed) as process:
            SNARKDEPLOY.run(["mock-command"], check=False, timeout=1)
        self.assertIs(process.call_args.kwargs["stdin"], subprocess.DEVNULL)

    def test_git_info_falls_back_for_unreadable_repository_metadata(self):
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            (repo / ".git").mkdir()
            with patch.object(SNARKDEPLOY, "run", side_effect=RuntimeError("dubious ownership")):
                self.assertIsNone(SNARKDEPLOY.git_info(repo))

    def test_verify_bundle_accepts_valid_archive_and_sha256(self):
        with tempfile.TemporaryDirectory() as temp:
            bundle = Path(temp) / "recovery.zip"
            with zipfile.ZipFile(bundle, "w") as archive:
                archive.writestr("state.json", json.dumps({"components": []}))
                archive.writestr("manifest.json", "{}")
                archive.writestr("system.json", "{}")
                archive.writestr("heavy-inventory.json", "[]")
            digest = hashlib.sha256(bundle.read_bytes()).hexdigest()
            bundle.with_suffix(".zip.sha256").write_text(f"{digest}  recovery.zip\n", encoding="ascii")
            state = SNARKDEPLOY.verify_bundle(bundle, quiet=True)
            self.assertEqual(state["components"], [])

    def test_verify_bundle_rejects_secret_material(self):
        with tempfile.TemporaryDirectory() as temp:
            bundle = Path(temp) / "recovery.zip"
            with zipfile.ZipFile(bundle, "w") as archive:
                archive.writestr("state.json", json.dumps({"components": []}))
                archive.writestr("manifest.json", "{}")
                archive.writestr("system.json", "{}")
                archive.writestr("heavy-inventory.json", "[]")
                archive.writestr("git/snarkroute/untracked/.env", "SECRET=1")
            with self.assertRaisesRegex(RuntimeError, "forbidden secret material"):
                SNARKDEPLOY.verify_bundle(bundle, quiet=True)

    def test_verify_bundle_rejects_persona_runtime_credentials(self):
        with tempfile.TemporaryDirectory() as temp:
            bundle = Path(temp) / "recovery.zip"
            with zipfile.ZipFile(bundle, "w") as archive:
                archive.writestr("state.json", json.dumps({"components": []}))
                archive.writestr("manifest.json", "{}")
                archive.writestr("system.json", "{}")
                archive.writestr("heavy-inventory.json", "[]")
                archive.writestr("files/personacore/config/secrets.cloud-token", "not-exportable")
            with self.assertRaisesRegex(RuntimeError, "security scan failed"):
                SNARKDEPLOY.verify_bundle(bundle, quiet=True)

    def test_verify_bundle_rejects_literal_token_in_persona_data(self):
        with tempfile.TemporaryDirectory() as temp:
            bundle = Path(temp) / "recovery.zip"
            with zipfile.ZipFile(bundle, "w") as archive:
                archive.writestr("state.json", json.dumps({"components": []}))
                archive.writestr("manifest.json", "{}")
                archive.writestr("system.json", "{}")
                archive.writestr("heavy-inventory.json", "[]")
                archive.writestr(
                    "files/personacore/data/example.json",
                    '{"API_KEY":"pza_abcdefghijklmnopqrstuvwxyz012345"}',
                )
            with self.assertRaisesRegex(RuntimeError, "security scan failed"):
                SNARKDEPLOY.verify_bundle(bundle, quiet=True)

    def test_git_patch_application_is_idempotent(self):
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp) / "repo"
            repo.mkdir()
            subprocess.run(["git", "init"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=repo, check=True)
            subprocess.run(["git", "config", "user.name", "SnarkDeploy Test"], cwd=repo, check=True)
            target = repo / "sample.txt"
            target.write_text("base\n", encoding="utf-8")
            subprocess.run(["git", "add", "sample.txt"], cwd=repo, check=True)
            subprocess.run(["git", "commit", "-m", "base"], cwd=repo, check=True, capture_output=True)
            target.write_text("changed\n", encoding="utf-8")
            patch = Path(temp) / "working.patch"
            patch.write_bytes(subprocess.run(
                ["git", "diff", "--binary", "HEAD"],
                cwd=repo,
                check=True,
                capture_output=True,
            ).stdout)
            subprocess.run(["git", "restore", "sample.txt"], cwd=repo, check=True)
            self.assertEqual(SNARKDEPLOY.apply_git_patch_idempotent(repo, patch, "test"), "applied")
            self.assertEqual(target.read_text(encoding="utf-8"), "changed\n")
            self.assertEqual(SNARKDEPLOY.apply_git_patch_idempotent(repo, patch, "test"), "already-applied")

    def test_git_bundle_restores_commit_offline(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "source"
            source.mkdir()
            subprocess.run(["git", "init"], cwd=source, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=source, check=True)
            subprocess.run(["git", "config", "user.name", "SnarkDeploy Test"], cwd=source, check=True)
            tracked = source / "tracked.txt"
            tracked.write_text("offline recovery\n", encoding="utf-8")
            subprocess.run(["git", "add", "tracked.txt"], cwd=source, check=True)
            subprocess.run(["git", "commit", "-m", "snapshot"], cwd=source, check=True, capture_output=True)
            commit = subprocess.run(
                ["git", "rev-parse", "HEAD"],
                cwd=source,
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()

            bundle = root / "repo.bundle"
            meta = SNARKDEPLOY.create_git_bundle(source, commit, bundle)
            self.assertTrue(bundle.is_file())
            self.assertEqual(meta["sha256"], hashlib.sha256(bundle.read_bytes()).hexdigest())
            self.assertNotEqual(
                subprocess.run(
                    ["git", "show-ref", "--verify", "--quiet", meta["ref"]],
                    cwd=source,
                ).returncode,
                0,
            )

            restored = root / "restored"
            restored.mkdir()
            subprocess.run(["git", "init"], cwd=restored, check=True, capture_output=True)
            SNARKDEPLOY.fetch_git_bundle(restored, bundle, meta["ref"])
            subprocess.run(["git", "checkout", "--detach", commit], cwd=restored, check=True, capture_output=True)
            self.assertEqual((restored / "tracked.txt").read_text(encoding="utf-8"), "offline recovery\n")

    def test_cached_sha256_reuses_unchanged_file_and_invalidates_on_change(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "model.bin"
            target.write_bytes(b"first payload")
            cache = {}
            first, hit = SNARKDEPLOY.cached_sha256(target, target.stat(), cache)
            self.assertFalse(hit)
            second, hit = SNARKDEPLOY.cached_sha256(target, target.stat(), cache)
            self.assertTrue(hit)
            self.assertEqual(first, second)
            target.write_bytes(b"changed payload with different length")
            third, hit = SNARKDEPLOY.cached_sha256(target, target.stat(), cache)
            self.assertFalse(hit)
            self.assertNotEqual(first, third)

    def test_hash_cache_can_seed_from_previous_recovery_inventory(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            models = root / "models"
            models.mkdir()
            bundle = root / "snark-recovery-20260101-010101.zip"
            heavy = [{
                "id": "models",
                "root": str(models),
                "files": [{
                    "path": "model.gguf",
                    "bytes": 123,
                    "mtime_ns": 456,
                    "sha256": "a" * 64,
                }],
            }]
            with zipfile.ZipFile(bundle, "w") as archive:
                archive.writestr("heavy-inventory.json", json.dumps(heavy))
            cache = {}
            seeded, source = SNARKDEPLOY.seed_hash_cache_from_latest_bundle(root, cache)
            self.assertEqual(seeded, 1)
            self.assertEqual(source, bundle)
            key = SNARKDEPLOY.hash_cache_key(models / "model.gguf")
            self.assertEqual(cache[key]["sha256"], "a" * 64)

    def test_git_bundle_unshallows_source_and_restores_full_commit(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            origin_work = root / "origin-work"
            origin_work.mkdir()
            subprocess.run(["git", "init"], cwd=origin_work, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=origin_work, check=True)
            subprocess.run(["git", "config", "user.name", "SnarkDeploy Test"], cwd=origin_work, check=True)

            tracked = origin_work / "tracked.txt"
            tracked.write_text("first\n", encoding="utf-8")
            subprocess.run(["git", "add", "tracked.txt"], cwd=origin_work, check=True)
            subprocess.run(["git", "commit", "-m", "first"], cwd=origin_work, check=True, capture_output=True)
            tracked.write_text("second\n", encoding="utf-8")
            subprocess.run(["git", "commit", "-am", "second"], cwd=origin_work, check=True, capture_output=True)

            origin_bare = root / "origin.git"
            subprocess.run(["git", "clone", "--bare", str(origin_work), str(origin_bare)], check=True, capture_output=True)

            shallow = root / "shallow"
            origin_url = origin_bare.resolve().as_uri()
            subprocess.run(
                ["git", "clone", "--depth=1", origin_url, str(shallow)],
                check=True,
                capture_output=True,
            )
            self.assertEqual(
                subprocess.run(
                    ["git", "rev-parse", "--is-shallow-repository"],
                    cwd=shallow,
                    check=True,
                    capture_output=True,
                    text=True,
                ).stdout.strip(),
                "true",
            )
            commit = subprocess.run(
                ["git", "rev-parse", "HEAD"],
                cwd=shallow,
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()

            bundle = root / "shallow.bundle"
            meta = SNARKDEPLOY.create_git_bundle(shallow, commit, bundle)
            self.assertEqual(
                subprocess.run(
                    ["git", "rev-parse", "--is-shallow-repository"],
                    cwd=shallow,
                    check=True,
                    capture_output=True,
                    text=True,
                ).stdout.strip(),
                "false",
            )

            restored = root / "restored"
            restored.mkdir()
            subprocess.run(["git", "init"], cwd=restored, check=True, capture_output=True)
            SNARKDEPLOY.fetch_git_bundle(restored, bundle, meta["ref"])
            subprocess.run(
                ["git", "checkout", "--detach", commit],
                cwd=restored,
                check=True,
                capture_output=True,
            )
            self.assertEqual((restored / "tracked.txt").read_text(encoding="utf-8"), "second\n")
            history = subprocess.run(
                ["git", "rev-list", "--count", commit],
                cwd=restored,
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()
            self.assertEqual(history, "2")

    def test_restore_dry_run_uses_bundle_manifest_for_new_component(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bundle = root / "recovery.zip"
            target = root / "future-component"
            manifest = {
                "variables": {
                    "FUTURE_COMPONENT": {"default": str(target)},
                },
                "components": [
                    {
                        "id": "future-component",
                        "label": "Future component",
                        "path": "{{FUTURE_COMPONENT}}",
                        "strategy": "copy",
                        "snapshot": True,
                    }
                ],
                "services": [],
            }
            state = {
                "components": [
                    {
                        "id": "future-component",
                        "path": r"C:\OldMachine\Future",
                        "strategy": "copy",
                        "present": True,
                        "mode": "copy",
                    }
                ]
            }
            with zipfile.ZipFile(bundle, "w") as archive:
                archive.writestr("state.json", json.dumps(state))
                archive.writestr("manifest.json", json.dumps(manifest))
                archive.writestr("system.json", "{}")
                archive.writestr("heavy-inventory.json", "[]")

            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = SNARKDEPLOY.restore(SimpleNamespace(bundle=str(bundle), dry_run=True))

            self.assertEqual(code, 0)
            self.assertIn("future-component: copy", output.getvalue())
            self.assertIn(str(target), output.getvalue())
            self.assertNotIn("skip unknown component", output.getvalue())


if __name__ == "__main__":
    unittest.main()
