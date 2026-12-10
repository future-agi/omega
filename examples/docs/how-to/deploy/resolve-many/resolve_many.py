"""Resolve workflow approvals on the local deterministic refund-review project, not live tools."""
import json
import os
import sys

sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import RemoteAgentError, connect


# Step 1: start two parallel reviews in the fixture; no model or money is involved.
def start_review(client):
    run = client.runs.wait({"entry": "refund-review", "input": "Review sample refunds."})
    if run["status"] != "waiting":
        raise RuntimeError("Expected a run waiting for review.")
    return run


# Step 2: list this run's pending interrupts; `pending` is the server-wide count.
def list_waiting(client, run_id):
    listed = client.interrupts.list(status="pending", run_id=run_id)
    return {**listed, "interrupts": sorted(listed["interrupts"], key=lambda item: item["nodeId"])}


# Step 3: valid first item, nonexistent second: neither is decided. Local fixture only.
def show_refusal(client, run_id, valid_id):
    before = list_waiting(client, run_id)
    try:
        client.interrupts.resolve_many([
            {"interruptId": valid_id, "decision": "approve"},
            {"interruptId": "interrupt-does-not-exist", "decision": "approve"},
        ])
    except RemoteAgentError as error:
        if error.code != "invalid_interrupt_batch":
            raise
        after = list_waiting(client, run_id)
        if after["interrupts"] != before["interrupts"]:
            raise RuntimeError("A refused batch changed the waiting list.")
        return {"status": error.status, "code": error.code, "before": before, "after": after}
    raise RuntimeError("Expected the batch to be refused.")


# Step 4: the Python method uses snake_case; each item's wire key remains `interruptId`.
def resolve_reviews(client, approve_id, reject_id):
    return client.interrupts.resolve_many([
        {"interruptId": approve_id, "decision": "approve"},
        {
            "interruptId": reject_id, "decision": "reject",
            "reason": "The second refund needs an order check.",
        },
    ])


# Step 5: one receipt per interrupt, in request order; this response does not contain runs.
def read_receipts(batch):
    return [
        {
            "id": receipt["id"], "interruptId": receipt["interruptId"],
            "decision": receipt["detail"]["decision"], "reason": receipt["detail"]["reason"],
        }
        for receipt in batch["receipts"]
    ]


# Step 6: use the same local deployment, then print exactly one credential-free JSON line.
def main():
    client = connect(os.environ["OMEGA_URL"], token=os.environ["OMEGA_TOKEN"])
    run = start_review(client)
    waiting = list_waiting(client, run["id"])
    items = waiting["interrupts"]
    if (len(items) != 2 or any(item["kind"] != "approval" for item in items)
            or items[0]["checkpointId"] != items[1]["checkpointId"]):
        raise RuntimeError("Expected two approvals at the same waiting checkpoint.")
    refused = show_refusal(client, run["id"], items[0]["id"])
    batch = resolve_reviews(client, items[0]["id"], items[1]["id"])
    result = {
        "runId": run["id"], "waiting": waiting, "refused": refused, "batch": batch,
        "receipts": read_receipts(batch), "remaining": list_waiting(client, run["id"]),
    }
    print(json.dumps(result))
    return result


if __name__ == "__main__":
    main()
