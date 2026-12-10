# Schedule runs, keep memory and go back in time on a deployed agent, from Python.
import os

from omega_client import connect
from omega_client.aio import async_connect


def support_bot():
    return connect(os.environ["SUPPORT_BOT_URL"], os.environ["SUPPORT_BOT_TOKEN"])


def create_cron(client):
    cron = client.crons.create({
        "entry": "support",
        "schedule": "0 9 * * 1-5",
        "timezone": "Europe/Berlin",
        "input": "List the orders still open from yesterday.",
    })
    print("created", cron["id"], cron["schedule"], cron["timezone"])
    return cron


def list_crons(client):
    listed = client.crons.list()
    print(f'{len(listed["crons"])} of {listed["limit"]} crons')
    for cron in listed["crons"]:
        print(cron["id"], "paused" if cron["paused"] else "active")
    return listed


def pause_and_resume(client, cron_id):
    paused = client.crons.pause(cron_id)
    print("paused, next run", paused["nextRunAt"])
    resumed = client.crons.resume(cron_id)
    print("resumed, next run set:", resumed["nextRunAt"] is not None)
    return paused, resumed


def delete_cron(client, cron_id):
    deleted = client.crons.delete(cron_id)
    print("deleted", deleted["id"])
    return deleted


def remember(client):
    value = {"language": "German", "channel": "email"}
    thirty_days = 30 * 24 * 60 * 60
    put = client.store.put_item(["users", "u1"], "preferences", value, ttl_seconds=thirty_days)
    item = client.store.get_item(["users", "u1"], "preferences")
    print(item["key"], item["value"]["language"], item["value"]["channel"])
    return put, item


def search(client):
    found = client.store.search_items(
        ["users"], query="german", filter={"channel": "email"}, limit=5,
    )
    print(found["mode"], ", ".join(item["key"] for item in found["items"]))
    return found


def list_namespaces(client):
    namespaces = client.store.list_namespaces(prefix=["users"])
    print(", ".join("/".join(namespace) for namespace in namespaces))
    return namespaces


def forget(client):
    deleted = client.store.delete_item(["users", "u1"], "preferences")
    print("deleted", deleted["deleted"])
    return deleted


def ask(client, question):
    run = client.runs.wait({"entry": "support", "input": question})
    print(run["status"], run["output"])
    return run


def earlier_checkpoint_id(client, run_id):
    page = client.runs.checkpoints(run_id)
    # Newest first: the newest is where the run ended, so take the oldest on this page.
    return page["items"][-1]["checkpoint"]["id"]


def preview_replay(client, run_id, checkpoint_id):
    plan = client.runs.preview_fork(run_id, {"checkpointId": checkpoint_id})["plan"]
    print(plan["kind"], "from step", plan["step"], "runs", ", ".join(plan["willRun"]))
    print("not rewound:", ", ".join(plan["notRewound"]))
    return plan


def replay(client, run_id, checkpoint_id, reason):
    result = client.runs.fork(run_id, {"checkpointId": checkpoint_id, "reason": reason})
    run = result["run"]
    print(result["plan"]["kind"], run["id"], run["status"])
    return result


async def remember_async():
    client = async_connect(os.environ["SUPPORT_BOT_URL"], os.environ["SUPPORT_BOT_TOKEN"])
    await client.store.put_item(["users", "u2"], "preferences", {"language": "French"})
    item = await client.store.get_item(["users", "u2"], "preferences")
    await client.store.delete_item(["users", "u2"], "preferences")
    return item["value"]


def start_later(client, question):
    run = client.runs.create({"entry": "support", "input": question}, after_seconds=2)
    print(run["status"], "until", run["policy"]["startAfter"])
    return run


def read_until_started(client, run_id):
    stream = client.runs.join_stream(run_id)
    try:
        for part in stream:
            if part["event"] == "workflow.started":
                break
    finally:
        stream.close()  # The read drops here.
    print("dropped after event", stream.last_event_id)
    return stream.last_event_id


def read_the_rest(client, run_id, last_event_id):
    stream = client.runs.join_stream(run_id, last_event_id=last_event_id)
    try:
        parts = list(stream)
    finally:
        stream.close()
    first = next(part["id"] for part in parts if part["id"] is not None)
    print("resumed at event", first, "and read to", parts[-1]["event"])
    return parts
