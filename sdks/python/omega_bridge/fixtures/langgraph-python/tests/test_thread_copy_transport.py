"""CLOUD-ONLY transport extension of the P4b real-SDK fixture; no import-time cases.

Use the existing --bridge-root/--bootstrap/--out arguments. The original twelve
P4b cases run unchanged. Admission cases use the actual bootstrap HTTP handler
with an in-process catalog/control seam, explicitly not discovery or child proof.
Only the last case uses an unmodified RuntimeChild and the model-only seam for
native history, copy over HTTP, restart and continuation. No Studio claim.
"""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import http.client
from http.server import ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import runpy
import secrets
import shutil
import socket
import sys
import tempfile
import threading
import time
from unittest.mock import patch
from urllib.parse import quote

SPEC = importlib.util.spec_from_file_location(
    "_transport_native_copy", Path(__file__).with_name("test_thread_copy.py"))
native = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(native)
p4b, check = native.p4b, native.check
CAPABILITY = "idle-full-history-v1"


def request(child, method, endpoint, body=None, *, raw=None, headers=None):
    connection = http.client.HTTPConnection("127.0.0.1", child.port, timeout=15)
    fields = {"Authorization": "Bearer " + child.token, "Content-Type": "application/json"}
    fields.update(headers or {})
    encoded = raw if raw is not None else (None if body is None else json.dumps(body).encode())
    try:
        connection.request(method, "/omega-bridge/v1/" + endpoint, encoded, fields)
        response = connection.getresponse()
        payload = response.read(1048577)
        check(len(payload) <= 1048576)
        return response.status, json.loads(payload)
    finally:
        connection.close()


def copy(child, source="source", target="target", entry=p4b.ENTRY):
    return request(child, "POST", "threads/" + quote(source, safe="") + "/copy",
                   {"entryId": entry, "targetThreadId": target})


def forget(child, thread, entry=p4b.ENTRY):
    return request(child, "DELETE", "threads/" + quote(thread, safe=""), {"entryId": entry})


def directory(child, thread, entry=p4b.ENTRY):
    from omega_bridge.registry import state_parts
    return child.data.joinpath(*state_parts({"entryId": entry, "threadId": thread}))


def seed(child, thread="source", first="transport-source"):
    status, frames = child.run(first, thread=thread)
    check(status == 200)
    p4b.assert_output(p4b.terminal(frames)["output"], first, 1, child.ctx.seam)


class TransportServer(p4b.RuntimeChild):
    """Actual HTTP handler, catalog injected only for deterministic admission tests."""

    def __enter__(self):
        self.ctx.product()
        self.adapter = self.ctx.adapter()
        found = self.adapter.find(self.ctx.load_project())
        check(len(found) == 1 and found[0].entry["id"] == p4b.ENTRY)
        entry, graph = found[0].entry, found[0].agent
        entries = {p4b.ENTRY: (entry, self.adapter, graph),
                   "unsupported": ({**entry, "id": "unsupported", "threadCopy": CAPABILITY}, None, None)}
        captured = []

        class CaptureServer(ThreadingHTTPServer):
            def serve_forever(server):
                captured.append(server)

        with (patch.dict(os.environ, p4b.child_env(self.data, self.token, self.port), clear=True),
              patch.object(sys, "argv", [str(self.ctx.bootstrap)]),
              patch("omega_bridge.registry.discover", return_value=entries),
              patch("http.server.ThreadingHTTPServer", CaptureServer)):
            runpy.run_path(str(self.ctx.bootstrap), run_name="__main__")
        check(len(captured) == 1)
        self.server = captured[0]
        self.control = self.server.RequestHandlerClass.do_POST.__globals__
        self.worker = threading.Thread(target=ThreadingHTTPServer.serve_forever,
                                       args=(self.server,), kwargs={"poll_interval": 0.01}, daemon=True)
        self.worker.start()
        return self

    def __exit__(self, *unused):
        self.server.shutdown()
        self.server.server_close()
        self.worker.join(timeout=5)
        check(not self.worker.is_alive())


@contextmanager
def server(ctx):
    with tempfile.TemporaryDirectory(prefix="copy-transport-") as root:
        with TransportServer(ctx, Path(root) / "data") as child:
            yield child


