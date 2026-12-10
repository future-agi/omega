"""Read one trace as a tree of runs from Python, against the keyless support-bot deployment."""
import json
import os
import secrets
import sys

# Use the explicitly supplied checkout SDK, even with Python's isolated mode (-I).
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect


# Step 1: send the trace context of your own request with every call, so the runs share its trace id.
def connect_in_trace(url, token, trace_id):
    return connect(url, token, headers={"traceparent": f"00-{trace_id}-00f067aa0ba902b7-01"})


# Step 2: start two runs in the trace, then run the first one again; the repeat is a child of the first run.
def start_runs(client):
    first = client.runs.wait({"entry": "support", "input": "Where is order 42?", "preset": None})
    again = client.runs.rerun(first["id"])
    second = client.runs.wait({"entry": "support", "input": "When does order 43 ship?", "preset": None})
    return {"first": first, "again": again, "second": second}


# Step 3: read the whole trace by its id.
def read_trace(client, trace_id):
    return client.traces.get(trace_id)


# Step 4: print the tree, each run under the run it came from.
def outline(trace):
    depth, lines = {}, []
    for node in trace.walk():
        level = 0 if node.parent_id is None else depth.get(node.parent_id, -1) + 1
        depth[node.run["id"]] = level
        lines.append(f"{'  ' * level}{node.run['id']} {node.run['status']}")
    return lines


# Step 5: run all steps.
def main(url=None, token=None, trace_id=None):
    url = os.environ["OMEGA_URL"] if url is None else url
    token = os.environ["OMEGA_TOKEN"] if token is None else token
    trace_id = secrets.token_hex(16) if trace_id is None else trace_id
    client = connect_in_trace(url, token, trace_id)
    started = start_runs(client)
    trace = read_trace(client, trace_id)
    return {"traceId": trace_id, "started": started, "outline": outline(trace), "runs": len(trace.nodes), "roots": len(trace.roots)}


if __name__ == "__main__":
    result = main()
    # --json prints the whole result as one JSON line, for a test; by default the outline is printed.
    print(json.dumps(result) if "--json" in sys.argv else "\n".join(result["outline"]))
