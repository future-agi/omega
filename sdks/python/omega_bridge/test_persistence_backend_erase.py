"""Erase and rollback fencing under Postgres: real Postgres (pgserver), real saver tables, real bridge child.

Run: python test_persistence_backend_erase.py     (fixture-class evidence: local userspace Postgres, no live provider)
Part 1 drives registry.forget_thread / checkpoint_rollback / erase_deployment in-process; part 2 starts bootstrap.py as a
child and checks the reservation fencing over its HTTP surface, on Postgres and on the SQLite fallback.
"""
from __future__ import annotations

import asyncio
import http.client
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
FAILED = []
TABLES = ("checkpoints", "checkpoint_blobs", "checkpoint_writes")


def check(name, condition):
    print(("PASS " if condition else "FAIL ") + name)
    if not condition:
        FAILED.append(name)


def guarded(name):
    """Run one test function; an exception is that test's FAIL line (by name), never a crash of the whole file."""
    def wrap(function):
        async def run(*args):
            try:
                await function(*args)
            except Exception as error:  # noqa: BLE001
                check(name, False)
                print("  " + type(error).__name__ + ": " + str(error)[:160])
        return run
    return wrap


async def count(target, schema, table, thread=None):
    from omega_bridge import persistence as p
    connection = await p._connect(target)
    try:
        cursor = await connection.execute(
            "SELECT count(*) AS n FROM information_schema.tables WHERE table_schema=%s AND table_name=%s", (schema, table))
        if (await cursor.fetchone())["n"] == 0:
            return 0
        from omega_bridge import saver_scope
        # Rows are stored under the entry-scoped id (entry "agent"); `thread` is the original thread id.
        where, params = ("", ()) if thread is None else (" WHERE thread_id=%s", (saver_scope.scoped_thread_id("agent", thread),))
        cursor = await connection.execute(f'SELECT count(*) AS n FROM "{schema}"."{table}"{where}', params)
        return (await cursor.fetchone())["n"]
    finally:
        await connection.close()


def cfg(thread, checkpoint_id=None):
    from omega_bridge import saver_scope
    configurable = {"thread_id": saver_scope.scoped_thread_id("agent", thread), "checkpoint_ns": ""}
    if checkpoint_id:
        configurable["checkpoint_id"] = checkpoint_id
    return {"configurable": configurable}


def checkpoint(identity, value):
    return {"v": 4, "id": identity, "ts": "2024-07-31T20:14:19.804150+00:00", "channel_values": {"k": [value]},
            "channel_versions": {"k": value}, "versions_seen": {}, "updated_channels": None}


C1 = "1ef4f797-8335-6428-8001-8a1503f9b001"
C2 = "1ef4f797-8335-6428-8001-8a1503f9b002"
C3 = "1ef4f797-8335-6428-8001-8a1503f9b003"


async def seed(saver, thread, identity, version, write=None):
    await saver.aput(cfg(thread), checkpoint(identity, version), {"source": "loop", "step": 1}, {"k": version})
    if write:
        await saver.aput_writes(cfg(thread, identity), [("ch", write)], "task-" + write)


async def rows_of(target, schema, thread):
    return {table: await count(target, schema, table, thread) for table in TABLES}


def leaf(root, entry, thread):
    from omega_bridge.registry import state_parts
    return root.joinpath(*state_parts({"entryId": entry, "threadId": thread}))


@guarded("PG-FORGET-THREAD-ROWS")
async def test_forget(registry, p, target, root, uri):
    schema = p.schema_name(str(root))
    async with p.open_saver(target, str(root)) as saver:
        await seed(saver, "t1", C1, "1", "a")
        await seed(saver, "t2", C1, "1", "b")
    for thread in ("t1", "t2"):
        directory = leaf(root, "agent", thread)
        directory.mkdir(parents=True)
        (directory / "static-interrupt.json").write_text("[]")
        (directory / "state-edit.json").write_text("[]")
    before = await rows_of(target, schema, "t1")
    check("PG-FORGET-SEEDED", all(before[t] > 0 for t in TABLES))
    await registry.forget_thread({"id": "agent"}, None, None, "t1", root)
    after, other = await rows_of(target, schema, "t1"), await rows_of(target, schema, "t2")
    check("PG-FORGET-THREAD-ROWS", all(after[t] == 0 for t in TABLES))
    check("PG-FORGET-KEEPS-OTHER-THREAD", all(other[t] > 0 for t in TABLES))
    check("PG-FORGET-REMOVES-LEAF", not leaf(root, "agent", "t1").exists())
    check("PG-FORGET-KEEPS-OTHER-LEAF", (leaf(root, "agent", "t2") / "static-interrupt.json").exists())
    await registry.forget_thread({"id": "agent"}, None, None, "t1", root)
    check("PG-FORGET-REPEAT-IS-NOOP", True)


