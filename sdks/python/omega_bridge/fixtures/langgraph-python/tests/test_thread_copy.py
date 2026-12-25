"""CLOUD-ONLY native-copy extension of the existing real-SDK P4b fixture.

Run this file with the same --bridge-root/--bootstrap/--out arguments as
 test_langgraph.py. It reuses that runner, classifier, model-only seam and child;
all twelve original cases run unchanged before the new named cases. On BASE,
each new case stops at the callable-hook assertion: that is missing-primitive
RED, not independent evidence about later assertions. No cases run on import.
Source-root qualification is not installed-package or Studio acceptance.
"""
from __future__ import annotations

import asyncio
from contextlib import closing
import importlib.metadata
import importlib.util
import inspect
import os
from pathlib import Path
import secrets
import shutil
import sqlite3
import sys
import tempfile
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "_native_copy_p4b", Path(__file__).with_name("test_langgraph.py"))
p4b = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(p4b)
check = p4b.check
DB = "checkpoints.sqlite3"


def hooks(ctx):
    adapter = ctx.adapter()
    copy = getattr(adapter, "copy_thread", None)
    supports = getattr(adapter, "supports_thread_copy", None)
    if not callable(copy) or not callable(supports):
        raise p4b.ProductFailure("native_copy_primitive_missing")
    check(not inspect.iscoroutinefunction(copy) and not inspect.isasyncgenfunction(copy))
    graph = ctx.load_project().agent
    check(supports(graph) is True)
    return adapter, graph, copy, supports


def directories(root):
    source, target = Path(root) / "source", Path(root) / "target"
    source.mkdir(mode=0o700)
    target.mkdir(mode=0o700)
    return source, target


def clone(copy, graph, source, target, source_id="source", target_id="target"):
    return copy(graph, source_thread_id=source_id, target_thread_id=target_id,
                source_data_dir=str(source), target_data_dir=str(target))


def copied(copy, graph, source, target, source_id="source", target_id="target"):
    try:
        result = clone(copy, graph, source, target, source_id, target_id)
    except Exception:
        raise p4b.ProductFailure("native_copy_operation_failed") from None
    check(result is None)


def files(directory):
    return {path.name: (p4b.digest(path), path.stat().st_mode & 0o777)
            for path in directory.iterdir() if path.is_file()}


def rows(directory):
    with closing(sqlite3.connect((directory / DB).as_uri() + "?mode=ro", uri=True)) as db:
        return {table: db.execute(f"SELECT * FROM {table} ORDER BY {order}").fetchall()
                for table, order in (("checkpoints", "checkpoint_ns, checkpoint_id"),
                                     ("writes", "checkpoint_ns, checkpoint_id, task_id, idx"))}


def row_hash(directory):
    # Hash every scalar/blob without printing checkpoint content on assertion failure.
    import hashlib
    return hashlib.sha256(repr(rows(directory)).encode()).hexdigest()


def check_remapped(before, after, source_id="source", target_id="target"):
    check(len(before["checkpoints"]) > 2 and bool(before["writes"]))
    for table in ("checkpoints", "writes"):
        check(all(row[0] == source_id for row in before[table]))
        check(after[table] == [(target_id, *row[1:]) for row in before[table]])


async def seed(ctx, adapter, graph, directory):
    first = "copy-source-" + secrets.token_hex(24)
    state = {**p4b.thread_state(directory), "threadId": "source"}
    for prompt, count in ((first, 1), ("source-second", 2)):
        # Each turn is a new run, as on the platform: a repeated run_id makes LangGraph resume the finished run.
        state = {**state, "runId": "copy-run-" + str(count)}
        frames = await p4b.collect(adapter, graph, p4b.native_input(prompt), state)
        p4b.assert_output(p4b.terminal(frames)["output"], first, count, ctx.seam)
    # The existing SDK's regular 0644 DB inside a private directory is supported.
    (directory / DB).chmod(0o644)
    return first


async def augment(saver, source_id="source"):
    from langgraph.checkpoint.base import empty_checkpoint
    for namespace in ("branch:a", "branch:b"):
        config = {"configurable": {"thread_id": source_id, "checkpoint_ns": namespace}}
        for step in range(3):
            checkpoint = empty_checkpoint()
            checkpoint["channel_values"] = {"native-fixture": {"step": step}}
            config = await saver.aput(config, checkpoint, {"source": "update", "step": step}, {})
            await saver.aput_writes(config, [("native-fixture", {"step": step}),
                                            ("__error__", "pending-fixture")],
                                    task_id="task-" + str(step), task_path=f"path/{namespace}/{step}")