@contextmanager
def slow_primitive(child):
    entered, release, settled = threading.Event(), threading.Event(), threading.Event()
    calls = []
    original = child.adapter.copy_thread

    def slow(*args, **kwargs):
        calls.append(kwargs)
        entered.set()
        try:
            check(release.wait(10))
            return original(*args, **kwargs)
        finally:
            settled.set()

    with patch.object(child.adapter, "copy_thread", slow):
        try:
            yield entered, release, settled, calls
        finally:
            release.set()


@contextmanager
def copying(child):
    with slow_primitive(child) as (entered, release, settled, calls):
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(copy, child)
            try:
                deadline = time.monotonic() + 10
                while not entered.wait(0.01):
                    if pending.done():
                        check(pending.result()[0] == 200)
                    check(time.monotonic() < deadline)
                yield pending, release, settled, calls
            finally:
                release.set()


def case_describe(ctx):
    with server(ctx) as child:
        def described():
            status, body = child.get("describe")
            check(status == 200)
            return {entry["id"]: entry for entry in body["entries"]}
        entries = described()
        check(entries[p4b.ENTRY].get("threadCopy") == CAPABILITY)
        check("threadCopy" not in entries["unsupported"])
        for supported in (False, 1, None):
            with patch.object(child.adapter, "supports_thread_copy", return_value=supported):
                check("threadCopy" not in described()[p4b.ENTRY])
                check(copy(child)[0] == 409)
        with patch.object(child.adapter, "copy_thread", None):
            check("threadCopy" not in described()[p4b.ENTRY])
            check(copy(child)[0] == 409)
        check(described()[p4b.ENTRY].get("threadCopy") == CAPABILITY)


def case_hook_contract(ctx):
    adapter = ctx.adapter()
    from omega_bridge.registry import load_adapters

    async def coroutine(*args, **kwargs):
        return None

    async def async_generator(*args, **kwargs):
        yield None

    def generator(*args, **kwargs):
        yield None

    for name in ("supports_thread_copy", "copy_thread"):
        for invalid in (None, 1, coroutine, async_generator, generator):
            with patch.object(adapter, name, invalid):
                try:
                    load_adapters()
                except ValueError:
                    pass
                else:
                    raise p4b.ProductFailure("sync_copy_hook_validation_missing")
    check(adapter in load_adapters())


def case_unsupported(ctx):
    with server(ctx) as child:
        before = set(child.data.iterdir())
        check(copy(child, entry="unsupported")[0] == 409)
        check(set(child.data.iterdir()) == before)
        check(not directory(child, "source", "unsupported").exists())
        check(not directory(child, "target", "unsupported").exists())


def case_bad_request(ctx):
    with server(ctx) as child:
        valid = {"entryId": p4b.ENTRY, "targetThreadId": "target"}
        bodies = [None, [], {}, {"entryId": p4b.ENTRY}, {"targetThreadId": "target"},
                  {**valid, "entryId": "unknown"}, {**valid, "entryId": []}]
        bodies += [{**valid, "targetThreadId": value}
                   for value in (None, 1, [], "", " ", "bad\nthread", "\ud800", "source")]
        bodies += [{**valid, key: "/not-a-client-selected-path"}
                   for key in ("sourceDataDir", "targetDataDir", "dataDir", "sourceThreadId")]
        for body in bodies:
            check(request(child, "POST", "threads/source/copy", body)[0] == 400)
        for endpoint in ("threads//copy", "threads/bad/path/copy", "threads/%00/copy",
                         "threads/%FF/copy", "threads/%ZZ/copy", "threads/source/copy/extra"):
            check(request(child, "POST", endpoint, valid)[0] == 400)
        for raw, headers in ((b"{", {}), (b'{"entryId": NaN}', {}), (b"", {"Content-Length": "-1"}),
                             (b"", {"Content-Length": "1048577"})):
            check(request(child, "POST", "threads/source/copy", raw=raw, headers=headers)[0] == 400)
        check(not list(child.data.iterdir()))


