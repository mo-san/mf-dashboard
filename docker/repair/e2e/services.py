"""Run one poll of the real daemons, preserving only the state they persist on disk."""
import json
import os
from pathlib import Path
import sys
from unittest.mock import Mock, patch

import mf_repair as repair
import worker

ROOT = Path("/state")
REPOSITORY = ROOT / "remote.git"


def respond(args, cwd, **kwargs):
    if args[0] != "codex":
        return repair.run(args, cwd, **kwargs)
    event = json.loads(kwargs["data"].removeprefix(worker.PROMPT))["incident"]
    with (ROOT / "investigations").open("a") as log:
        print(event["runId"], file=log)
    return json.dumps({"report": "操作前の待機時間を確認", "diff": "",
                       "timeoutMs": 30000 if repair.eligible(event) else 0})


def poll(role):
    repair.REMOTE = worker.REMOTE = REPOSITORY.as_uri()
    if role in ("worker", "worker_crash"):
        with patch.object(worker, "run", respond):
            if role == "worker_crash":
                with patch.object(worker, "publish", side_effect=lambda *_: os._exit(75)):
                    worker.main()
                return
            worker.main()
        return

    # A local Git transport needs no credentials. Keep the real push and receive hooks.
    sys.argv = ["controller", str(ROOT / "checkout"), str(ROOT)]
    clock = Mock()
    clock.sleep.side_effect = StopIteration
    # Do not patch time.sleep globally: subprocess.wait also uses it for timeouts.
    with patch.object(repair, "app_token", return_value="test-only"), \
         patch.object(repair, "time", clock):
        try:
            repair.main()
        except StopIteration:
            pass


if __name__ == "__main__":
    poll(sys.argv[1])
