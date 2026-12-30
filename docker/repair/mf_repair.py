"""pi4 上の障害記録を検査し、承認済みの変更だけを反映する。"""
import argparse
from contextlib import contextmanager
import fcntl
import base64
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
import time
import urllib.request

REPO = "mo-san/mf-dashboard"
REMOTE = f"https://github.com/{REPO}.git"
SOURCE = "apps/crawler/src/scrapers/refresh.ts"
TEST = "apps/crawler/src/scrapers/refresh.test.ts"
BEFORE = "const REFRESH_BUTTON_TIMEOUT_MS = 5000;"
AFTER = "const REFRESH_BUTTON_TIMEOUT_MS = 30000;"
ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
SHA = re.compile(r"[0-9a-f]{64}")
MAX_BYTES = 1024 * 1024


@contextmanager
def deployment_lock():
    path = os.environ.get("MF_DEPLOY_LOCK")
    if not path:
        yield
        return
    with open(path, "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_SH)
        try:
            yield
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


def read_json(path):
    with path.open("rb") as stream:
        raw = stream.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError("record too large")
    return json.loads(raw)


def publish(path, payload):
    temp = path.with_name("." + path.name + ".tmp")
    with temp.open("w") as stream:
        json.dump(payload, stream, ensure_ascii=False)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temp, path)


def valid_incident(event, run_id):
    if not ID.fullmatch(run_id) or event["runId"] != run_id or event["version"] != 1:
        return False
    if event["source"] not in {"scheduled", "manual", "cli", "other"}:
        return False
    if not SHA.fullmatch(event["revision"] or ""):
        return False
    if not re.fullmatch(r"[a-z_]+", event["step"]) or not re.fullmatch(r"[a-z_]+", event["reason"]):
        return False
    if not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", event["finishedAt"]):
        return False
    if set(event) != {"version", "runId", "source", "revision", "step", "reason", "facts", "finishedAt"}:
        return False
    for key, value in event["facts"].items():
        if key == "deposit":
            if set(value) != {"table", "row", "link", "reason"}:
                return False
            if value["link"] not in {"通常", "手動", "その他", "なし"} or value["reason"] not in {
                "口座名が空", "口座名の一致なし", "口座名が複数一致", "登録一覧に口座IDなし", "公式カテゴリなし"
            }:
                return False
            if not all(type(value[k]) is int and 0 < value[k] < 100000 for k in ("table", "row")):
                return False
        elif key not in {"registered", "allAccounts", "categories", "portfolio", "buttonWaitMs"}:
            return False
        elif type(value) is not int or not 0 <= value < 100000:
            return False
    return True


def eligible(event):
    return (event["step"] == "moneyforward_refresh" and event["reason"] == "moneyforward_timeout"
            and event["facts"] == {"buttonWaitMs": 5000})


def approved_files(source, tests):
    """許可する差分をコードで再構成し、AI が返した内容とバイト単位で比較する。"""
    if source.count(BEFORE) != 1 or AFTER in source:
        return None
    if tests.count("timeout: 5000") != 3:
        return None
    return {SOURCE: source.replace(BEFORE, AFTER), TEST: tests.replace("timeout: 5000", "timeout: 30000")}


def run(args, cwd, *, env=None, data=None, timeout=120):
    result = subprocess.run(args, cwd=cwd, env=env, input=data, capture_output=True,
                            text=True, timeout=timeout, check=False)
    if result.returncode:
        raise RuntimeError(f"{args[0]} failed ({result.returncode})")
    return result.stdout


def git(repo, *args, **kwargs):
    return run(["git", *args], repo, **kwargs).strip()


