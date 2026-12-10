"""Page, filter and count the same support-bot deployment from Python, without a model API key."""
import json
import os
import sys
from datetime import datetime, timedelta, timezone
from uuid import uuid4

# Use the explicitly supplied checkout SDK, even with Python's isolated mode (-I).
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect


# Step 1: create a small, namespaced set. A fresh namespace keeps repeated runs independent.
def create_records(client, namespace):
    metadata = {"example": namespace}
    thread_ids, run_ids, cron_ids, assistant_ids = [], [], [], []
    for name in ["Page 1", "Page 2", "Page 3"]:
        thread = client.threads.create({"entryId": "support", "name": name, "metadata": metadata})
        thread_ids.append(thread["id"])
    thread_id = thread_ids[0]
    for text in ["Where is order 42?", "When does order 43 ship?"]:
        run = client.runs.wait(
            {"entry": "support", "input": text, "preset": None}, thread_id=thread_id
        )
        run_ids.append(run["id"])
    # A different status makes it clear that runs.list filters BEFORE taking its page.
    paused = client.runs.wait({
        "entry": "support", "input": "Wait before answering", "preset": None,
        "breakpoints": {"before": ["support"]},
    }, thread_id=thread_id)
    run_ids.append(paused["id"])
    # Schedule an hour ahead, then pause each cron; no scheduled runs are needed.
    later = datetime.now(timezone.utc) + timedelta(hours=1)
    schedule = f"{later.minute} {later.hour} * * *"
    for owner in [thread_id, thread_id, thread_ids[1]]:
        cron = client.crons.create_for_thread(owner, {
            "entry": "support", "input": "Check shipping", "preset": None, "metadata": metadata,
            "schedule": schedule, "timezone": "UTC",
        })
        client.crons.pause(cron["id"])
        cron_ids.append(cron["id"])
    for name in ["Support orders", "Support returns", "Other questions"]:
        assistant = client.assistants.create(
            "support", {"name": name, "config": {"metadata": metadata}}
        )
        assistant_ids.append(assistant["id"])
    return {
        "threadIds": thread_ids, "runIds": run_ids,
        "cronIds": cron_ids, "assistantIds": assistant_ids,
    }


# Step 2: runs.list sends status, limit and offset; the server filters BEFORE taking the page.
def page_runs(client, thread_id):
    all_runs = client.runs.list(thread_id=thread_id)  # No options: no default page.
    filters = {"thread_id": thread_id, "status": "succeeded", "limit": 1}
    first = client.runs.list(**filters, offset=0)
    second = client.runs.list(**filters, offset=1)
    beyond = client.runs.list(**filters, offset=2)
    failed = client.runs.list(thread_id=thread_id, status="failed", limit=10, offset=0)
    # Each filtered page's total counts matches before paging (2), as this local count does.
    succeeded_count = sum(run["status"] == "succeeded" for run in all_runs["runs"])
    return {"all": all_runs, "first": first, "second": second, "beyond": beyond,
            "failed": failed, "succeededCount": succeeded_count}


# Step 3: threads filter and page on the server. total counts matches BEFORE pagination.
def page_threads(client, namespace):
    metadata = {"example": namespace}
    filters = {"metadata": metadata, "sort": "name", "order": "asc", "limit": 2}
    first = client.threads.list(**filters, offset=0)
    second = client.threads.list(**filters, offset=2)
    total = client.threads.count(metadata=metadata)  # 3, not the first page's length (2).
    idle = client.threads.list(**filters, status="idle")
    idle_count = client.threads.count(metadata=metadata, status="idle")  # 2, not paused.
    return {
        "first": first, "second": second, "total": total, "idle": idle, "idleCount": idle_count,
    }


# Step 4: the server filters, pages and counts crons. Scope by thread, not by deployment-wide totals.
def page_crons(client, thread_id, empty_thread):
    filters = {"entry": "support", "thread_id": thread_id}
    first = client.crons.search(**filters, limit=1, offset=0)
    second = client.crons.search(**filters, limit=1, offset=1)
    beyond = client.crons.search(**filters, limit=1, offset=2)
    total = client.crons.count(**filters)  # 2; count has no pagination options.
    empty_count = client.crons.count(entry="support", thread_id=empty_thread)
    return {
        "first": first, "second": second, "beyond": beyond,
        "total": total, "emptyCount": empty_count,
    }


# Step 5: match active-version metadata and a case-insensitive part of the assistant's name.
def page_assistants(client, namespace):
    filters = {"entry": "support", "metadata": {"example": namespace}, "name": "Support"}
    first = client.assistants.search(**filters, limit=1, offset=0)
    second = client.assistants.search(**filters, limit=1, offset=1)
    beyond = client.assistants.search(**filters, limit=1, offset=2)
    total = client.assistants.count(**filters)  # 2 out of our 3 assistants.
    lowercase_count = client.assistants.count(**{**filters, "name": "support"})  # 2: the case does not matter.
    # The server filters, sorts, pages and counts: search and count each make one request here.
    return {
        "first": first, "second": second, "beyond": beyond,
        "total": total, "lowercaseCount": lowercase_count,
    }


# Step 6: run all steps. Records remain so you can inspect them; crons remain paused.
def main(url=None, token=None, namespace=None):
    client = connect(url or os.environ["OMEGA_URL"], token or os.environ["OMEGA_TOKEN"])
    namespace = namespace or f"page-and-count-py-{uuid4()}"
    created = create_records(client, namespace)
    runs = page_runs(client, created["threadIds"][0])
    threads = page_threads(client, namespace)
    crons = page_crons(client, created["threadIds"][0], created["threadIds"][2])
    assistants = page_assistants(client, namespace)
    return {
        "namespace": namespace, "created": created, "runs": runs,
        "threads": threads, "crons": crons, "assistants": assistants,
    }


if __name__ == "__main__":
    print(json.dumps(main()))