async def history(directory, thread_id):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    async with AsyncSqliteSaver.from_conn_string(str(directory / DB)) as saver:
        items = [item async for item in saver.alist({"configurable": {"thread_id": thread_id}})]
    # Native deserialization, parent configs and pending writes must all survive.
    return [(item.config["configurable"]["checkpoint_ns"],
             item.config["configurable"]["checkpoint_id"], item.checkpoint,
             item.metadata,
             None if item.parent_config is None else {
                 **item.parent_config["configurable"], "thread_id": "normalized"},
             item.pending_writes) for item in items]


def refused(copy, graph, source, target, source_id="source", target_id="target"):
    before_source, before_target = files(source), files(target)
    source_names, target_names = set(source.iterdir()), set(target.iterdir())
    try:
        clone(copy, graph, source, target, source_id, target_id)
    except (ValueError, OSError, sqlite3.Error):
        pass
    else:
        raise p4b.ProductFailure("native_copy_refusal_required")
    check(files(source) == before_source and files(target) == before_target)
    check(set(source.iterdir()) == source_names and set(target.iterdir()) == target_names)


def case_capability(ctx):
    adapter, graph, copy, supports = hooks(ctx)
    check(supports(object()) is False)
    original, channels, objects = dict(graph.__dict__), graph.channels, dict(graph.channels)
    check(supports(graph) is True and graph.__dict__ == original)
    check(graph.channels is channels and all(graph.channels[k] is v for k, v in objects.items()))
    module = p4b.ModuleType("copy_catalog")
    module.agent = graph
    entries = adapter.find(module)
    check(len(entries) == 1 and entries[0].agent is graph)
    check("threadCopy" not in entries[0].entry and "supports_thread_copy" not in entries[0].entry)


def case_full_history(ctx):
    adapter, graph, copy, _ = hooks(ctx)
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.pregel import Pregel
    with tempfile.TemporaryDirectory(prefix="native-copy-history-") as directory:
        source, target = directories(directory)
        asyncio.run(seed(ctx, adapter, graph, source))
        async def populate():
            async with AsyncSqliteSaver.from_conn_string(str(source / DB)) as saver:
                await augment(saver)
        asyncio.run(populate())
        native_before = asyncio.run(history(source, "source"))
        before_rows, before_files, before_hash = rows(source), files(source), row_hash(source)
        check({row[1] for row in before_rows["checkpoints"]} == {"", "branch:a", "branch:b"})
        check(any(row[4] == "path/branch:a/0" for row in before_rows["writes"]))
        for namespace in ("branch:a", "branch:b"):
            checkpoints = [row for row in before_rows["checkpoints"] if row[1] == namespace]
            writes = [row for row in before_rows["writes"] if row[1] == namespace]
            check(len(checkpoints) == 3 and len(writes) == 6)
            check(sum(row[3] is not None for row in checkpoints) == 2)
            check({row[2] for row in writes} == {row[2] for row in checkpoints})
            check(any(row[5] < 0 for row in writes))
        original, channels, objects = dict(graph.__dict__), graph.channels, dict(graph.channels)
        forbidden = {inspect.unwrap(method).__code__ for method in (
            Pregel.invoke, Pregel.ainvoke, Pregel.stream, Pregel.astream,
            ctx.model_type._generate, ctx.model_type._stream,
            AsyncSqliteSaver.copy_thread, AsyncSqliteSaver.acopy_thread,
        )}
        calls = []
        def profile(frame, event, arg):
            if event == "call" and frame.f_code in forbidden:
                calls.append(True)
        previous = sys.getprofile()
        try:
            sys.setprofile(profile)
            copied(copy, graph, source, target)
        finally:
            sys.setprofile(previous)
        check(not calls and files(source) == before_files and row_hash(source) == before_hash)
        check_remapped(before_rows, rows(target))
        check((target / DB).stat().st_mode & 0o777 == 0o600)
        check({p.name for p in target.iterdir()} == {DB})
        check(asyncio.run(history(target, "target")) == native_before)
        check(graph.__dict__ == original and graph.channels is channels)
        check(all(graph.channels[k] is v for k, v in objects.items()))


