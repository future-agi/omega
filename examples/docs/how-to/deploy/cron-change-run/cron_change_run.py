"""Change a support-bot cron, run it now while paused, then resume its schedule."""
import json
import os
import sys

# For this checkout's isolated test; installed clients need no path adjustment.
sys.dont_write_bytecode = True
if "OMEGA_PY_CLIENT" in os.environ:
    sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import RemoteAgentError, connect


# Step 1: create an annual reminder, or use the id of a cron you already own.
def create_cron(client):
    return client.crons.create({
        "entry": "support",
        "schedule": "0 0 1 1 *",
        "timezone": "UTC",
        "input": "Where is order 7?",
        "metadata": {"topic": "orders", "legacy": True},
    })


# Step 2: replace the schedule, time zone, input and metadata in one update.
def change_cron(client, cron_id):
    return client.crons.update(
        cron_id,
        schedule="0 9 1 7 *",
        timezone="America/New_York",
        input="Where is order 42?",
        metadata={"topic": "shipping"},  # Replaces metadata; "legacy" is not retained.
    )


# Step 3: pause scheduled firings. The view shows nextRunAt: None while paused.
def pause_cron(client, cron_id):
    return client.crons.pause(cron_id)


# Step 4: start once now, even paused; retry the same request with the same key.
def run_now(client, cron_id, key="support-reminder-now-1"):
    run = client.crons.run(cron_id, idempotency_key=key)
    replay = client.crons.run(cron_id, idempotency_key=key)
    # Run-now starts a background run. Join it to read the completed result.
    finished = client.runs.join(run["id"])
    after = client.crons.get(cron_id)
    return {"run": run, "replay": replay, "finished": finished, "after": after}


# Step 5: resume scheduled firings; run-now itself did not resume or reschedule them.
def resume_cron(client, cron_id):
    return client.crons.resume(cron_id)


# Step 6: run-now refuses a fresh thread that must be deleted on completion.
def refuse_deleted_thread(client):
    cron = client.crons.create({
        "entry": "support", "schedule": "0 0 1 1 *", "input": "Where is order 7?",
        "newThread": True, "onRunCompleted": "delete",
    })
    try:
        client.crons.pause(cron["id"])
        client.crons.run(cron["id"], idempotency_key="delete-thread-now")
        raise RuntimeError("Expected run-now to be unavailable")
    except RemoteAgentError as error:
        if error.code != "cron_run_unavailable":
            raise
        return {"status": error.status, "code": error.code}  # 409, cron_run_unavailable
    finally:
        client.crons.delete(cron["id"])


# Step 7: a changed input is a different request. Use a new key for a new manual run.
def refuse_changed_input(client):
    cron = create_cron(client)
    try:
        client.crons.pause(cron["id"])
        run = client.crons.run(cron["id"], idempotency_key="before-input-change")
        first = client.runs.join(run["id"])
        client.crons.update(cron["id"], input="Where is order 99?")
        try:
            client.crons.run(cron["id"], idempotency_key="before-input-change")
            raise RuntimeError("Expected the reused key to be refused")
        except RemoteAgentError as error:
            if error.code != "idempotency_conflict":
                raise
            refusal = {"status": error.status, "code": error.code}  # 422, idempotency_conflict
        next_run = client.crons.run(cron["id"], idempotency_key="after-input-change")
        fresh = client.runs.join(next_run["id"])
        return {"first": first, "refusal": refusal, "fresh": fresh}
    finally:
        client.crons.delete(cron["id"])


# Step 8: connect and run the steps. The main reminder is left resumed.
def main(url=None, token=None):
    client = connect(url or os.environ["OMEGA_URL"], token=token or os.environ["OMEGA_TOKEN"])
    created = create_cron(client)
    changed = change_cron(client, created["id"])
    paused = pause_cron(client, created["id"])
    now = run_now(client, created["id"])
    resumed = resume_cron(client, created["id"])
    unavailable = refuse_deleted_thread(client)
    conflict = refuse_changed_input(client)
    return {
        "created": created, "changed": changed, "paused": paused, "now": now,
        "resumed": resumed, "unavailable": unavailable, "conflict": conflict,
    }


if __name__ == "__main__":
    print(json.dumps(main()))