@guarded("PG-FORGET-ROW-FAILURE-KEEPS-DIRECTORY")
async def test_forget_row_failure(registry, p, target, root):
    schema = p.schema_name(str(root))
    async with p.open_saver(target, str(root)) as saver:
        await seed(saver, "f1", C1, "1", "a")
    directory = leaf(root, "agent", "f1")
    directory.mkdir(parents=True)
    for name in ("static-interrupt.json", "state-edit.json"):
        (directory / name).write_text("[]")
    real = p.forget_thread_rows
    calls = []

    async def fail_once(*args, **kwargs):
        calls.append(args)
        if len(calls) == 1:
            raise p.PersistenceConfigError("simulated delete failure")
        return await real(*args, **kwargs)

    p.forget_thread_rows = fail_once
    try:
        try:
            await registry.forget_thread({"id": "agent"}, None, None, "f1", root)
            typed = False
        except p.PersistenceConfigError:
            typed = True
        check("PG-FORGET-ROW-FAILURE-IS-TYPED", typed)
        check("PG-FORGET-ROW-FAILURE-KEEPS-DIRECTORY", directory.is_dir()
              and (directory / "static-interrupt.json").exists() and (directory / "state-edit.json").exists())
        check("PG-FORGET-ROW-FAILURE-KEEPS-ROWS", (await rows_of(target, schema, "f1"))["checkpoints"] > 0)
        await registry.forget_thread({"id": "agent"}, None, None, "f1", root)
        after = await rows_of(target, schema, "f1")
        check("PG-FORGET-RETRY-COMPLETES", all(after[t] == 0 for t in TABLES) and not directory.exists())
    finally:
        p.forget_thread_rows = real


@guarded("PG-ROLLBACK-RESTORES-ROWS")
async def test_rollback(registry, p, target, root):
    schema = p.schema_name(str(root))
    body = {"entryId": "agent", "threadId": "r1"}
    async with p.open_saver(target, str(root)) as saver:
        await seed(saver, "r1", C1, "1", "a")
        await seed(saver, "r2", C3, "9", "z")  # another thread with a NEWER id must survive any trim
    directory = leaf(root, "agent", "r1")
    directory.mkdir(parents=True)
    marker = directory / "static-interrupt.json"
    marker.write_text('["before"]')
    original = await rows_of(target, schema, "r1")
    other = await rows_of(target, schema, "r2")
    with registry.checkpoint_rollback(body, root) as restore:
        async with p.open_saver(target, str(root)) as saver:
            await seed(saver, "r1", C2, "2", "c")  # a new checkpoint, its write and its blob
            await saver.aput_writes(cfg("r1", C1), [("ch", "late")], "task-late")  # a write onto the old head
        marker.write_text('["after"]')
        check("PG-ROLLBACK-RUN-ADDED-ROWS", (await rows_of(target, schema, "r1"))["checkpoints"] == 2)
        restore()
    now = await rows_of(target, schema, "r1")
    check("PG-ROLLBACK-RESTORES-ROWS", now == original)
    async with p.open_saver(target, str(root)) as saver:
        head = await saver.aget_tuple(cfg("r1"))
        names = sorted(w[1] for w in head.pending_writes)
    check("PG-ROLLBACK-HEAD-IS-OLD-CHECKPOINT", head.config["configurable"]["checkpoint_id"] == C1)
    check("PG-ROLLBACK-RESTORES-HEAD-WRITES", names == ["ch"] and len(head.pending_writes) == 1)
    check("PG-ROLLBACK-RESTORES-MARKERS", marker.read_text() == '["before"]')
    check("PG-ROLLBACK-KEEPS-OTHER-THREAD", await rows_of(target, schema, "r2") == other)
    check("PG-ROLLBACK-NO-JOURNAL-LEFT", not list(root.glob(".rollback-*")))


