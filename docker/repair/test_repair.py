import fcntl
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import mf_repair as repair
import worker


class RepairTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.repo = self.root / "repo"
        self.events = self.root / "incidents"
        for path in [self.events, self.root / "requests", self.root / "answers"]:
            path.mkdir(parents=True)
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("create table jobs(id text primary key, status text, retry text, revision text)")
        self.run_id = "00000000-0000-4000-8000-000000000001"
        self.retry = "00000000-0000-4000-8000-000000000002"
        self.event = {
            "runId": self.run_id, "source": "scheduled", "version": 1, "revision": "a" * 64,
            "finishedAt": "2026-12-27T14:00:00.000Z", "step": "moneyforward_refresh",
            "reason": "moneyforward_timeout", "facts": {"buttonWaitMs": 5000},
        }
        self.answer = {"timeoutMs": 30000, "files": {repair.SOURCE: "a", repair.TEST: "b"},
                       "changed": sorted([repair.SOURCE, repair.TEST])}
        checkout = patch.object(repair, "checkout", return_value="a" * 40)
        checkout.start()
        self.addCleanup(checkout.stop)
        self.notify = patch.object(repair, "notify")
        self.notify.start()
        self.addCleanup(self.notify.stop)

    def submit(self):
        repair.publish(self.events / (self.run_id + ".json"), self.event)
        repair.scan(self.db, self.root, self.repo, False)
        repair.publish(self.root / "answers" / (self.run_id + ".json"), self.answer)

    def status(self):
        return self.db.execute("select status from jobs where id=?", (self.run_id,)).fetchone()[0]

    def test_duplicate_and_restart(self):
        self.submit()
        with patch.object(repair, "verify") as verify:
            for _ in range(2):
                repair.scan(self.db, self.root, self.repo, False)
            verify.assert_called_once_with(self.repo, {**self.event, "commit": "a" * 40}, self.answer, apply=False)
            self.assertEqual(self.status(), "検証成功・反映停止中")

    def test_active_investigation_is_not_marked_interrupted(self):
        target = self.root / "answers" / f"{self.run_id}.json"
        with target.with_suffix(".started").open("wb") as active:
            fcntl.flock(active, fcntl.LOCK_EX)
            active.write(b"started\n")
            active.flush()
            with patch.object(worker, "investigate") as investigate:
                worker.investigate_once(self.event, self.root, target)
                investigate.assert_not_called()
            self.assertFalse(target.exists())
        worker.investigate_once(self.event, self.root, target)
        self.assertEqual(repair.read_json(target), {"interrupted": True})

    def test_interrupted_investigation_stops_once(self):
        repair.publish(self.events / f"{self.run_id}.json", self.event)
        repair.scan(self.db, self.root, self.repo, True)
        repair.publish(self.root / "answers" / f"{self.run_id}.json", {"interrupted": True})
        with patch.object(repair, "verify") as verify:
            for _ in range(2):
                repair.scan(self.db, self.root, self.repo, True)
            verify.assert_not_called()
        self.assertEqual(self.status(), "調査中に中断・要確認")
        repair.notify.assert_called_once_with(f"mf-dashboard {self.run_id}: 調査中に中断・要確認")

    def test_no_sensitive_data(self):
        for key in ["accountName", "url", "cookie", "amount"]:
            event = {**self.event, "facts": {key: "Private Value"}}
            self.assertFalse(repair.valid_incident(event, self.run_id))

    def test_deposit_needs_review(self):
        self.event.update(step="database_save", reason="unknown_error",
                          facts={"registered": 20, "allAccounts": 21, "categories": 21,
                                 "deposit": {"table": 1, "row": 4, "link": "なし", "reason": "口座名の一致なし"}})
        self.submit()
        with patch.object(repair, "verify") as verify:
            repair.scan(self.db, self.root, self.repo, True)
            verify.assert_not_called()
            self.assertEqual(self.status(), "承認待ち")

    def test_30s_not_eligible(self):
        self.event["facts"]["buttonWaitMs"] = 30000
        self.assertFalse(repair.eligible(self.event))

    def test_reject_extra_edits(self):
        self.answer["changed"].append("package.json")
        self.submit()
        with patch.object(repair, "verify") as verify:
            repair.scan(self.db, self.root, self.repo, True)
            verify.assert_not_called()
            self.assertEqual(self.status(), "承認待ち")

    def test_diff_exact(self):
        tests = "timeout: 5000\n" * 3
        original = repair.BEFORE + "\n"
        files = repair.approved_files(original, tests)
        self.assertEqual(files[repair.SOURCE], repair.AFTER + "\n")
        self.assertEqual(files[repair.TEST], "timeout: 30000\n" * 3)
        self.assertIsNone(repair.approved_files(repair.AFTER, tests))

    def test_retry_failure_does_not_trigger_another_repair(self):
        self.submit()
        state = {"runId": self.run_id, "running": False, "revision": "a" * 64, "runStatus": "failed"}
        with patch.object(repair, "check_base"), patch.object(repair, "probe", return_value=True), \
             patch.object(repair, "verify", return_value="b" * 64) as verify, \
             patch.object(repair, "current", return_value=state), \
             patch.object(repair, "api", return_value={"runId": self.retry}) as trigger:
            repair.scan(self.db, self.root, self.repo, True)
            self.assertEqual(self.status(), "定期デプロイ待ち")
            repair.scan(self.db, self.root, self.repo, True)
            trigger.assert_not_called()
            state["revision"] = "b" * 64
            repair.scan(self.db, self.root, self.repo, True)
            self.assertEqual(self.status(), "再実行中")
            repair.publish(self.events / (self.retry + ".json"), {**self.event, "runId": self.retry})
            state.update(runId=self.retry, runStatus="failed", timeline=[])
            for _ in range(2):
                repair.scan(self.db, self.root, self.repo, True)
            self.assertEqual(self.status(), "再実行失敗")
            self.assertEqual(self.db.execute("select count(*) from jobs").fetchone()[0], 1)
            trigger.assert_called_once_with("runs", "POST")
            verify.assert_called_once()

    def test_lost_response_does_not_retry(self):
        self.submit()
        state = {"runId": self.run_id, "running": False, "revision": "b" * 64, "runStatus": "failed"}
        with patch.object(repair, "check_base"), patch.object(repair, "probe", return_value=True), \
             patch.object(repair, "verify", return_value="b" * 64), \
             patch.object(repair, "current", return_value=state), \
             patch.object(repair, "api", side_effect=RuntimeError()) as trigger:
            repair.scan(self.db, self.root, self.repo, True)
            with self.assertRaises(RuntimeError):
                repair.scan(self.db, self.root, self.repo, True)
            repair.scan(self.db, self.root, self.repo, True)
            self.assertEqual(self.status(), "再実行要求済み")
            trigger.assert_called_once()

    def test_success_requires_database_write(self):
        state = {"runId": self.retry, "runStatus": "success", "startedAt": "2026-12-27T14:00:00.000Z",
                 "timeline": [{"step": name, "status": "done"} for name in ["database_save", "web_cache_refresh"]]}
        with patch.object(repair, "current", return_value=state):
            self.assertEqual(repair.recheck(self.repo, self.retry), "DB更新未確認")
            state["latest"] = "2026-12-27T14:01:00.000Z"
            self.assertEqual(repair.recheck(self.repo, self.retry), "更新成功")
            state["timeline"].append({"step": "moneyforward_refresh", "status": "warning"})
            self.assertEqual(repair.recheck(self.repo, self.retry), "更新成功（警告あり）")


if __name__ == "__main__":
    unittest.main()