def case_auth(ctx):
    with server(ctx) as child:
        status, _ = request(child, "POST", "threads/source/copy",
                            {"entryId": p4b.ENTRY, "targetThreadId": "target"},
                            headers={"Authorization": "Bearer wrong"})
        check(status == 401 and not list(child.data.iterdir()))


def active_refusal(ctx, thread):
    with server(ctx) as child:
        with patch.object(child.adapter, "copy_thread", wraps=child.adapter.copy_thread) as primitive:
            for phase in ("reserved", "running", "finishing", "closing"):
                record = {"threadId": thread, "entryId": p4b.ENTRY, "phase": phase}
                with child.control["CONTROL"]:
                    child.control["ACTIVE"]["held"] = record
                try:
                    check(copy(child)[0] == 409)
                    check(child.control["ACTIVE"]["held"] is record)
                finally:
                    with child.control["CONTROL"]:
                        del child.control["ACTIVE"]["held"]
            check(primitive.call_count == 0)
        check(not list(child.data.iterdir()))


def case_active_source(ctx):
    active_refusal(ctx, "source")


def case_active_target(ctx):
    active_refusal(ctx, "target")


def case_other_entry_independent(ctx):
    with server(ctx) as child:
        seed(child)
        for phase in ("reserved", "running", "finishing", "closing"):
            target = "active-" + phase
            record = {"entryId": "other-entry", "threadId": "source", "phase": phase}
            with child.control["CONTROL"]:
                child.control["ACTIVE"]["held"] = record
            try:
                check(copy(child, target=target) == (200, {"status": "copied", "threadId": target}))
                check(child.control["ACTIVE"]["held"] is record)
            finally:
                with child.control["CONTROL"]:
                    del child.control["ACTIVE"]["held"]
        for reservation in ("FORGETTING", "COPYING", "CHECKPOINT_OPERATIONS"):
            target = "reserved-" + reservation.lower()
            threads = {("other-entry", "source"), ("other-entry", target)}
            with child.control["CONTROL"]:
                child.control[reservation].update(threads)
            try:
                check(copy(child, target=target) == (200, {"status": "copied", "threadId": target}))
                check(threads <= child.control[reservation])
            finally:
                with child.control["CONTROL"]:
                    child.control[reservation].difference_update(threads)


def case_blocks_run(ctx):
    with server(ctx) as child:
        seed(child)
        with copying(child) as (pending, release, settled, calls):
            for thread in ("source", "target"):
                check(child.run("must-not-run", thread=thread)[0] == 409)
            seed(child, thread="unrelated")  # CONTROL is not held by the primitive.
            check(not pending.done() and not settled.is_set() and len(calls) == 1)
            release.set()
            check(pending.result(timeout=10) == (200, {"status": "copied", "threadId": "target"}))
            check(settled.is_set())
        for thread in ("source", "target"):
            status, frames = child.run("after-copy", thread=thread)
            check(status == 200)
            p4b.terminal(frames)


def case_blocks_forget(ctx):
    with server(ctx) as child:
        seed(child)
        with copying(child) as (pending, release, _, _):
            for thread in ("source", "target"):
                check(forget(child, thread)[0] == 409)
            check(forget(child, "unrelated")[0] == 200 and not pending.done())
            release.set()
            check(pending.result(timeout=10)[0] == 200)
        check(forget(child, "source")[0] == 200)
        check(forget(child, "target")[0] == 200)


def case_forget_blocks(ctx):
    for thread in ("source", "target"):
        with server(ctx) as child:
            entered, release = threading.Event(), threading.Event()

            async def slow_forget(*args):
                entered.set()
                check(await asyncio.to_thread(release.wait, 10))

            with patch.object(child.adapter, "forget", slow_forget, create=True):
                with ThreadPoolExecutor(max_workers=1) as pool:
                    pending = pool.submit(forget, child, thread)
                    try:
                        check(entered.wait(10))
                        check(copy(child)[0] == 409)
                        check(not pending.done())
                    finally:
                        release.set()
                    check(pending.result(timeout=10)[0] == 200)