@guarded("PG-ROLLBACK-JOURNAL-RECOVERY")
async def test_rollback_recovery(registry, p, target, root):
    schema = p.schema_name(str(root))
    body = {"entryId": "agent", "threadId": "j1"}
    async with p.open_saver(target, str(root)) as saver:
        await seed(saver, "j1", C1, "1", "a")
    directory = leaf(root, "agent", "j1")
    directory.mkdir(parents=True)
    marker = directory / "state-edit.json"
    marker.write_text('["before"]')
    original = await rows_of(target, schema, "j1")
    real = registry._complete_checkpoint_restore

    def crash(*args, **kwargs):
        raise RuntimeError("simulated death before settlement")

    try:
        with registry.checkpoint_rollback(body, root) as restore:
            async with p.open_saver(target, str(root)) as saver:
                await seed(saver, "j1", C2, "2", "c")
            marker.write_text('["after"]')
            registry._complete_checkpoint_restore = crash
            try:
                restore()
            except RuntimeError:
                pass
            finally:
                registry._complete_checkpoint_restore = real
    finally:
        registry._complete_checkpoint_restore = real
    check("PG-ROLLBACK-JOURNAL-KEPT-AFTER-FAILURE", len(list(root.glob(".rollback-*"))) == 1)
    registry.recover_checkpoint_rollbacks(root)  # what bootstrap does before serving
    check("PG-ROLLBACK-JOURNAL-RECOVERY", await rows_of(target, schema, "j1") == original
          and marker.read_text() == '["before"]' and not list(root.glob(".rollback-*")))


@guarded("PG-ROLLBACK-ERROR-REDACTED")
async def test_rollback_redaction(registry, p, root):
    p.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": "postgresql://leaky:hunter2pw@127.0.0.1:1/none"}, str(root))
    try:
        with registry.checkpoint_rollback({"entryId": "agent", "threadId": "x"}, root):
            pass
        check("PG-ROLLBACK-ERROR-REDACTED", False)
    except Exception as error:  # noqa: BLE001
        text = str(error) + repr(error) + repr(error.args) + repr(error.__cause__)
        check("PG-ROLLBACK-ERROR-REDACTED", "hunter2pw" not in text and "leaky" not in text and "127.0.0.1" in text)


@guarded("PG-ERASE-DEPLOYMENT-ENTRY-POINT")
async def test_erase(registry, p, target, root, uri):
    other_root = root / "other-deployment"
    schema, other_schema = p.schema_name(str(root)), p.schema_name(str(other_root))
    async with p.open_saver(target, str(root)) as a, p.open_saver(target, str(other_root)) as b:
        await seed(a, "e1", C1, "1", "a")
        await seed(b, "e1", C1, "1", "a")
    async with p.open_store(target, str(root)) as store, p.open_store(target, str(other_root)) as other_store:
        await store.aput(("n",), "k", {"v": 1})
        await other_store.aput(("n",), "k", {"v": 1})
    directory = leaf(root, "agent", "e1")
    directory.mkdir(parents=True)
    (directory / "static-interrupt.json").write_text("[]")
    await registry.erase_deployment(root)
    gone = [await count(target, schema, table) for table in (*TABLES, "store")]
    check("PG-ERASE-DEPLOYMENT-ENTRY-POINT", gone == [0, 0, 0, 0])
    check("PG-ERASE-KEEPS-OTHER-DEPLOYMENT", await count(target, other_schema, "checkpoints") == 1
          and await count(target, other_schema, "store") == 1)
    check("PG-ERASE-REMOVES-LEAF-MARKERS", not directory.exists())
    check("PG-ERASE-KEEPS-DATA-ROOT", root.is_dir())
    await p.erase(target, str(other_root))


async def store_prefixes(target, schema):
    from omega_bridge import persistence as p
    connection = await p._connect(target)
    try:
        cursor = await connection.execute(f'SELECT prefix FROM "{schema}"."store" ORDER BY prefix')
        return [row["prefix"] for row in await cursor.fetchall()]
    finally:
        await connection.close()