def b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def app_token(app_id, installation_id, key):
    now = int(time.time())
    header = b64(b'{"alg":"RS256","typ":"JWT"}')
    payload = b64(json.dumps({"iat": now - 60, "exp": now + 480, "iss": app_id}).encode())
    message = f"{header}.{payload}"
    signed = subprocess.run(["openssl", "dgst", "-sha256", "-sign", str(key)],
                            input=message.encode(), capture_output=True, check=True)
    jwt = f"{message}.{b64(signed.stdout)}"
    url = f"https://api.github.com/app/installations/{int(installation_id)}/access_tokens"
    body = json.dumps({"repositories": ["mf-dashboard"], "permissions": {"contents": "write"}})
    request = urllib.request.Request(url, data=body.encode(), headers={
        "Authorization": f"Bearer {jwt}", "Accept": "application/vnd.github+json",
        "Content-Type": "application/json", "User-Agent": "mf-dashboard-repair",
    })
    with urllib.request.urlopen(request, timeout=20) as response:
        result = json.load(response)
    if result["permissions"].get("contents") != "write":
        raise RuntimeError("missing contents permission")
    if len(result.get("repositories", [])) != 1 or result["repositories"][0]["full_name"] != REPO:
        raise RuntimeError("unexpected installation scope")
    return result["token"]


def push(repo, commit, app_id, installation_id, key):
    token = app_token(app_id, installation_id, key)
    # 認証情報は push の子プロセスだけに渡す。URL・引数・Git 設定には保存しない。
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0",
           "GIT_ASKPASS": str(Path(__file__).with_name("askpass")),
           "MF_APP_TOKEN": token}
    git(repo, "push", REMOTE, f"{commit}:refs/heads/main", env=env)


def remote_head(repo):
    return git(repo, "ls-remote", REMOTE, "refs/heads/main").split()[0]


def api(path, method="GET"):
    request = urllib.request.Request("http://crawler:8766/" + path, method=method,
        headers={"Authorization": "Bearer " + os.environ["REFRESH_TOKEN"]})
    with urllib.request.urlopen(request, timeout=90) as response:
        return json.load(response)


def current(repo):
    return api("repair/status")


def source_hash(repo):
    return run(["node", "/opt/repair/source-hash.mjs"], repo).strip()


def check_base(repo, event):
    if git(repo, "status", "--porcelain") or git(repo, "branch", "--show-current") != "main":
        raise RuntimeError("checkout changed")
    if git(repo, "rev-parse", "HEAD") != event["commit"] or remote_head(repo) != event["commit"]:
        raise RuntimeError("main changed")
    state = current(repo)
    if state["runId"] != event["runId"] or state["runStatus"] != "failed" or state["running"]:
        raise RuntimeError("another run started")
    if state["revision"] != event["revision"] or source_hash(repo) != event["revision"]:
        raise RuntimeError("running revision changed")


def probe(repo):
    return api("repair/probe", "POST")["ready"] is True


def verify(repo, event, answer, *, apply):
    """AI のテスト結果は参考情報。許可した差分を別の作業ツリーで再検証する。"""
    base = event["commit"]
    files = approved_files(*(run(["git", "show", f"{base}:{path}"], repo) for path in (SOURCE, TEST)))
    if files is None or answer.get("files") != files or answer.get("changed") != sorted(files):
        raise RuntimeError("outside approved diff")
    with tempfile.TemporaryDirectory(prefix="mf-verify-") as tmp:
        tree = Path(tmp)
        git(tree, "clone", "--no-local", "--quiet", str(repo), ".")
        if git(tree, "rev-parse", "HEAD") != base:
            raise RuntimeError("base changed")
        for path, content in files.items():
            (tree / path).write_text(content)
        run(["pnpm", "install", "--frozen-lockfile", "--ignore-scripts"], tree, timeout=300)
        test = ["pnpm", "--filter", "@mf-dashboard/crawler", "test", "src/scrapers/refresh.test.ts"]
        (tree / SOURCE).write_text(files[SOURCE].replace(AFTER, BEFORE))
        before = subprocess.run(test, cwd=tree, capture_output=True, text=True, timeout=120)
        if before.returncode != 1 or "timeout: 30000" not in before.stderr + before.stdout:
            raise RuntimeError("failure not reproduced")
        (tree / SOURCE).write_text(files[SOURCE])
        for command in (test, ["pnpm", "--filter", "@mf-dashboard/crawler", "test"],
                        ["pnpm", "--filter", "@mf-dashboard/crawler", "typecheck"],
                        ["pnpm", "exec", "oxlint", "--type-aware", *files],
                        ["pnpm", "exec", "oxfmt", "--check", *files]):
            run(command, tree, timeout=300)
        if not apply:
            return None
        git(tree, "add", "--", *files)
        if set(git(tree, "diff", "--cached", "--name-only").splitlines()) != set(files):
            raise RuntimeError("unexpected changes")
        git(tree, "config", "user.name", "mf-dashboard repair")
        git(tree, "config", "user.email", "mf-dashboard-repair@users.noreply.github.com")
        git(tree, "switch", "-c", "fix/refresh-button-" + event["runId"])
        git(tree, "commit", "-m", "fix(crawler): 一括更新ボタンの待機時間を30秒に延ばす")
        fix = git(tree, "rev-parse", "HEAD")
        git(tree, "switch", "main")
        git(tree, "merge", "--no-ff", fix, "-m", "Merge refresh button timeout fix")
        commit = git(tree, "rev-parse", "HEAD")
        if git(tree, "rev-parse", "HEAD^") != base or git(tree, "rev-parse", "HEAD^{tree}") != git(tree, "rev-parse", fix + "^{tree}"):
            raise RuntimeError("unexpected merge")
        check_base(repo, event)
        digest = source_hash(tree)
        publish_commit(tree, repo, commit, event)
        return digest