def case_child_continuation(ctx):
    _, graph, copy, _ = hooks(ctx)
    from omega_bridge.registry import state_parts
    first = "child-copy-" + secrets.token_hex(24)
    with tempfile.TemporaryDirectory(prefix="native-copy-child-") as directory:
        data = Path(directory) / "data"
        with p4b.RuntimeChild(ctx, data) as child:
            entry = p4b.catalog(child)
            check(entry.get("threadCopy") == "idle-full-history-v1")
            for prompt, count in ((first, 1), ("source-second", 2)):
                status, frames = child.run(prompt, thread="source")
                check(status == 200)
                p4b.assert_output(p4b.terminal(frames)["output"], first, count, ctx.seam)
            old_process = child.process
        check(old_process.poll() is not None)
        source = data.joinpath(*state_parts({"entryId": p4b.ENTRY, "threadId": "source"}))
        target = data.joinpath(*state_parts({"entryId": p4b.ENTRY, "threadId": "target"}))
        target.mkdir(mode=0o700)
        before_rows, before_hash = rows(source), row_hash(source)
        before_files = files(source)
        copied(copy, graph, source, target)
        check(files(source) == before_files and row_hash(source) == before_hash)
        check_remapped(before_rows, rows(target))
        with p4b.RuntimeChild(ctx, data) as fresh:
            p4b.catalog(fresh)
            check(fresh.process is not old_process)
            # RuntimeChild.run always supplies previous=None and history=[].
            status, frames = fresh.run("target-branch-third", thread="target")
            check(status == 200)
            output = p4b.terminal(frames)["output"]
            p4b.assert_output(output, first, 3, ctx.seam)
            check(files(source) == before_files and row_hash(source) == before_hash)
            target_before = files(target)
            status, frames = fresh.run("source-branch-third", thread="source")
            check(status == 200)
            output = p4b.terminal(frames)["output"]
            p4b.assert_output(output, first, 3, ctx.seam)
            contents = [p4b.text_content(m["content"]) for m in output["messages"]]
            check("target-branch-third" not in contents and "source-branch-third" in contents)
            check(files(target) == target_before)
            status, frames = fresh.run("target-branch-fourth", thread="target")
            check(status == 200)
            output = p4b.terminal(frames)["output"]
            p4b.assert_output(output, first, 4, ctx.seam)
            contents = [p4b.text_content(m["content"]) for m in output["messages"]]
            check("source-branch-third" not in contents and "target-branch-third" in contents)


def case_wal(ctx):
    adapter, graph, copy, _ = hooks(ctx)
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    with tempfile.TemporaryDirectory(prefix="native-copy-wal-") as directory:
        source, target = directories(directory)
        asyncio.run(seed(ctx, adapter, graph, source))
        async def exercise():
            async with AsyncSqliteSaver.from_conn_string(str(source / DB)) as saver:
                await augment(saver)
                # No active SDK operation: the caller reserves both idle stores.
                # Keep the connection open so committed WAL pages really exist.
                check((source / (DB + "-wal")).stat().st_size > 0)
                before_rows = rows(source)
                before_files = files(source)
                copied(copy, graph, source, target)
                check(files(source) == before_files)
                check_remapped(before_rows, rows(target))
                check({p.name for p in target.iterdir()} == {DB})
        asyncio.run(exercise())


def case_collision_ids(ctx):
    adapter, graph, copy, _ = hooks(ctx)
    with tempfile.TemporaryDirectory(prefix="native-copy-collision-") as directory:
        source, target = directories(directory)
        asyncio.run(seed(ctx, adapter, graph, source))
        refused(copy, graph, source, source)
        for source_id, target_id in (("source", "source"), ("", "target"),
                                     ("source", ""), ("source", "bad\nthread"),
                                     (None, "target"), ("source", "\ud800")):
            refused(copy, graph, source, target, source_id, target_id)
        for name in (DB, "unrelated.txt", DB + "-wal"):
            path = target / name
            path.write_bytes(b"existing-target-must-survive")
            refused(copy, graph, source, target)
            path.unlink()
        # IDs are bound parameters, not interpolated SQL or filesystem names.
        quoted = "target' ; -- / quoted"
        copied(copy, graph, source, target, target_id=quoted)
        check_remapped(rows(source), rows(target), target_id=quoted)