@guarded("PG-FORGET-STORE-WILDCARD-PERCENT")
async def test_forget_store_wildcards(registry, p, target, root):
    from omega_bridge.store_scope import entry_label

    schema = p.schema_name(str(root))
    label = entry_label("project")
    names = ("a%b", "a_b", "aXb", "a_bc", "a%bc", "aZb")

    async def seed_store():
        async with p.open_store(target, str(root)) as store:
            for name in names:
                await store.aput((label, name, "mem"), "k", {"v": name})
                await store.aput((label, name), "top", {"v": name})

    await seed_store()
    own = lambda name: [label + "." + name, label + "." + name + ".mem"]
    everything = sorted(prefix for name in names for prefix in own(name))
    check("PG-FORGET-STORE-SEEDED", await store_prefixes(target, schema) == everything)
    await p.forget_store_namespaces(target, str(root), label, "a%b")
    left = await store_prefixes(target, schema)
    check("PG-FORGET-STORE-WILDCARD-PERCENT",
          left == sorted(prefix for name in names if name != "a%b" for prefix in own(name)))
    await p.forget_store_namespaces(target, str(root), label, "a_b")
    left = await store_prefixes(target, schema)
    check("PG-FORGET-STORE-WILDCARD-UNDERSCORE",
          left == sorted(prefix for name in names if name not in ("a%b", "a_b") for prefix in own(name)))


# ---- part 2: the bridge child --------------------------------------------------------------------------------------

SOURCE = '''import asyncio
from pathlib import Path
from typing import TypedDict
from langgraph.graph import StateGraph, START, END
class State(TypedDict):
    key: str
    gate: str
async def step(state):
    if state["gate"]:
        gate = Path(state["gate"])
        gate.with_suffix(".entered").touch()
        while not gate.exists():
            await asyncio.sleep(0.01)
    return state
builder = StateGraph(State)
builder.add_node("step", step)
builder.add_edge(START, "step")
builder.add_edge("step", END)
agent = builder.compile()
'''


