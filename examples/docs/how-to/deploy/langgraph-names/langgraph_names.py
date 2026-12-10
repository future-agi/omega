"""Call an Omega deployment with LangGraph names and Omega response dictionaries."""
import json
import os
import sys
import uuid

# The isolated test supplies the checkout's client; an installed client needs no path insertion.
if "OMEGA_PY_CLIENT" in os.environ:
    sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect


# Step 1: create your own assistant and thread, without changing the entry's default.
def seed(client, namespace):
    metadata = {"example": namespace}
    assistant = client.assistants.create("support", {
        "name": "Support SDK example",
        "config": {"instructions": "Answer briefly.", "metadata": metadata},
        "default": False,
    })
    thread = client.threads.create({"entryId": "support", "metadata": metadata})
    return {"assistant": assistant, "thread": thread}


# Step 2: search and count only this example's assistant, using active-version metadata.
def find_assistants(client, namespace):
    filters = {"entry": "support", "name": "Support", "metadata": {"example": namespace}}
    matches = client.assistants.search(**filters, limit=10, offset=0)
    total = client.assistants.count(**filters)
    return {"matches": matches, "total": total}


# Step 3: replace the whole config, read versions newest first, and activate version 1.
def change_version(client, assistant_id, namespace):
    updated = client.assistants.update(assistant_id, {
        "config": {"metadata": {"example": namespace, "revision": 2}},
        "note": "Use source instructions instead of an override",
    })
    saved = client.assistants.get_versions(assistant_id, limit=10, offset=0)
    older = client.assistants.get_versions(assistant_id, limit=1, offset=1)
    selected = client.assistants.set_latest(assistant_id, 1)
    return {"updated": updated, "saved": saved, "older": older, "selected": selected}


# Step 4: read the assistant's entry graph and declared schemas, not a preset-specific graph.
def describe_assistant(client, assistant_id):
    graph = client.assistants.get_graph(assistant_id, xray=1)
    schemas = client.assistants.get_schemas(assistant_id)
    return {"graph": graph, "schemas": schemas}


# Step 5: run with the assistant explicitly, then search/count and read state/history.
def read_thread(client, thread_id, assistant_id, namespace):
    run = client.runs.wait({
        "entry": "support", "input": "Where is order 42?", "preset": {"id": assistant_id},
    }, thread_id=thread_id)
    metadata = {"example": namespace}
    matches = client.threads.search(
        metadata=metadata, limit=10, offset=0, sort_by="createdAt", sort_order="asc",
    )
    total = client.threads.count(metadata=metadata)
    state = client.threads.get_state(thread_id)
    history = client.threads.get_history(thread_id, limit=1)
    before = history[0]["checkpoint"] if history else None  # get_history answers a list of ThreadState, newest first.
    older = client.threads.get_history(thread_id, limit=2, **({} if before is None else {"before": before}))
    return {
        "run": run, "matches": matches, "total": total,
        "state": state, "history": history, "older": older,
    }


# Step 6: save an actual event id, close, then reattach strictly after that event.
def resume_stream(client, run_id):
    first = client.runs.join_stream(run_id)
    received = []
    last_event_id = None
    try:
        for part in first:
            received.append(part)
            if part["id"] is not None:
                last_event_id = first.last_event_id
                break
    finally:
        first.close()
    if last_event_id is None:
        raise RuntimeError("The run had no resumable event")
    following = client.runs.join_stream(run_id, last_event_id=last_event_id)
    try:
        resumed = list(following)
    finally:
        following.close()
    return {"lastEventId": last_event_id, "received": received, "resumed": resumed}


# Step 7: pause before support, then cancel and join. A finished run cannot be cancelled.
def cancel_paused(client, thread_id, assistant_id):
    paused = client.runs.wait({
        "entry": "support", "input": "Hold this answer.", "preset": {"id": assistant_id},
        "breakpoints": {"before": ["support"]},
    }, thread_id=thread_id)
    before = client.threads.get_state(thread_id)
    if paused["status"] != "paused":
        raise RuntimeError("Expected a breakpoint pause before cancelling")
    cancelled = client.runs.cancel(paused["id"], "interrupt", wait=True)
    return {"paused": paused, "before": before, "cancelled": cancelled}


# Step 8: connect and run the steps, with a fresh metadata namespace on every invocation.
def main():
    client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
    namespace = f"langgraph-names-py-{uuid.uuid4()}"
    seeded = seed(client, namespace)
    assistant_id, thread_id = seeded["assistant"]["id"], seeded["thread"]["id"]
    assistants = find_assistants(client, namespace)
    versions = change_version(client, assistant_id, namespace)
    description = describe_assistant(client, assistant_id)
    threads = read_thread(client, thread_id, assistant_id, namespace)
    replay = resume_stream(client, threads["run"]["id"])
    # A stream part is a StreamPart (a NamedTuple), which json.dumps writes as a list; dict(part) keeps the field names.
    for key in ("received", "resumed"):
        replay[key] = [dict(part) for part in replay[key]]
    cancellation = cancel_paused(client, thread_id, assistant_id)
    return {
        "namespace": namespace, "seeded": seeded, "assistants": assistants,
        "versions": versions, "description": description, "threads": threads,
        "replay": replay, "cancellation": cancellation,
    }


if __name__ == "__main__":
    print(json.dumps(main()))
