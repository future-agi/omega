"""Add many rows to a local dataset from Python and read back a filtered set, without a model API key."""
import json
import os
import sys
from uuid import uuid4

from omega_client import RemoteAgentError, connect


def client_for(url, token):
    return connect(url, token)


# Step 1: add rows in batches. The first rows make the dataset; each batch is added whole or not at all.
def add_rows(client, name, upload_id):
    rows = [
        {"input": {"question": "Where is order 42?", "tier": "gold"}, "output": "In transit", "split": "train"},
        {"input": {"question": "Can I change my address?", "tier": "free"}, "output": "Yes, before it ships", "split": "train"},
        {"input": {"question": "Refund for order 7?", "tier": "gold"}, "output": {"action": "refund"}, "split": "test"},
        {"input": {"question": "Is there a student discount?", "tier": "free"}, "split": "test"},
        {"input": {"question": "How do I reset my password?", "tier": "gold"}, "output": {"action": "reset"}},
    ]
    result = client.datasets.add_rows(name, rows, batch_size=2, idempotency_key=upload_id)
    if not result["complete"]:
        for failed in result["errors"]:
            last = failed["firstRow"] + failed["rowCount"] - 1
            print(f'rows {failed["firstRow"]} to {last}: {failed["error"]}', file=sys.stderr)
    return result  # First upload: added: 5, batches: 3, replayed: 0.


# Step 2: a refused first batch adds nothing and raises, like any other call.
def refused_first_batch(url, name):
    wrong_token = connect(url, uuid4().hex)
    try:
        wrong_token.datasets.add_rows(name, [{"input": "hello"}])
    except RemoteAgentError as error:
        return {"status": error.status, "code": error.code}  # {"status": 401, "code": "invalid_token"}
    return None


# Step 3: read the rows of one split, or the rows whose input or output contains some JSON.
# The client reads the whole dataset, then filters it.
def filter_rows(client, name):
    test = client.datasets.get(name, rows={"split": "test"})
    gold = client.datasets.get(name, rows={"input": {"tier": "gold"}})
    refunds = client.datasets.get(name, rows={"output": {"action": "refund"}})

    def questions(dataset):
        return [row["input"]["question"] for row in dataset["rows"]]
    return {"test": questions(test), "gold": questions(gold), "refunds": questions(refunds)}


# Step 4: run all steps. The dataset stays so you can open it in Studio.
def main(url=None, token=None, name=None, upload_id=None):
    url = url or os.environ["OMEGA_URL"]
    client = client_for(url, token or os.environ["OMEGA_TOKEN"])
    name = name or f"support-questions-py-{uuid4().hex[:8]}"
    upload_id = upload_id or uuid4().hex
    added = add_rows(client, name, upload_id)
    if __name__ == "__main__":
        print(f'Initial call: added={added["added"]}, replayed={added["replayed"]}, complete={added["complete"]}', file=sys.stderr)
    replay = add_rows(client, name, upload_id) if added["complete"] else None
    refused = refused_first_batch(url, name)
    filtered = filter_rows(client, name)
    return {"name": name, "added": added, "replay": replay, "refused": refused, "filtered": filtered}


if __name__ == "__main__":
    name, upload_id = os.getenv("OMEGA_DATASET"), os.getenv("OMEGA_UPLOAD_ID")
    if bool(name) != bool(upload_id):
        sys.exit("Set both OMEGA_DATASET and OMEGA_UPLOAD_ID, or omit both.")
    if not upload_id:
        name, upload_id = f"support-questions-py-{uuid4().hex[:8]}", uuid4().hex
        print(f"Save for replay: OMEGA_DATASET={name} OMEGA_UPLOAD_ID={upload_id}", file=sys.stderr)
    print(json.dumps(main(name=name, upload_id=upload_id), separators=(",", ":")))