class Child:
    def __init__(self, project, data, uri):
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        self.port = sock.getsockname()[1]
        sock.close()
        self.token = "t" * 32
        env = {key: value for key, value in os.environ.items() if not key.startswith(("POSTGRES", "DATABASE"))}
        env.update({"OMEGA_BRIDGE_PORT": str(self.port), "OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "OMEGA_BRIDGE_TOKEN": self.token,
                    "OMEGA_BRIDGE_PROTOCOL": "omega-bridge/1", "OMEGA_BRIDGE_DATA": str(data)})
        if uri:
            env["POSTGRES_URI"] = uri
        self.process = subprocess.Popen([sys.executable, str(HERE / "bootstrap.py")], cwd=project, env=env,
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(200):
            try:
                if self.request("GET", "describe")[0] == 200:
                    return
            except OSError:
                pass
            time.sleep(0.1)
        raise RuntimeError("bridge child did not start")

    def request(self, method, path, body=None, timeout=60):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        headers = {"Authorization": "Bearer " + self.token}
        data = None if body is None else json.dumps(body)
        if data is not None:
            headers["Content-Type"] = "application/json"
        connection.request(method, "/omega-bridge/v1/" + path, body=data, headers=headers)
        response = connection.getresponse()
        raw = response.read().decode()
        connection.close()
        try:
            return response.status, json.loads(raw)
        except ValueError:
            return response.status, raw

    def run(self, thread, gate=""):
        return self.request("POST", "runs", {
            "runId": "run-" + str(time.time_ns()), "entryId": "chosen", "threadId": thread,
            "input": {"key": thread, "gate": gate}, "previous": None, "history": [], "resume": None,
            "traceparent": "", "contentLane": True}, timeout=120)

    def stop(self):
        self.process.terminate()
        try:
            self.process.wait(10)
        except subprocess.TimeoutExpired:
            self.process.kill()


def fence_scenario(label, uri, workdir):
    """A gated run holds its reservation; forget and deployment erase meet it. Returns the observed responses."""
    project = Path(workdir) / (label + "-project")
    project.mkdir()
    (project / "selected.py").write_text(SOURCE)
    (project / "langgraph.json").write_text(json.dumps({"graphs": {"chosen": "./selected.py:agent"}}))
    data = project / ".data"
    child = Child(project, data, uri)
    seen = {}
    try:
        gate = Path(workdir) / (label + "-gate")
        outcome = {}
        worker = threading.Thread(target=lambda: outcome.update(run=child.run("busy", str(gate))))
        worker.start()
        for _ in range(300):
            if gate.with_suffix(".entered").exists():
                break
            time.sleep(0.1)
        seen["entered"] = gate.with_suffix(".entered").exists()
        seen["forget_busy"] = child.request("DELETE", "threads/busy", {"entryId": "chosen"})
        seen["erase_busy"] = child.request("DELETE", "deployment")
        gate.touch()
        worker.join(60)
        seen["run_status"] = outcome.get("run", (None,))[0]
        status, _ = child.run("idle")
        seen["idle_run"] = status
        seen["forget_idle"] = child.request("DELETE", "threads/idle", {"entryId": "chosen"})
        seen["erase_idle"] = child.request("DELETE", "deployment")
        seen["data"] = str(data.resolve())
    finally:
        child.stop()
    return seen


async def part2(p, target, uri, workdir):
    try:
        sqlite = fence_scenario("sqlite", None, workdir)
        postgres = fence_scenario("pg", uri, workdir)
    except Exception as error:  # noqa: BLE001
        for name in ("PG-FORGET-RACING-RUN-REFUSED-LIKE-SQLITE", "PG-ERASE-RACING-RUN-REFUSED",
                     "PG-ERASE-CHILD-ENDPOINT-ZERO-ROWS", "SQLITE-ERASE-ENDPOINT-ABSENT", "PG-ERASE-CHILD-KEEPS-OTHER-DEPLOYMENT"):
            check(name, False)
        print("  " + type(error).__name__ + ": " + str(error)[:160])
        return
    check("CHILD-RUNS-WERE-GATED", sqlite["entered"] and postgres["entered"] and sqlite["run_status"] == 200
          and postgres["run_status"] == 200)
    check("PG-FORGET-RACING-RUN-REFUSED-LIKE-SQLITE",
          sqlite["forget_busy"] == (409, {"error": "thread_busy"}) and postgres["forget_busy"] == sqlite["forget_busy"])
    check("PG-ERASE-RACING-RUN-REFUSED", postgres["erase_busy"] == (409, {"error": "thread_busy"}))
    check("SQLITE-ERASE-ENDPOINT-ABSENT", sqlite["erase_idle"][0] == 404 and sqlite["erase_busy"][0] == 404)
    check("PG-CHILD-FORGET-IDLE-OK", postgres["forget_idle"] == (200, {"status": "forgotten"}))
    check("PG-ERASE-CHILD-ENDPOINT-OK", postgres["erase_idle"] == (200, {"status": "erased"}))
    schema = p.schema_name(postgres["data"])
    check("PG-ERASE-CHILD-ENDPOINT-ZERO-ROWS", all([await count(target, schema, table) == 0 for table in TABLES]))
    other = p.schema_name(postgres["data"] + "-other")
    check("PG-ERASE-CHILD-KEEPS-OTHER-DEPLOYMENT", await count(target, other, "checkpoints") == 1)


async def main(uri):
    from omega_bridge import persistence as p, registry

    target = p.resolve_postgres_target({"POSTGRES_URI": uri})
    with tempfile.TemporaryDirectory() as directory:
        base = Path(directory).resolve()
        for name, test in (("forget", test_forget), ("erase", test_erase)):
            root = base / name
            root.mkdir()
            p.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": uri}, str(root))
            await test(registry, p, target, root, uri)
        for name, test in (("rollback", test_rollback), ("recovery", test_rollback_recovery)):
            root = base / name
            root.mkdir()
            p.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": uri}, str(root))
            await test(registry, p, target, root)
        root = base / "forget-failure"
        root.mkdir()
        p.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": uri}, str(root))
        await test_forget_row_failure(registry, p, target, root)
        root = base / "wildcards"
        root.mkdir()
        p.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": uri}, str(root))
        await test_forget_store_wildcards(registry, p, target, root)
        root = base / "redact"
        root.mkdir()
        await test_rollback_redaction(registry, p, root)
        p.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0"}, str(base))  # back to SQLite for the rest of this process
        # Another deployment sharing the database, seeded before the child erases its own.
        (base / "work").mkdir()
        sentinel = str((base / "work" / "pg-project" / ".data").resolve()) + "-other"
        async with p.open_saver(target, sentinel) as saver:
            await seed(saver, "x", C1, "1", "a")
        await part2(p, target, uri, base / "work")
        await p.erase(target, sentinel)
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.path.insert(0, str(HERE.parent))
    import pgserver
    with tempfile.TemporaryDirectory() as directory:
        server = pgserver.get_server(directory)
        try:
            code = asyncio.run(main(server.get_uri()))
        finally:
            server.cleanup()
    print("FAILED: " + ", ".join(FAILED) if FAILED else "ALL PASS")
    sys.exit(code)
