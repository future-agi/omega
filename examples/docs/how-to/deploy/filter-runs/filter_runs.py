"""Filter the same support-bot deployment's runs from Python, without a model API key."""
import json
import os
import sys
import urllib.request
from datetime import datetime, timezone

# Use the explicitly supplied checkout SDK, even with Python's isolated mode (-I).
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect


# Step 1: two answered runs, and thumbs-down feedback on the second (`omega runs feedback add` writes the same).
def create_runs(client, url, token):
    before = datetime.now(timezone.utc)
    first = client.runs.wait({"entry": "support", "input": "Where is order 42?", "preset": None})
    second = client.runs.wait({"entry": "support", "input": "When does order 43 ship?", "preset": None})
    request = urllib.request.Request(
        f"{url}/studio/v1/runs/{second['id']}/feedback", method="POST",
        data=json.dumps({"key": "thumbs", "value": "down"}).encode(),
        headers={"authorization": f"Bearer {token}", "content-type": "application/json"},
    )
    with urllib.request.urlopen(request) as response:
        assert response.status == 201, f"feedback was not recorded: HTTP {response.status}"
    return before, [first["id"], second["id"]]


# Step 2: runs.list sends status, feedback, project and trace_id; the server filters before it takes the page.
def list_runs(client):
    failed = client.runs.list(error_only=True, limit=20)
    rated = client.runs.list(feedback={"key": "thumbs", "value": "down"})
    return failed, rated


# Step 3: runs.iterate reads page after page, and applies entry_id, since and before to each page.
def iterate_runs(client, since):
    recent = [run["id"] for run in client.runs.iterate(entry_id="supp*", since=since, limit=1)]
    older = [run["id"] for run in client.runs.iterate(before=since)]
    return recent, older


# Step 4: a filter the call cannot apply is refused by name, before any request.
def refused_filter(client):
    try:
        client.runs.list(entry_id="support")
        return "not refused"
    except Exception as error:  # the client's typed error, with the filter's name
        return str(error)


def main():
    url, token = os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"]
    client = connect(url, token=token)
    before, run_ids = create_runs(client, url, token)
    failed, rated = list_runs(client)
    recent, older = iterate_runs(client, before)
    print(json.dumps({
        "runIds": run_ids,
        "failed": {"total": failed["total"], "ids": [run["id"] for run in failed["runs"]]},
        "rated": {"total": rated["total"], "ids": [run["id"] for run in rated["runs"]]},
        "recent": recent,
        "older": older,
        "refusal": refused_filter(client),
    }))


if __name__ == "__main__":
    main()
