"""Guard the isolated release check: stand origin and per-revision dependency environments."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock
from urllib.parse import urlsplit

import workshop_release_check as release


class ReleaseCheckTests(unittest.TestCase):
    def test_built_launcher_talks_only_to_the_intercepted_stand(self):
        # Regression: port 4519 sent Publisher status outside the stand and the harness blocked it.
        stand = urlsplit(release.DASHBOARD["ORIGIN"])
        self.assertEqual(release.UI_ENV["VITE_API_BASE_URL"], release.DASHBOARD["ORIGIN"])
        self.assertEqual(release.UI_ENV["VITE_LAUNCHER_CONTROL_PORT"], str(stand.port))
        self.assertEqual(stand.hostname, "127.0.0.1")

    def test_install_never_reaches_the_network_or_owner_configuration(self):
        captured = {}

        def run(command, **kwargs):
            captured.update(kwargs, command=command)
            return type("Result", (), {"returncode": 0, "stdout": "ok", "stderr": ""})()

        with mock.patch.object(release.subprocess, "run", run), \
                mock.patch.dict(os.environ, {"NODE_ENV": "production", "LOCALAPPDATA": tempfile.gettempdir()}), \
                tempfile.TemporaryDirectory() as folder:
            release.pnpm(Path(folder), "install")
        env = captured["env"]
        self.assertEqual(env["COREPACK_ENABLE_NETWORK"], "0")
        self.assertEqual(env["npm_config_offline"], "true")
        self.assertTrue(env["npm_config_userconfig"].startswith(folder))
        self.assertEqual(env["USERPROFILE"], folder)
        # A global NODE_ENV=production silently dropped tsx and vite from the install.
        self.assertNotIn("NODE_ENV", env)

    @unittest.skipUnless(sys.platform == "win32", "Windows junctions")
    def test_dependency_outside_the_revision_environment_is_refused(self):
        import _winapi
        with tempfile.TemporaryDirectory() as temp:
            env, outside = Path(temp) / "env", Path(temp) / "worktree-packages/kie"
            (env / "packages/kie").mkdir(parents=True)
            outside.mkdir(parents=True)
            (env / "apps/launcher/node_modules").mkdir(parents=True)
            scope = env / "apps/server/node_modules/@snarkroute"
            scope.mkdir(parents=True)
            link = scope / "kie"
            _winapi.CreateJunction(str(env / "packages/kie"), str(link))
            try:
                self.assertTrue(release.confined(env))
                os.rmdir(link)
                _winapi.CreateJunction(str(outside), str(link))
                with self.assertRaisesRegex(RuntimeError, "outside the environment: kie"):
                    release.confined(env)
            finally:
                os.rmdir(link)


if __name__ == "__main__":
    unittest.main()
