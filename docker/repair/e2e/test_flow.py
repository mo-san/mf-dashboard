"""Execute only inside the disposable, network-isolated E2E container."""
from contextlib import closing, contextmanager
import http.client
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from threading import Thread
import time

from fixture import Fixture
import mf_repair as repair
from services import ROOT, REPOSITORY

SEED = Path("/seed")
APP = Path("/app")
RELEASE = ROOT / "release"
DATABASE = ROOT / "assets.db"
COUNTER = ROOT / "pushes"
SCENARIO = os.environ.get("SCENARIO", "success")
GIT = REPOSITORY.as_uri()
os.environ.update(
    MF_STATE=str(ROOT), MF_AUTO_APPLY="true", MF_APP_ID="1", MF_INSTALLATION_ID="1",
    REFRESH_TOKEN="e2e", CRAWLER_STATE_PATH=str(ROOT / "state.json"),
    AUTH_STATE_PATH=str(ROOT / "auth.json"), CRAWLER_DEBUG_DIR=str(ROOT / "debug"),
    MF_INCIDENT_DIR=str(ROOT / "incidents"), DB_PATH=str(DATABASE),
    SCRAPE_MODE="month", WEB_URL="http://127.0.0.1:8080", REFRESH_MAX_ATTEMPTS="1",
    GIT_AUTHOR_NAME="E2E", GIT_AUTHOR_EMAIL="e2e@example.invalid",
    GIT_COMMITTER_NAME="E2E", GIT_COMMITTER_EMAIL="e2e@example.invalid",
    GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null", GIT_ALLOW_PROTOCOL="file",
)
repair.REMOTE = GIT


def replace(path, before, after, count=1):
    content = path.read_text()
    assert content.count(before) == count, path
    path.write_text(content.replace(before, after))


def prepare():
    assert not REPOSITORY.exists() and not DATABASE.exists()
    for directory in ("incidents", "requests", "answers", "work", "db"):
        (ROOT / directory).mkdir(exist_ok=True)
    (ROOT / "auth.json").write_text('{"cookies":[],"origins":[]}')
    (ROOT / "investigations").touch()
    COUNTER.touch()
    if SCENARIO not in ("timeout30", "mismatch", "fixture"):
        replace(SEED / repair.SOURCE, repair.AFTER, repair.BEFORE)
        replace(SEED / repair.TEST, "timeout: 30000", "timeout: 5000", 3)
    repair.git(SEED, "init", "-b", "main")
    repair.git(SEED, "add", ".")
    repair.git(SEED, "commit", "-m", "Anonymous crawler baseline")
    repair.git(ROOT, "clone", "--bare", str(SEED), str(REPOSITORY))
    # The state tmpfs is mounted noexec. Keep the receive hook on the container filesystem.
    hooks = Path("/tmp/e2e-hooks")
    hooks.mkdir()
    repair.git(REPOSITORY, "config", "core.hooksPath", str(hooks))
    hook = hooks / "post-receive"
    hook.write_text(f"#!/bin/sh\ncat >> {COUNTER}\n")
    hook.chmod(0o755)
    repair.git(ROOT, "clone", GIT, str(RELEASE))
    return repair.remote_head(SEED)


class Gateway(BaseHTTPRequestHandler):
    """Count actual requests and optionally lose the reply after the crawler accepts it."""
    def log_message(self, *args):
        pass

    def forward(self):
        try:
            with closing(http.client.HTTPConnection("127.0.0.1", 8767, timeout=90)) as conn:
                conn.request(self.command, self.path, headers={"Authorization": self.headers["Authorization"]})
                res = conn.getresponse()
                body = res.read()
        except ConnectionRefusedError:
            self.close_connection = True
            return
        if self.path == "/runs":
            self.server.runs.append(res.status)
            if SCENARIO == "lost" and len(self.server.runs) == 2:
                self.close_connection = True
                return
        self.send_response(res.status)
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = forward


