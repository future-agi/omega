"""Thread fork at a checkpoint on the configured Postgres backend: real LangGraph, real Postgres (pgserver).

A fork copies the chosen root checkpoint, its parent_checkpoint_id ancestry and the writes of those checkpoints only, in the
copy's one transaction; the source is untouched and a refused fork leaves nothing for the target. Run:
python test_persistence_backend_fork.py
"""
from __future__ import annotations

import asyncio
import json
import sys
import tempfile
from pathlib import Path

FAILED = []


def check(name, condition):
    print(("PASS " if condition else "FAIL ") + name)
    if not condition:
        FAILED.append(name)


def fetch(uri, deployment, table, thread):
    import psycopg
    from psycopg.rows import dict_row
    from omega_bridge import persistence, saver_scope

    schema = persistence.schema_name(deployment)
    with psycopg.connect(uri, autocommit=True, row_factory=dict_row, options=f"-csearch_path={schema}") as connection:
        return connection.execute(f"SELECT * FROM {table} WHERE thread_id = %s", (saver_scope.scoped_thread_id("agent", thread),)).fetchall()


def snapshot(uri, deployment, thread):
    return {table: sorted(json.dumps({**row, "thread_id": None}, sort_keys=True, default=lambda v: bytes(v).hex())
                          for row in fetch(uri, deployment, table, thread))
            for table in ("checkpoints", "checkpoint_blobs", "checkpoint_writes")}


def referenced(rows, namespace_rows=None):
    """The (checkpoint_ns, channel, version) triples named by the channel_versions of these checkpoint rows."""
    found = set()
    for row in rows:
        checkpoint = row["checkpoint"] if isinstance(row["checkpoint"], dict) else json.loads(row["checkpoint"])
        found.update((row["checkpoint_ns"], channel, str(version)) for channel, version in checkpoint["channel_versions"].items())
    return found


def blob_keys(uri, deployment, thread):
    return {(row["checkpoint_ns"], row["channel"], row["version"]) for row in fetch(uri, deployment, "checkpoint_blobs", thread)}


def saver_values(uri, deployment, thread, checkpoint_id):
    """The channel values the Postgres saver loads for one checkpoint of the entry-scoped thread."""
    import psycopg
    from psycopg.rows import dict_row
    from langgraph.checkpoint.postgres import PostgresSaver
    from omega_bridge import persistence, saver_scope

    schema = persistence.schema_name(deployment)
    with psycopg.connect(uri, autocommit=True, row_factory=dict_row, options=f"-csearch_path={schema}") as connection:
        config = {"configurable": {"thread_id": saver_scope.scoped_thread_id("agent", thread), "checkpoint_ns": "",
                                   "checkpoint_id": checkpoint_id}}
        found = PostgresSaver(connection).get_tuple(config)
        return None if found is None else json.dumps(found.checkpoint["channel_values"], sort_keys=True, default=repr)


def private(root, name):
    path = Path(root) / name
    path.mkdir(mode=0o700)
    return path.resolve()


def attempt(adapter, agent, source_thread, target_thread, source_dir, target_dir, checkpoint_id):
    try:
        adapter.copy_thread(agent, source_thread_id=source_thread, target_thread_id=target_thread, source_data_dir=str(source_dir),
                            target_data_dir=str(target_dir), entry_id="agent", checkpoint_id=checkpoint_id)
        return None
    except Exception as error:  # the refusal type is not part of this contract
        return error