def publish_commit(tree, repo, commit, event):
    # GitHub へ送る前に親コミットが同じであることを確認する。
    if remote_head(repo) != event["commit"]:
        raise RuntimeError("main advanced")
    push(tree, commit, os.environ["MF_APP_ID"], os.environ["MF_INSTALLATION_ID"],
         Path("/run/github/github.pem"))
    return commit


def notify(message):
    url = os.environ.get("MF_NTFY_URL")
    if not url:
        return
    request = urllib.request.Request(url, data=message.encode(), method="POST")
    with urllib.request.urlopen(request, timeout=10):
        pass


def retry_after_deploy(db, root, repo, run_id, revision):
    state = current(repo)
    if state["running"]:
        return
    if state["revision"] != revision:
        if state["revision"] != read_json(root / "requests" / (run_id + ".json"))["revision"]:
            complete(db, run_id, "別の版が反映済み・再実行停止")
        return
    if state.get("runId") != run_id or state.get("runStatus") != "failed":
        complete(db, run_id, "別の更新が実行済み・再実行停止")
        return
    update(db, run_id, "再実行要求済み")
    retry = api("runs", "POST")["runId"]
    if not ID.fullmatch(retry):
        raise RuntimeError("invalid retry ID")
    update(db, run_id, "再実行中", retry)


def recheck(repo, retry_id):
    state = current(repo)
    if state["runId"] != retry_id:
        raise RuntimeError("retry replaced")
    if state["runStatus"] == "running" or state.get("running"):
        return None
    done = {item["step"] for item in state["timeline"] if item["status"] == "done"}
    if state["runStatus"] != "success" or not {"database_save", "web_cache_refresh"} <= done:
        return "再実行失敗"
    latest = state.get("latest")
    if not latest or latest < state["startedAt"]:
        return "DB更新未確認"
    if any(item["status"] == "warning" for item in state["timeline"]):
        return "更新成功（警告あり）"
    return "更新成功"


def update(db, run_id, status, retry=None):
    db.execute("update jobs set status=?, retry=? where id=?", (status, retry, run_id))
    db.commit()


def complete(db, run_id, status):
    db.execute("update jobs set status=? where id=?", (status, run_id))
    db.commit()
    notify(f"mf-dashboard {run_id}: {status}")


def process_answer(db, repo, event, answer, enabled):
    run_id = event["runId"]
    if not eligible(event) or answer.get("timeoutMs") != 30000 or not answer.get("files") or answer.get("changed") != sorted([SOURCE, TEST]):
        complete(db, run_id, "承認待ち")
        return
    if not enabled:
        verify(repo, event, answer, apply=False)
        complete(db, run_id, "検証成功・反映停止中")
        return
    check_base(repo, event)
    if not probe(repo):
        complete(db, run_id, "操作前の遅延を再現できず承認待ち")
        return
    update(db, run_id, "反映中")
    revision = verify(repo, event, answer, apply=True)
    db.execute("update jobs set revision=? where id=?", (revision, run_id))
    update(db, run_id, "定期デプロイ待ち")
    notify(f"mf-dashboard {run_id}: push 完了・定期デプロイ待ち")