@contextmanager
def gateway():
    with ThreadingHTTPServer(("127.0.0.1", 8766), Gateway) as server:
        server.runs = []
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            yield server.runs
        finally:
            server.shutdown()
            thread.join()


def wait_for(predicate, seconds=120):
    deadline = time.monotonic() + seconds
    state = None
    while time.monotonic() < deadline:
        try:
            state = repair.current(RELEASE)
            if predicate(state):
                return state
        except (ConnectionError, http.client.RemoteDisconnected):
            pass
        time.sleep(0.2)
    raise AssertionError(f"Timed out: {state}")


@contextmanager
def crawler():
    # Materialize the exact Git tree with the image's installed dependencies.
    archive = subprocess.check_output(["git", "archive", "HEAD"], cwd=RELEASE)
    subprocess.run(["tar", "-xf", "-"], cwd=APP, input=archive, check=True)
    digest = repair.source_hash(APP)
    assert digest == repair.source_hash(RELEASE)
    (APP / "crawler-source.sha256").write_text(digest)
    script = APP / "docker/repair/e2e/crawler.mjs"
    proc = subprocess.Popen(["node", "--import", "tsx", str(script)],
                            cwd=APP / "apps/crawler", env={**os.environ, "MF_REPAIR_PROBE": "true"})
    try:
        wait_for(lambda state: state["revision"] == digest, 20)
        yield
    finally:
        proc.terminate()
        proc.wait(timeout=15)
        assert proc.returncode in (0, -15), proc.returncode


def poll(role="controller"):
    env = {key: value for key, value in os.environ.items()
           if key not in ("DB_PATH", "WEB_URL", "AUTH_STATE_PATH", "CRAWLER_STATE_PATH",
                          "CRAWLER_DEBUG_DIR", "MF_INCIDENT_DIR")}
    subprocess.run([sys.executable, str(Path(__file__).with_name("services.py")), role],
                   env=env, check=True, timeout=900)


def check_lock(run_id):
    # Use the same entry point as the cron job while the crawler owns the lock.
    scheduled = subprocess.run(["node", "--import", "tsx", "src/index.ts"],
                               env={**os.environ, "CRAWLER_RUN_SOURCE": "scheduled"},
                               cwd=APP / "apps/crawler", check=True, capture_output=True,
                               text=True, timeout=30)
    assert "already running" in scheduled.stdout + scheduled.stderr
    assert repair.current(RELEASE)["runId"] == run_id
    try:
        start()
    except urllib.error.HTTPError as error:
        assert error.code == 409
    else:
        raise AssertionError("A second manual run was accepted")


def job():
    with sqlite3.connect(ROOT / "db/jobs.db") as db:
        return db.execute("select id,status,retry,revision from jobs").fetchall()


def lines(path):
    return path.read_text().splitlines()


def assert_saved(state, site):
    assert state["runStatus"] == "success", state
    assert site.counts["/clicked"] == site.counts["/api/refresh/"] == 1, site.counts
    with sqlite3.connect(DATABASE) as db:
        assert db.execute("select group_id,refresh_completed,updated_at from daily_snapshots").fetchall() == [
            ("0", 1, state["latest"])]
        assert db.execute("""
            select a.mf_id,h.name,v.amount from holding_values v
            join holdings h on v.holding_id=h.id join accounts a on h.account_id=a.id
        """).fetchall() == [("bank-1", "普通預金", 12345)]
        assert db.execute("select mf_id,amount from transactions").fetchall() == [("tx-1", 100)]
    print("DB: snapshot=1, deposit=12345, transaction=100, web refresh=1", flush=True)


def finished(run_id):
    return wait_for(lambda s: s.get("runId") == run_id and not s["running"])


def start():
    return repair.api("runs", "POST")["runId"]


