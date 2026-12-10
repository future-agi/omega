"""CLOUD-ONLY thread fork extension of the pinned-SDK P4b runner (row 23 bridge fork, slice 1: child and transport).

Use --bridge-root/--bootstrap/--out as in test_langgraph.py. All P4b cases run unchanged, followed by the R23F1
cases. A copy that names a root checkpoint of the source thread seeds the new thread with that checkpoint and its
ancestor chain only (by parent links, never by time), so the checkpoint is the new thread's latest; the source is left
byte for byte as it was. A checkpoint that is not the source thread's is refused 409 with nothing about it. Describe
advertises threadFork only where copy and native replay both hold. BASE expects the named RED cases.
No cases execute on import; no raw checkpoints or exception details are logged.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path
from urllib.parse import quote

SPEC = importlib.util.spec_from_file_location(
    "_fork_history", Path(__file__).with_name("test_native_history_transport.py"))
history = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(history)
transport, p4b, check, expect = history.transport, history.p4b, history.check, history.expect
FORK = "idle-root-checkpoint-v1"


def fork(child, checkpoint, source="source", target="target", entry=p4b.ENTRY):
    return transport.request(child, "POST", "threads/" + quote(source, safe="") + "/copy",
                             {"entryId": entry, "targetThreadId": target, "checkpointId": checkpoint})


def file_digests(directory):
    return {path.name: hashlib.sha256(path.read_bytes()).hexdigest() for path in sorted(directory.iterdir())}


def seeded(child, thread="source"):
    """Two turns on the thread; returns its root checkpoints, newest first, as the SDK has them."""
    transport.seed(child, thread=thread)
    status, frames = child.run("fork-second", thread=thread)
    check(status == 200)
    p4b.terminal(frames)
    status, body = history.history(child, thread)
    check(status == 200 and len(body["checkpoints"]) > 4)
    return body["checkpoints"]


def chain(checkpoints, checkpoint_id):
    by_id = {item["checkpoint_id"]: item for item in checkpoints}
    out, at = [], checkpoint_id
    while at is not None:
        out.append(by_id[at])
        at = by_id[at]["parent_checkpoint_id"]
    return out


def case_fork_ancestry(ctx):
    with transport.server(ctx) as child:
        checkpoints = seeded(child)
        middle = checkpoints[2]
        check(middle["next"] and middle["checkpoint_id"] != checkpoints[0]["checkpoint_id"])
        status, body = fork(child, middle["checkpoint_id"])
        expect(status == 200, "thread_fork_route_missing")
        check(body == {"status": "copied", "threadId": "target"})
        status, forked = history.history(child, "target")
        check(status == 200)
        # The new thread is exactly the chosen checkpoint and its ancestors; the chosen one is its latest.
        check(forked["checkpoints"] == chain(checkpoints, middle["checkpoint_id"]))
        check(forked["checkpoints"][0]["checkpoint_id"] == middle["checkpoint_id"])
        status, frames = child.run("after-fork", thread="target")
        check(status == 200)
        p4b.terminal(frames)
        status, continued = history.history(child, "target")
        check(status == 200 and continued["checkpoints"][-len(forked["checkpoints"]):] == forked["checkpoints"])


def case_source_unchanged(ctx):
    with transport.server(ctx) as child:
        checkpoints = seeded(child)
        directory = transport.directory(child, "source")
        rows = transport.native.rows(directory)  # read first: a read-only open can add WAL companions
        files = file_digests(directory)
        status, _ = fork(child, checkpoints[2]["checkpoint_id"])
        expect(status == 200, "thread_fork_route_missing")
        check(file_digests(directory) == files)
        check(transport.native.rows(directory) == rows)
        check(history.history(child, "source") == (200, {"entryId": p4b.ENTRY, "threadId": "source", "checkpoints": checkpoints}))


def case_foreign_checkpoint(ctx):
    with transport.server(ctx) as child:
        seeded(child)
        other = seeded(child, thread="other")
        target = transport.directory(child, "target")
        status, body = fork(child, other[1]["checkpoint_id"])
        expect((status, body) == (409, {"error": "checkpoint_not_found"}), "foreign_checkpoint_not_refused")
        check(not target.exists())
        check(fork(child, "no-such-checkpoint") == (409, {"error": "checkpoint_not_found"}) and not target.exists())


def case_bad_request(ctx):
    with transport.server(ctx) as child:
        seeded(child)
        for bad in ("", 7, None, "x" * 201, "a\nb"):
            check(fork(child, bad) == (400, {"error": "Invalid fork request"}))
        check(not transport.directory(child, "target").exists())
        # A request with an extra key keeps today's copy refusal.
        check(transport.request(child, "POST", "threads/source/copy", {"entryId": p4b.ENTRY, "targetThreadId": "target",
                                                                      "checkpointId": "x", "extra": 1}) == (400, {"error": "Invalid copy request"}))


def case_describe_and_unsupported(ctx):
    with transport.server(ctx) as child:
        status, body = child.get("describe")
        check(status == 200)
        by_id = {entry["id"]: entry for entry in body["entries"]}
        expect(by_id[p4b.ENTRY].get("threadFork") == FORK, "thread_fork_not_advertised")
        check("threadFork" not in by_id["unsupported"])
        seeded(child)
        status, refused = fork(child, "anything", entry="unsupported")
        check(status == 409 and refused["error"] in ("thread_copy_unsupported", "thread_fork_unsupported"))


def case_markers_below_head(ctx):
    with transport.server(ctx) as child:
        checkpoints = seeded(child)
        head, middle = checkpoints[0], checkpoints[2]
        directory = transport.directory(child, "source")
        marker = directory / "replay-interrupt.json"
        descriptor = os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(descriptor, "w") as handle:
            json.dump(["source", middle["checkpoint_id"], head["checkpoint_id"]], handle)
        rows = transport.native.rows(directory)  # read first: a read-only open can add WAL companions
        files = file_digests(directory)
        status, body = fork(child, middle["checkpoint_id"])
        expect((status, body) == (409, {"error": "thread_fork_markers_unsupported"}), "markers_below_head_not_refused")
        check(not transport.directory(child, "target").exists())
        check(file_digests(directory) == files and transport.native.rows(directory) == rows)
        # At the head the markers are carried, rebound to the new thread.
        status, body = fork(child, head["checkpoint_id"], target="at-head")
        check((status, body) == (200, {"status": "copied", "threadId": "at-head"}))
        check(json.loads((transport.directory(child, "at-head") / "replay-interrupt.json").read_text())
              == ["at-head", middle["checkpoint_id"], head["checkpoint_id"]])


def case_subgraph(ctx):
    with transport.server(ctx) as child:
        checkpoints = seeded(child)
        directory = transport.directory(child, "source")
        with closing(sqlite3.connect(directory / "checkpoints.sqlite3")) as db, db:
            db.execute("INSERT INTO checkpoints SELECT thread_id, 'child:1', checkpoint_id, NULL, type, checkpoint, metadata "
                       "FROM checkpoints WHERE checkpoint_ns = '' LIMIT 1")
        rows = transport.native.rows(directory)  # read first: a read-only open can add WAL companions
        files = file_digests(directory)
        status, body = fork(child, checkpoints[2]["checkpoint_id"])
        expect((status, body) == (409, {"error": "thread_fork_subgraph_unsupported"}), "subgraph_not_refused")
        check(not transport.directory(child, "target").exists())
        check(file_digests(directory) == files and transport.native.rows(directory) == rows)


def case_writes_pruned(ctx):
    with transport.server(ctx) as child:
        checkpoints = seeded(child)
        middle = checkpoints[2]
        kept = {item["checkpoint_id"] for item in chain(checkpoints, middle["checkpoint_id"])}
        check(0 < len(kept) < len(checkpoints))
        source = transport.native.rows(transport.directory(child, "source"))
        status, _ = fork(child, middle["checkpoint_id"])
        expect(status == 200, "thread_fork_route_missing")
        target = transport.native.rows(transport.directory(child, "target"))
        expected = [("target", *row[1:]) for row in source["writes"] if row[2] in kept]
        check(len(expected) > 0 and len(expected) < len(source["writes"]))
        check(target["writes"] == expected)
        check({row[2] for row in target["checkpoints"]} == kept)
        check({row[0] for row in target["checkpoints"]} == {"target"})


CASES = (
    ("R23F1-FORK-ANCESTRY", "transport-seam+sdk", case_fork_ancestry),
    ("R23F1-SOURCE-UNCHANGED", "transport-seam+sdk", case_source_unchanged),
    ("R23F1-FOREIGN-CHECKPOINT", "transport-seam+sdk", case_foreign_checkpoint),
    ("R23F1-BAD-REQUEST", "transport-seam", case_bad_request),
    ("R23F1-DESCRIBE-UNSUPPORTED", "transport-seam", case_describe_and_unsupported),
    ("R23F1-MARKERS-BELOW-HEAD", "transport-seam+sdk", case_markers_below_head),
    ("R23F1-SUBGRAPH", "transport-seam+sdk", case_subgraph),
    ("R23F1-WRITES-PRUNED", "transport-seam+sdk", case_writes_pruned),
)


def main():
    p4b.CASES = (*p4b.CASES, *CASES)
    original = p4b.proof_bindings

    def bindings(ctx):
        result = original(ctx)
        for name in ("test_thread_fork_transport.py", "test_native_history_transport.py",
                     "test_thread_copy_transport.py", "test_langgraph.py"):
            result["fixture/tests/" + name] = p4b.digest(Path(__file__).with_name(name))
        return result

    p4b.proof_bindings = bindings
    return p4b.main()


if __name__ == "__main__":
    try:
        exit_code = main()
    except Exception:
        print("! R23F1-FIXTURE-SETUP", flush=True)
        exit_code = 2
    raise SystemExit(exit_code)