async def main(uri):
    from omega_bridge import persistence
    from omega_bridge.adapters import langgraph as adapter
    from test_persistence_backend_adapter import build_agent, drive, state

    agent = build_agent()
    with tempfile.TemporaryDirectory() as raw:
        root = Path(raw).resolve()
        deployment = str(root / "dep-a")
        persistence.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": uri}, deployment)
        data = private(root, "data")
        await drive(adapter, agent, state(data, "t1", "r1", "one"), "one")
        await drive(adapter, agent, state(data, "t1", "r2", "two"), "two")
        source_rows = fetch(uri, deployment, "checkpoints", "t1")
        ordered = sorted((row for row in source_rows if row["checkpoint_ns"] == ""), key=lambda row: row["checkpoint_id"])
        check("PG-FORK-SOURCE-HAS-HISTORY", len(ordered) >= 4)
        chosen = ordered[len(ordered) // 2]
        by_id = {row["checkpoint_id"]: row for row in ordered}
        ancestry, at = [], chosen["checkpoint_id"]
        while at is not None:
            ancestry.append(at)
            at = by_id[at]["parent_checkpoint_id"]
        before = snapshot(uri, deployment, "t1")

        source_dir, target_dir = private(root, "s1"), private(root, "d1")
        error = attempt(adapter, agent, "t1", "t1-fork", source_dir, target_dir, chosen["checkpoint_id"])
        check("R23F1-PG-FORK-SUCCEEDS", error is None)
        forked = fetch(uri, deployment, "checkpoints", "t1-fork")
        check("R23F1-PG-ANCESTRY", sorted(row["checkpoint_id"] for row in forked) == sorted(ancestry)
              and all(row["checkpoint_ns"] == "" for row in forked))
        written = fetch(uri, deployment, "checkpoint_writes", "t1-fork")
        expected = [row for row in fetch(uri, deployment, "checkpoint_writes", "t1") if row["checkpoint_id"] in ancestry]
        check("R23F1-PG-WRITES-PRUNED", 0 < len(written) < len(fetch(uri, deployment, "checkpoint_writes", "t1"))
              and sorted((row["checkpoint_id"], row["task_id"], row["idx"]) for row in written)
              == sorted((row["checkpoint_id"], row["task_id"], row["idx"]) for row in expected))
        # Channel blobs are keyed by version, not checkpoint: the fork keeps only those a kept checkpoint names.
        kept_refs = referenced(forked)
        dropped_only = referenced(row for row in ordered if row["checkpoint_id"] not in ancestry) - kept_refs
        fork_blobs = blob_keys(uri, deployment, "t1-fork")
        check("R23F1-PG-BLOBS-PRUNED", bool(dropped_only) and not (dropped_only & fork_blobs)
              and len(fork_blobs) < len(blob_keys(uri, deployment, "t1")))
        check("R23F1-PG-BLOBS-COMPLETE", bool(kept_refs)
              and {key for key in kept_refs if key in blob_keys(uri, deployment, "t1")} <= fork_blobs
              and saver_values(uri, deployment, "t1-fork", chosen["checkpoint_id"]) is not None
              and saver_values(uri, deployment, "t1-fork", chosen["checkpoint_id"])
              == saver_values(uri, deployment, "t1", chosen["checkpoint_id"]))
        whole_target = private(root, "d-all")
        error = attempt(adapter, agent, "t1", "t1-all", private(root, "s-all"), whole_target, None)
        check("R23F1-PG-COPY-ALL-BLOBS", error is None and blob_keys(uri, deployment, "t1-all") == blob_keys(uri, deployment, "t1")
              and bool(blob_keys(uri, deployment, "t1")))
        history = await adapter.native_history(agent, state(data, "t1-fork", None, "x"), limit=50)
        check("R23F1-PG-FORK-LATEST-IS-CHOSEN", bool(history) and history[0]["checkpoint_id"] == chosen["checkpoint_id"])
        check("R23F1-PG-SOURCE-UNCHANGED", error is None and snapshot(uri, deployment, "t1") == before)

        # Refusals leave no rows for the target and the source untouched.
        for label, checkpoint in (("UNKNOWN", "no-such-checkpoint"), ("OTHER-THREAD", None)):
            if checkpoint is None:
                await drive(adapter, agent, state(data, "t2", "r3", "one"), "one")
                checkpoint = fetch(uri, deployment, "checkpoints", "t2")[0]["checkpoint_id"]
            target = private(root, "d-" + label)
            error = attempt(adapter, agent, "t1", "t1-" + label, private(root, "s-" + label), target, checkpoint)
            check("R23F1-PG-REFUSED-" + label, isinstance(error, ValueError) and not fetch(uri, deployment, "checkpoints", "t1-" + label)
                  and not fetch(uri, deployment, "checkpoint_writes", "t1-" + label) and tuple(target.iterdir()) == ())
        check("R23F1-PG-SOURCE-UNCHANGED-AFTER-REFUSALS", isinstance(error, ValueError) and snapshot(uri, deployment, "t1") == before)
        await persistence.erase(persistence.resolve_postgres_target({"POSTGRES_URI": uri}), deployment)
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import pgserver
    with tempfile.TemporaryDirectory() as directory:
        server = pgserver.get_server(directory)
        try:
            code = asyncio.run(main(server.get_uri()))
        finally:
            server.cleanup()
    sys.exit(code)