def main():
    assert SCENARIO in {"success", "lost", "concurrent", "retry_failure", "timeout30", "mismatch",
                        "fixture", "worker_restart"}
    base = prepare()
    delay = {"timeout30": 35000, "mismatch": 0, "fixture": 0}.get(SCENARIO, 6000)
    with Fixture(delay, SCENARIO == "mismatch") as site, gateway() as runs:
        with crawler():
            first = start()
            state = finished(first)
            if SCENARIO == "fixture":
                assert_saved(state, site)
                return
            assert state["runStatus"] == "failed" and not state.get("latest"), state
            event = repair.read_json(ROOT / "incidents" / f"{first}.json")
            print("incident", event, flush=True)
            assert repair.valid_incident(event, first)
            if SCENARIO == "mismatch":
                assert event["facts"]["deposit"]["reason"] == "登録一覧に口座IDなし"
            else:
                assert site.counts["/clicked"] == 0
                assert event["facts"] == {"buttonWaitMs": 30000 if SCENARIO == "timeout30" else 5000}
            poll()
            poll()
            assert job() == [(first, "調査中", None, None)]
            assert len(list((ROOT / "requests").glob("*.json"))) == 1
            if SCENARIO == "worker_restart":
                # Crash after the model call, before worker.main can publish its answer.
                result = subprocess.run([sys.executable, str(Path(__file__).with_name("services.py")),
                                         "worker_crash"], timeout=60)
                assert result.returncode == 75
                assert not list((ROOT / "answers").glob("*.json"))
            poll("worker")
            poll("worker")
            calls = lines(ROOT / "investigations")
            assert calls == [first], f"Expected one model call, got {len(calls)}"
            if SCENARIO == "worker_restart":
                assert repair.read_json(ROOT / "answers" / f"{first}.json") == {"interrupted": True}
                poll()
                poll()
                assert job() == [(first, "調査中に中断・要確認", None, None)], job()
                assert not lines(COUNTER) and runs == [202] and not state.get("latest")
                assert site.counts["/clicked"] == 0
                print("Worker restart: one model call, no push or retry, review required", flush=True)
                return
            poll()
            assert job()[0][1] != "反映中", job()
            poll()
            if SCENARIO in ("timeout30", "mismatch"):
                assert job() == [(first, "承認待ち", None, None)], job()
                assert not lines(COUNTER) and runs == [202]
                return
            assert runs == [202] and site.counts["/clicked"] == 0
            head = repair.remote_head(SEED)
            assert job()[0][1] == "定期デプロイ待ち", job()
            assert lines(COUNTER) == [f"{base} {head} refs/heads/main"], lines(COUNTER)
            assert repair.git(REPOSITORY, "diff", "--name-only", base, head).splitlines() == sorted([
                repair.SOURCE, repair.TEST])
            repair.git(RELEASE, "pull", "--ff-only")
            revision = repair.source_hash(RELEASE)
            assert job() == [(first, "定期デプロイ待ち", None, revision)], job()
            print("verified, pushed once, no retry before deployment", flush=True)
        if SCENARIO == "retry_failure":
            site.pages["/bs/portfolio"] = "障害"
        with crawler():
            poll()
            poll()
            if SCENARIO == "lost":
                assert job() == [(first, "再実行要求済み", None, revision)]
                retry = repair.current(RELEASE)["runId"]
            else:
                _, status, retry, _ = job()[0]
                assert status == "再実行中", job()
            assert retry != first
            if SCENARIO == "concurrent":
                check_lock(retry)
            state = finished(retry)
            poll()
            poll()
            assert runs == ([202, 202, 409] if SCENARIO == "concurrent" else [202, 202])
            assert len(lines(COUNTER)) == 1
            assert lines(ROOT / "investigations") == [first]
            if SCENARIO == "retry_failure":
                assert state["runStatus"] == "failed" and not state.get("latest")
                assert len(list((ROOT / "incidents").glob("*.json"))) == 2
                assert job() == [(first, "再実行失敗", retry, revision)]
            else:
                assert_saved(state, site)
                if SCENARIO == "lost":
                    assert job() == [(first, "再実行要求済み", None, revision)]
                else:
                    assert job() == [(first, "更新成功", retry, revision)], job()


if __name__ == "__main__":
    main()
    print(f"PASS {SCENARIO}")