def case_paths(ctx):
    adapter, graph, copy, _ = hooks(ctx)
    with tempfile.TemporaryDirectory(prefix="native-copy-paths-") as directory:
        source, target = directories(directory)
        asyncio.run(seed(ctx, adapter, graph, source))
        for path in (source, target):
            path.chmod(0o755)
            try:
                refused(copy, graph, source, target)
            finally:
                path.chmod(0o700)
        link = Path(directory) / "alias"
        for path in (source, target):
            link.symlink_to(path, target_is_directory=True)
            try:
                refused(copy, graph, link if path == source else source,
                        link if path == target else target)
            finally:
                link.unlink()
        link.symlink_to(Path(directory), target_is_directory=True)
        try:
            refused(copy, graph, link / "source", target)
        finally:
            link.unlink()
        database, saved = source / DB, Path(directory) / "saved"
        database.rename(saved)
        for kind in ("symlink", "fifo", "hardlink"):
            if kind == "symlink":
                database.symlink_to(saved)
            elif kind == "fifo":
                os.mkfifo(database)
            else:
                os.link(saved, database)
            try:
                refused(copy, graph, source, target)
            finally:
                database.unlink()
        saved.rename(database)
        link = source / (DB + "-wal")
        link.symlink_to(database)
        try:
            refused(copy, graph, source, target)
        finally:
            link.unlink()
        with patch("os.getuid", return_value=os.getuid() + 1):
            refused(copy, graph, source, target)
        # Relative spelling is rejected, even when it resolves to a valid store.
        relative = Path(os.path.relpath(source, Path.cwd()))
        refused(copy, graph, relative, target)


def case_schema(ctx):
    adapter, graph, copy, _ = hooks(ctx)
    with tempfile.TemporaryDirectory(prefix="native-copy-schema-") as directory:
        root = Path(directory)
        source, target = directories(root)
        asyncio.run(seed(ctx, adapter, graph, source))
        changes = (
            "ALTER TABLE writes DROP COLUMN task_path",
            "ALTER TABLE checkpoints ADD COLUMN unexpected TEXT",
            "CREATE TABLE unexpected (value BLOB)",
            "CREATE TRIGGER unexpected AFTER UPDATE ON checkpoints BEGIN DELETE FROM writes; END",
        )
        for index, statement in enumerate(changes):
            altered = root / ("altered-" + str(index))
            shutil.copytree(source, altered)
            with closing(sqlite3.connect(altered / DB)) as db:
                db.execute(statement)
                db.commit()
            refused(copy, graph, altered, target)


def case_scope(ctx):
    adapter, graph, copy, _ = hooks(ctx)
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.checkpoint.base import empty_checkpoint
    with tempfile.TemporaryDirectory(prefix="native-copy-scope-") as directory:
        source, target = directories(directory)
        refused(copy, graph, source, target)
        async def empty():
            async with AsyncSqliteSaver.from_conn_string(str(source / DB)) as saver:
                await saver.setup()
        asyncio.run(empty())
        refused(copy, graph, source, target)
        asyncio.run(seed(ctx, adapter, graph, source))
        refused(copy, graph, source, target, source_id="not-the-source")
        async def mixed(table):
            async with AsyncSqliteSaver.from_conn_string(str(source / DB)) as saver:
                config = {"configurable": {"thread_id": "foreign", "checkpoint_ns": ""}}
                if table == "checkpoints":
                    await saver.aput(config, empty_checkpoint(), {}, {})
                else:
                    config["configurable"]["checkpoint_id"] = "foreign-checkpoint"
                    await saver.aput_writes(config, [("foreign", "native-value")], "foreign-task")
        original = (source / DB).read_bytes()
        for table in ("checkpoints", "writes"):
            asyncio.run(mixed(table))
            refused(copy, graph, source, target)
            (source / DB).write_bytes(original)


def case_version_saver(ctx):
    adapter, graph, copy, supports = hooks(ctx)
    from langgraph.checkpoint.memory import InMemorySaver
    with tempfile.TemporaryDirectory(prefix="native-copy-version-") as directory:
        source, target = directories(directory)
        asyncio.run(seed(ctx, adapter, graph, source))
        real_version = importlib.metadata.version
        for package in ("langgraph-checkpoint", "langgraph-checkpoint-sqlite"):
            def wrong_version(name):
                return "0.0.0" if name == package else real_version(name)
            with patch("importlib.metadata.version", side_effect=wrong_version):
                check(supports(graph) is False)
                refused(copy, graph, source, target)
        with patch("importlib.metadata.version", side_effect=importlib.metadata.PackageNotFoundError):
            check(supports(graph) is False)
            refused(copy, graph, source, target)
        check(supports(ctx.load_project().agent_builder.compile(checkpointer=InMemorySaver())) is True)
        for configured in (False,):
            other = ctx.load_project().agent_builder.compile(checkpointer=configured)
            check(supports(other) is False)
            refused(copy, other, source, target)
            check(other.checkpointer is configured)


