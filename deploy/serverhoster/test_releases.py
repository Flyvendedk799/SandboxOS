"""Offline publication tests. No system services or production database required."""
import os
from pathlib import Path
import runpy
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

supervisor = Path(__file__).with_name("serverhoster-supervise-sandboxos")
publish = runpy.run_path(str(supervisor))["publish"]
module = publish.__globals__


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name)
        self.db = self.state / "test.db"
        self.former = "a" * 40 + "-old"
        self.new = "b" * 40 + "-new"
        (self.state / self.former).mkdir()
        (self.state / "current").symlink_to(self.former)
        self.calls = []
        self.ready = True
        self.overrides = patch.dict(module, {
            "STATE": self.state, "DATABASE": self.db,
            "stage": lambda release: (self.state / release).mkdir(),
            "systemctl": self.calls.append,
            "healthy": lambda release: self.ready or release == self.former,
        })
        self.overrides.start()
        self.addCleanup(self.overrides.stop)
        with sqlite3.connect(self.db) as db:
            db.execute("CREATE TABLE deployments(commit_hash,id,status,branch,service_id,created_at,failure_stage,build_log)")
            db.execute("INSERT INTO deployments VALUES(?, 'new', 'success', 'master', ?, 1, NULL, NULL)",
                       (self.new[:40], module["SERVICE"]))

    def test_promote_once(self):
        publish()
        publish()
        self.assertEqual(self.calls, ["stop", "start"])
        self.assertEqual(os.readlink(self.state / "current"), self.new)
        self.assertEqual(os.readlink(self.state / "previous"), self.former)

    def test_unhealthy_build_restores_old_release_and_records_failure(self):
        self.ready = False
        publish()
        publish()
        self.assertEqual(self.calls, ["stop", "start", "stop", "start"])
        self.assertEqual(os.readlink(self.state / "current"), self.former)
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("SELECT status, failure_stage FROM deployments").fetchone(),
                             ("failed", "starting"))

    def test_failed_or_non_master_build_is_ignored(self):
        for status, branch in [("failed", "master"), ("building", "master"), ("success", "preview")]:
            with sqlite3.connect(self.db) as db:
                db.execute("UPDATE deployments SET status=?,branch=?", (status, branch))
            publish()
        self.assertEqual(self.calls, [])
        self.assertEqual(os.readlink(self.state / "current"), self.former)


if __name__ == "__main__":
    unittest.main()