def checkout(repo, event):
    if not repo.exists():
        git(repo.parent, "clone", "--quiet", REMOTE, str(repo))
    git(repo, "fetch", "origin", "main")
    git(repo, "merge", "--ff-only", "origin/main")
    if source_hash(repo) != event["revision"]:
        raise RuntimeError("source differs from main")
    return git(repo, "rev-parse", "HEAD")


def scan(db, root, repo, enabled):
    for run_id, in db.execute("select id from jobs where status='反映中'").fetchall():
        complete(db, run_id, "反映中に中断・要確認")
    if db.execute("select 1 from jobs where status='再実行要求済み'").fetchone():
        return
    for run_id, revision in db.execute("select id, revision from jobs where status='定期デプロイ待ち'").fetchall():
        if enabled:
            try:
                retry_after_deploy(db, root, repo, run_id, revision)
                if db.execute("select status from jobs where id=?", (run_id,)).fetchone()[0] == "再実行中":
                    return
            except (OSError, RuntimeError, ValueError, KeyError):
                if db.execute("select status from jobs where id=?", (run_id,)).fetchone()[0] == "再実行要求済み":
                    notify(f"mf-dashboard {run_id}: 再実行の受付状態が不明、処理を停止")
                raise
    for path in sorted((root / "incidents").glob("*.json")):
        run_id = path.stem
        if not ID.fullmatch(run_id):
            continue
        if db.execute("select 1 from jobs where id=? or retry=?", (run_id, run_id)).fetchone():
            continue
        if db.execute("select 1 from jobs where status='再実行要求済み'").fetchone():
            # POSTの応答が失われた場合は、再実行IDが確定するまで次の処理を止める。
            return
        try:
            event = read_json(path)
            if not valid_incident(event, run_id):
                db.execute("insert into jobs(id,status) values (?,?)", (run_id, "診断情報の不足"))
                db.commit()
                notify(f"mf-dashboard {run_id}: 診断情報の不足・要確認")
                continue
        except (ValueError, OSError, TypeError, KeyError):
            continue
        try:
            event["commit"] = checkout(repo, event)
        except (OSError, RuntimeError, subprocess.SubprocessError):
            db.execute("insert into jobs(id,status) values (?,?)", (run_id, "稼働版の確認失敗"))
            db.commit()
            notify(f"mf-dashboard {run_id}: 稼働版を確認できず要確認")
            continue
        publish(root / "requests" / path.name, event)
        db.execute("insert into jobs(id,status) values (?,?)", (run_id, "調査中"))
        db.commit()
    for run_id, status, retry in db.execute("select id, status, retry from jobs where status in ('調査中','再実行中')").fetchall():
        try:
            if retry:
                result = recheck(repo, retry)
                if result:
                    complete(db, run_id, result)
                continue
            path = root / "answers" / f"{run_id}.json"
            if not path.exists():
                continue
            answer = read_json(path)
            event = read_json(root / "requests" / path.name)
            if answer.get("interrupted") is True:
                complete(db, run_id, "調査中に中断・要確認")
                continue
            if answer.get("error"):
                complete(db, run_id, "AI 調査失敗")
                continue
            process_answer(db, repo, event, answer, enabled)
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, KeyError, TypeError, sqlite3.Error):
            status = db.execute("select status from jobs where id=?", (run_id,)).fetchone()[0]
            if status == "再実行要求済み":
                notify(f"mf-dashboard {run_id}: 再実行の受付状態が不明、処理を停止")
                return
            complete(db, run_id, "自動処理停止・要確認")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("repo", type=Path)
    parser.add_argument("state", type=Path)
    args = parser.parse_args()
    with sqlite3.connect(args.state / "db/jobs.db") as db:
        db.execute("create table if not exists jobs(id text primary key, status text, retry text, revision text)")
        db.execute("create unique index if not exists retry_id on jobs(retry)")
        while True:
            try:
                with deployment_lock():
                    scan(db, args.state, args.repo, os.environ.get("MF_AUTO_APPLY") == "true")
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, KeyError, TypeError, sqlite3.Error):
                print("自動処理を中断しました。次の確認を待ちます。", flush=True)
            time.sleep(30)


if __name__ == "__main__":
    main()
