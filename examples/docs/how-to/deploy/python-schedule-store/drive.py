"""Test plumbing, never shown on a page: runs schedule_store.py's functions in the order the page shows them, against
the server SUPPORT_BOT_URL names, and prints one JSON line per step for python-schedule-store.test.ts to check.

    python3 -I drive.py
"""
import asyncio
import json
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
# -I leaves the script's folder and PYTHONPATH off sys.path: name the source checkout and this folder explicitly.
sys.path[:0] = [str(HERE.parents[4] / "sdks" / "python" / "omega_client" / "src"), str(HERE)]

import schedule_store as page  # noqa: E402
from omega_client import RemoteAgentError  # noqa: E402

QUESTION = "Where is order 7?"
REASON = "Check the answer again"


def emit(name, **facts):
    print(json.dumps({"step": name, **facts}), flush=True)


def main():
    client = page.support_bot()

    cron = page.create_cron(client)
    emit("create_cron", cron=cron)
    listed = page.list_crons(client)
    emit("list_crons", ids=[item["id"] for item in listed["crons"]], limit=listed["limit"])
    paused, resumed = page.pause_and_resume(client, cron["id"])
    emit("pause_and_resume", paused=[paused["paused"], paused["nextRunAt"]],
         resumed=[resumed["paused"], resumed["nextRunAt"]])
    emit("delete_cron", deleted=page.delete_cron(client, cron["id"]), left=client.crons.list()["crons"])

    put, item = page.remember(client)
    emit("remember", put=put, item=item)
    found = page.search(client)
    emit("search", mode=found["mode"],
         items=[[found_item["namespace"], found_item["key"], found_item["score"]] for found_item in found["items"]])
    emit("list_namespaces", namespaces=page.list_namespaces(client))
    emit("forget", deleted=page.forget(client), namespaces=client.store.list_namespaces())

    run = page.ask(client, QUESTION)
    emit("ask", id=run["id"], status=run["status"], output=run["output"])
    history = client.runs.checkpoints(run["id"])
    newest = history["items"][0]["checkpoint"]
    checkpoint_id = page.earlier_checkpoint_id(client, run["id"])
    emit("earlier_checkpoint", id=checkpoint_id, newest=newest["id"],
         newest_phase=newest["phase"], count=len(history["items"]), order=history["order"])
    plan = page.preview_replay(client, run["id"], checkpoint_id)
    emit("preview_replay", kind=plan["kind"], run=plan["runId"], checkpoint=plan["checkpointId"],
         from_step=plan["step"], will_run=plan["willRun"], not_rewound=plan["notRewound"])
    result = page.replay(client, run["id"], checkpoint_id, REASON)
    emit("replay", kind=result["plan"]["kind"], checkpoint=result["plan"]["checkpointId"],
         id=result["run"]["id"], status=result["run"]["status"], output=result["run"].get("output"))
    try:
        client.runs.fork(run["id"], {"checkpointId": newest["id"]})
        emit("newest_refused", code=None, status=None)
    except RemoteAgentError as error:
        emit("newest_refused", code=error.code, status=error.status, message=str(error))

    value = asyncio.run(page.remember_async())
    emit("remember_async", value=value, namespaces=client.store.list_namespaces())

    later = page.start_later(client, QUESTION)
    emit("start_later", id=later["id"], status=later["status"], created=later["createdAt"], policy=later["policy"],
         read=client.runs.get(later["id"])["policy"])
    last_event_id = page.read_until_started(client, later["id"])
    emit("read_until_started", last_event_id=last_event_id, seen_at=time.time())
    parts = page.read_the_rest(client, later["id"], last_event_id)
    ended = client.runs.get(later["id"])
    emit("read_the_rest", events=[[part["event"], part["id"]] for part in parts], end=parts[-1]["data"],
         status=ended["status"], output=ended["output"])
    now = client.runs.create({"entry": "support", "input": QUESTION}, after_seconds=0)
    emit("start_now", status=now["status"], policy=now["policy"])
    client.runs.join(now["id"])


if __name__ == "__main__":
    main()