def case_overlap(ctx):
    with server(ctx) as child:
        seed(child)
        with copying(child) as (pending, release, _, calls):
            for source, target in (("source", "target"), ("target", "source"),
                                   ("source", "other"), ("other", "target"),
                                   ("target", "other"), ("other", "source")):
                check(copy(child, source, target)[0] == 409)
            check(len(calls) == 1 and not pending.done())
            release.set()
            check(pending.result(timeout=10)[0] == 200)
        check(copy(child, target="other")[0] == 200)


def case_existing_target(ctx):
    with server(ctx) as child:
        seed(child)
        seed(child, thread="target", first="existing-target")
        source, target = directory(child, "source"), directory(child, "target")
        # A read-only SQLite read adds -wal/-shm files, so rows are read before files, as in the slice-1 fixture.
        before_rows = (native.rows(source), native.rows(target))
        before_files = (native.files(source), native.files(target))
        check(copy(child)[0] == 409)
        check(before_files == (native.files(source), native.files(target)))
        check(before_rows == (native.rows(source), native.rows(target)))
        empty = directory(child, "empty")
        empty.mkdir(mode=0o700)
        check(copy(child, target="empty")[0] == 409 and not list(empty.iterdir()))
        (empty / "unrelated").write_bytes(b"preserve-existing-target")
        check(copy(child, target="empty")[0] == 409)
        check((empty / "unrelated").read_bytes() == b"preserve-existing-target")


def case_missing_source(ctx):
    # A thread that never ran holds no native state: a definite 409 (not a 500), and nothing is created.
    with server(ctx) as child:
        seed(child)
        check(copy(child, source="never-ran", target="fresh") == (409, {"error": "thread_copy_source_empty"}))
        check(not directory(child, "fresh").exists() and not directory(child, "never-ran").exists())
        check(copy(child, source="source", target="after")[0] == 200)


def case_failure_releases(ctx):
    with server(ctx) as child:
        seed(child)
        source, target = directory(child, "source"), directory(child, "target")
        before = native.files(source)
        original = shutil.copyfile

        def failing(*args, **kwargs):
            original(*args, **kwargs)
            raise OSError("private-primitive-failure-detail")

        with patch("shutil.copyfile", side_effect=failing):
            check(copy(child) == (500, {"error": "thread_copy_failed"}))
        check(native.files(source) == before and not target.exists())
        check(copy(child) == (200, {"status": "copied", "threadId": "target"}))
        check(child.run("source-released", thread="source")[0] == 200)
        check(child.run("target-released", thread="target")[0] == 200)