def case_cleanup(ctx):
    adapter, graph, copy, _ = hooks(ctx)
    with tempfile.TemporaryDirectory(prefix="native-copy-cleanup-") as directory:
        source, target = directories(directory)
        asyncio.run(seed(ctx, adapter, graph, source))
        real_copyfile = shutil.copyfile
        def fail_copyfile(*args, **kwargs):
            real_copyfile(*args, **kwargs)
            raise OSError("injected-file-copy-failure")
        with patch("shutil.copyfile", side_effect=fail_copyfile):
            refused(copy, graph, source, target)
        real_connect, real_link = sqlite3.connect, os.link
        opened = []
        def fail_second_connect(*args, **kwargs):
            if opened:
                raise sqlite3.OperationalError("injected-staging-failure")
            connection = real_connect(*args, **kwargs)
            opened.append(connection)
            return connection
        with patch("sqlite3.connect", side_effect=fail_second_connect):
            refused(copy, graph, source, target)
        check(len(opened) == 1)
        try:
            opened[0].execute("SELECT 1")
        except sqlite3.ProgrammingError:
            pass
        else:
            raise p4b.ProductFailure("copy_handle_not_closed")
        def fail_link(*args, **kwargs):
            raise OSError("injected-publication-failure")
        with patch("os.link", side_effect=fail_link):
            refused(copy, graph, source, target)
        before = files(source)
        def competing_link(src, dst, *args, **kwargs):
            Path(dst).write_bytes(b"competing-target")
            return real_link(src, dst, *args, **kwargs)
        with patch("os.link", side_effect=competing_link):
            try:
                clone(copy, graph, source, target)
            except FileExistsError:
                pass
            else:
                raise p4b.ProductFailure("copy_clobbered_competing_target")
        check(files(source) == before)
        check({p.name for p in target.iterdir()} == {DB})
        check((target / DB).read_bytes() == b"competing-target")
        (target / DB).unlink()
        opened.clear()
        def record_connect(*args, **kwargs):
            connection = real_connect(*args, **kwargs)
            opened.append(connection)
            return connection
        def closed_before_publish(src, dst, *args, **kwargs):
            check(len(opened) == 2)
            for connection in opened:
                try:
                    connection.execute("SELECT 1")
                except sqlite3.ProgrammingError:
                    pass
                else:
                    raise p4b.ProductFailure("copy_published_before_close")
            check(not any(Path(str(src) + suffix).exists()
                          for suffix in ("-wal", "-shm", "-journal")))
            return real_link(src, dst, *args, **kwargs)
        with (patch("sqlite3.connect", side_effect=record_connect),
              patch("os.link", side_effect=closed_before_publish)):
            copied(copy, graph, source, target)
        check(files(source) == before and {p.name for p in target.iterdir()} == {DB})


CASES = (
    ("R17-LOCAL-CAPABILITY", "unit", case_capability),
    ("R17-NATIVE-FULL-HISTORY", "unit", case_full_history),
    ("R17-NATIVE-CHILD-CONTINUATION", "runtime", case_child_continuation),
    ("R17-NATIVE-WAL", "unit", case_wal),
    ("R17-REFUSE-COLLISION-IDS", "unit", case_collision_ids),
    ("R17-REFUSE-PATHS", "unit", case_paths),
    ("R17-REFUSE-SCHEMA", "unit", case_schema),
    ("R17-REFUSE-SCOPE", "unit", case_scope),
    ("R17-REFUSE-VERSION-SAVER", "unit", case_version_saver),
    ("R17-FAILURE-CLEANUP", "unit", case_cleanup),
)


def main():
    p4b.CASES = (*p4b.CASES, *CASES)
    original_bindings = p4b.proof_bindings
    def bindings(ctx):
        result = original_bindings(ctx)
        helper = ctx.root / "omega_bridge" / "adapters" / "_langgraph_thread_copy.py"
        result["omega_bridge/adapters/_langgraph_thread_copy.py"] = (
            p4b.digest(helper) if helper.is_file() else None)
        result["fixture/tests/test_thread_copy.py"] = p4b.digest(Path(__file__))
        return result
    p4b.proof_bindings = bindings
    return p4b.main()


if __name__ == "__main__":
    try:
        exit_code = main()
    except Exception:
        print("! R17-FIXTURE-SETUP", flush=True)
        exit_code = 2
    raise SystemExit(exit_code)
