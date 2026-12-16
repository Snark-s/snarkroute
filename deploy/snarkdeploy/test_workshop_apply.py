"""Exercise the isolated change and rollback boundary with real SnarkDeploy archives."""
import unittest
from workshop_apply import rehearsal, inventory, apply, rollback


class ApplyTests(unittest.TestCase):
    def setUp(self):
        self.base = self.enterContext(rehearsal())
        self.active = self.base / "active"
        self.candidate = self.base / "candidate"
        for tree, build in [(self.active / "snarkroute/build", "v1"), (self.candidate, "v2")]:
            tree.mkdir(parents=True)
            (tree / "entry").write_text(build)
        (self.active / "snarkroute/task").write_text("paused")
        (self.active / "peer").mkdir()
        (self.active / "peer/library").write_text("intact")
        self.original = inventory(self.active)
        self.next = inventory(self.candidate)
        self.checked = []

    def probe(self, root):
        self.checked.append((root / "snarkroute/build/entry").read_text())
        return {"tasks": 1, "blocked": False}

    def change(self, probe=None):
        return apply(self.base, self.original, self.next, probe or self.probe)

    def test_update_and_explicit_rollback(self):
        result = self.change()
        self.assertEqual(result["status"], "applied")
        self.assertEqual(result["changed"], ["snarkroute"])
        self.assertEqual((self.active / "snarkroute/task").read_text(), "paused")
        rollback(self.base, self.original, self.probe)
        self.assertEqual(self.checked, ["v1", "v2", "v1"])
        self.assertEqual(inventory(self.active), self.original)

    def test_failed_probe_restores_all_components_from_archive(self):
        def probe(root):
            status = self.probe(root)
            if self.checked[-1] == "v2":
                (root / "peer/library").write_text("damaged")
                raise RuntimeError("API mismatch")
            return status
        result = self.change(probe)
        self.assertEqual(result["status"], "rolled_back")
        self.assertEqual(self.checked, ["v1", "v2", "v1"])
        self.assertEqual(inventory(self.active), self.original)

    def test_archive_loss_keeps_original_but_never_claims_a_verified_rollback(self):
        def fail(root):
            status = self.probe(root)
            if self.checked[-1] == "v2":
                bundle, = (self.base / "bundle").glob("*.zip")
                bundle.write_bytes(b"broken")
                raise RuntimeError("rejected")
            return status
        with self.assertRaisesRegex(RuntimeError, "archive changed"):
            self.change(fail)
        self.assertEqual(inventory(self.active), self.original)

    def test_busy_or_unknown_status_fails_before_snapshot(self):
        for state in ({"blocked": True}, {}, None):
            with self.assertRaises(RuntimeError):
                self.change(lambda root: state)
            self.assertFalse((self.base / "bundle").exists())
            self.assertEqual(inventory(self.active), self.original)

    def test_uncommitted_input_never_activates(self):
        (self.candidate / "extra").write_text("edit")
        with self.assertRaises(RuntimeError):
            self.change()
        self.assertEqual(self.checked, [])

    def test_does_not_roll_back_over_new_data(self):
        self.change()
        (self.active / "snarkroute/task").write_text("new work")
        with self.assertRaises(RuntimeError):
            rollback(self.base, self.original, self.probe)
        self.assertEqual((self.active / "snarkroute/task").read_text(), "new work")

    def test_disk_drift_during_preflight_is_preserved(self):
        def mutate(root):
            (root / "peer/library").write_text("new work")
            return self.probe(root)
        with self.assertRaises(RuntimeError):
            self.change(mutate)
        self.assertEqual((self.active / "peer/library").read_text(), "new work")
        self.assertEqual(self.checked, ["v1"])