def case_disconnect(ctx):
    with server(ctx) as child:
        seed(child)
        with slow_primitive(child) as (entered, release, settled, calls):
            with socket.create_connection(("127.0.0.1", child.port), timeout=10) as connection:
                body = json.dumps({"entryId": p4b.ENTRY, "targetThreadId": "target"}).encode()
                head = ("POST /omega-bridge/v1/threads/source/copy HTTP/1.1\r\n"
                        f"Host: 127.0.0.1\r\nAuthorization: Bearer {child.token}\r\n"
                        f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n").encode()
                connection.sendall(head + body)
                check(entered.wait(10))
            # No response reader remains; reservations must still cover both IDs.
            for thread in ("source", "target"):
                check(child.run("disconnected-copy", thread=thread)[0] == 409)
                check(forget(child, thread)[0] == 409)
            check(not settled.is_set() and len(calls) == 1)
            release.set()
            check(settled.wait(10))
            deadline = time.monotonic() + 10
            while True:
                status, _ = forget(child, "source")
                if status != 409:
                    check(status == 200)
                    break
                check(time.monotonic() < deadline)
                time.sleep(0.01)
        check((directory(child, "target") / native.DB).is_file())
        check(forget(child, "target")[0] == 200)


def case_real_child(ctx):
    ctx.product()
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    first = "transport-copy-" + secrets.token_hex(24)
    target_id = "target / quoted ' thread"
    with tempfile.TemporaryDirectory(prefix="transport-real-child-") as root:
        data = Path(root) / "data"
        with p4b.RuntimeChild(ctx, data) as child:
            check(p4b.catalog(child).get("threadCopy") == CAPABILITY)
            seed(child, first=first)
            status, frames = child.run("source-second", thread="source")
            check(status == 200)
            p4b.assert_output(p4b.terminal(frames)["output"], first, 2, ctx.seam)
            source, target = directory(child, "source"), directory(child, target_id)

            async def populate():
                async with AsyncSqliteSaver.from_conn_string(str(source / native.DB)) as saver:
                    await native.augment(saver)

            asyncio.run(populate())
            history = asyncio.run(native.history(source, "source"))
            before_rows, before_files = native.rows(source), native.files(source)
            check(copy(child, target=target_id) == (200, {"status": "copied", "threadId": target_id}))
            native.check_remapped(before_rows, native.rows(target), target_id=target_id)
            check(asyncio.run(native.history(target, target_id)) == history)
            check(native.files(source) == before_files)
            old_process = child.process
        check(old_process.poll() is not None)
        with p4b.RuntimeChild(ctx, data) as fresh:
            check(fresh.process is not old_process)
            # Unchanged RuntimeChild.run supplies previous=None and history=[].
            status, frames = fresh.run("target-third", thread=target_id)
            check(status == 200)
            p4b.assert_output(p4b.terminal(frames)["output"], first, 3, ctx.seam)
            check(native.rows(source) == before_rows and native.files(source) == before_files)
            target_before = native.files(target)
            status, frames = fresh.run("source-third", thread="source")
            check(status == 200)
            output = p4b.terminal(frames)["output"]
            p4b.assert_output(output, first, 3, ctx.seam)
            check("target-third" not in [p4b.text_content(m["content"]) for m in output["messages"]])
            check(native.files(target) == target_before)


CASES = (
    ("R17B-DESCRIBE-ADVERTISES-SUPPORTED", "transport-seam", case_describe),
    ("R17B-SYNC-HOOK-CONTRACT", "unit", case_hook_contract),
    ("R17B-UNSUPPORTED-409", "transport-seam", case_unsupported),
    ("R17B-BAD-REQUEST-400", "transport-seam", case_bad_request),
    ("R17B-AUTHORIZATION-401", "transport-seam", case_auth),
    ("R17B-ACTIVE-SOURCE-409", "transport-seam", case_active_source),
    ("R17B-ACTIVE-TARGET-409", "transport-seam", case_active_target),
    ("R17B-OTHER-ENTRY-INDEPENDENT", "transport-seam", case_other_entry_independent),
    ("R17B-RESERVATION-BLOCKS-RUN", "transport-seam", case_blocks_run),
    ("R17B-RESERVATION-BLOCKS-FORGET", "transport-seam", case_blocks_forget),
    ("R17B-FORGET-BLOCKS-COPY", "transport-seam", case_forget_blocks),
    ("R17B-OVERLAPPING-COPIES", "transport-seam", case_overlap),
    ("R17B-EXISTING-TARGET-UNCHANGED", "transport-seam", case_existing_target),
    ("R17B-MISSING-SOURCE-409-EMPTY", "transport-seam", case_missing_source),
    ("R17B-FAILURE-RELEASES", "transport-seam", case_failure_releases),
    ("R17B-DISCONNECT-RETAINS-RESERVATIONS", "transport-seam", case_disconnect),
    ("R17B-REAL-CHILD-COPY-CONTINUES", "runtime", case_real_child),
)


def main():
    p4b.CASES = (*p4b.CASES, *CASES)
    original = p4b.proof_bindings

    def bindings(ctx):
        result = original(ctx)
        helper = ctx.root / "omega_bridge" / "adapters" / "_langgraph_thread_copy.py"
        result["omega_bridge/adapters/_langgraph_thread_copy.py"] = p4b.digest(helper)
        for name in ("test_thread_copy_transport.py", "test_thread_copy.py", "test_langgraph.py"):
            result["fixture/tests/" + name] = p4b.digest(Path(__file__).with_name(name))
        return result

    p4b.proof_bindings = bindings
    return p4b.main()


if __name__ == "__main__":
    try:
        exit_code = main()
    except Exception:
        print("! R17B-FIXTURE-SETUP", flush=True)
        exit_code = 2
    raise SystemExit(exit_code)
