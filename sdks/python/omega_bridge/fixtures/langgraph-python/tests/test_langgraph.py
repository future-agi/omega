"""Standalone CLOUD-ONLY P4b fixture. No cases execute on import.

python -I -B /absolute/fixture/tests/test_langgraph.py \
  --bridge-root /trusted/BUILT/python \
  --bootstrap /trusted/BUILT/python/omega_bridge/bootstrap.py --out /proof/results.json

The cloud kit supplies actual built P3 bytes, not a fixture server. These cases
are not Studio/ordinary CLI acceptance. Never log raw frames, nonces or errors.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import http.client
import importlib
import importlib.metadata
import importlib.util
import inspect
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
from types import ModuleType

FIXTURE = Path(__file__).resolve().parents[1]
PROJECT = FIXTURE / "project"
ADAPTER_MODULE = "omega_bridge.adapters.langgraph"
ENTRY = "quickstart.agent"
PROTOCOL = "omega-bridge/1"
TERMINALS = {"final", "error", "interrupt"}
INPUT_HASHES = {
    "project/quickstart.py": "b400f434fb27949dfa7d99d910dd19f8835c078d36691e872fc7b97826d683fb",
    "requirements.txt": "f8651fee2c0577ab3b49c4aa4699f79d56d9039d4f3e854ed6475367ac2ff4ff",
    "LICENSE.upstream.txt": "98af1351ea856e008c835bc89a312905960a318072f950732bf346c741027c7d",
}
PINS = {"langgraph": "1.2.22", "langchain": "1.5.0", "langchain-core": "1.8.0",
        "langgraph-checkpoint": "4.3.1", "langgraph-checkpoint-sqlite": "3.1.3"}


class ProductFailure(Exception):
    pass


class CatalogFailure(ProductFailure):
    pass


class DependencyFailure(Exception):
    pass

def pinned(name, installed, root):
    """The admitted langgraph/checkpoint/sqlite ranges live in the adapter's version table; langchain stays exact."""
    path = Path(root) / "omega_bridge/adapters/_langgraph_versions.py"
    spec = importlib.util.spec_from_file_location("_bridge_langgraph_versions", path)
    table = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(table)
    return table.in_range(name, installed) if name in table.RANGES else installed == PINS[name]


class SetupFailure(Exception):
    """Independent of the case layer: pre-case integrity is NEVER product RED."""


def check(condition):
    if not condition:
        raise ProductFailure("fixed_contract_assertion_failed")


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def source_integrity():
    try:
        intact = all(digest(FIXTURE / name) == value for name, value in INPUT_HASHES.items())
        intact = intact and sorted(path.name for path in PROJECT.iterdir()) == ["quickstart.py"]
    except OSError:
        raise SetupFailure("fixture_integrity_unavailable") from None
    if not intact:
        raise SetupFailure("fixture_integrity_failed")


class Context:
    def __init__(self, args):
        self.root = Path(args.bridge_root).resolve()
        self.bootstrap = Path(args.bootstrap).resolve()
        self.seam = None
        self.model_type = None
        self.project = None

    def sdk(self):
        if self.seam is not None:
            return self.seam
        try:
            if not all(pinned(name, importlib.metadata.version(name), self.root) for name in PINS):
                raise DependencyFailure("pinned_sdk_required")
            importlib.metadata.version("aiosqlite")
            spec = importlib.util.spec_from_file_location("_p4b_model_standin", FIXTURE / "model_standin.py")
            seam = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(seam)
            self.model_type = seam.install_model_seam()
            from langgraph.graph.state import CompiledStateGraph
            from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
            import aiosqlite
            self.seam = seam
        except Exception:
            raise DependencyFailure("pinned_sdk_environment_unavailable") from None
        return self.seam

    def load_project(self):
        self.sdk()
        if self.project is None:
            spec = importlib.util.spec_from_file_location("quickstart", PROJECT / "quickstart.py")
            module = importlib.util.module_from_spec(spec)
            sys.modules["quickstart"] = module
            # Executes official demo! No graph/model invocation monkeypatch.
            with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                spec.loader.exec_module(module)
            self.project = module
        return self.project

    def product(self, require_sdk=True, require_adapter=True):
        if require_sdk:
            self.sdk()
        if self.bootstrap != self.root / "omega_bridge" / "bootstrap.py":
            raise DependencyFailure("trusted_bootstrap_root_mismatch")
        if not self.bootstrap.is_file() or not (self.root / "omega_bridge" / "registry.py").is_file():
            raise DependencyFailure("built_p3_slice2_unavailable")
        if require_adapter and not (self.root / "omega_bridge" / "adapters" / "langgraph.py").is_file():
            raise ProductFailure("adapter_not_composed")
        if str(self.root) not in sys.path:
            sys.path.insert(0, str(self.root))

    def adapter(self):
        self.product()
        try:
            module = importlib.import_module(ADAPTER_MODULE)
            check(Path(module.__file__).resolve() == self.root / "omega_bridge" / "adapters" / "langgraph.py")
            return module
        except ProductFailure:
            raise
        except Exception:
            raise ProductFailure("trusted_adapter_import_failed") from None


_PG = {}


def _postgres_uri_path(data):
    """Test knob OMEGA_BRIDGE_TEST_POSTGRES=1 (not a product flag): a throwaway pgserver cluster, provisioned for this
    data directory through provision_cli.py exactly as the Studio host does; returns the 0600 URI file the child is given."""
    import atexit
    import pgserver
    import tempfile
    if "server" not in _PG:
        _PG["dir"] = tempfile.TemporaryDirectory(prefix="omega-pgmode-")
        _PG["server"] = pgserver.get_server(_PG["dir"].name)
        root = Path(_PG["dir"].name)
        for name, text in (("admin.uri", _PG["server"].get_uri()), ("key", secrets.token_urlsafe(32))):
            descriptor = os.open(root / name, os.O_WRONLY | os.O_CREAT, 0o600)
            os.write(descriptor, text.encode())
            os.close(descriptor)

        def report():
            try:
                import psycopg
                with psycopg.connect(_PG["server"].get_uri(), autocommit=True) as c:
                    schemas = [r[0] for r in c.execute("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'omega_bridge_%' AND nspname NOT LIKE 'omega_bridge_r_%'")]
                    rows = sum(c.execute(f'SELECT count(*) FROM "{n}".checkpoints').fetchone()[0] for n in schemas
                               if c.execute("SELECT to_regclass(%s)", (f'"{n}".checkpoints',)).fetchone()[0] is not None)
                sys.stderr.write(f"PGMODE schemas={len(schemas)} checkpoint_rows={rows}\n")
            except Exception as error:
                sys.stderr.write(f"PGMODE report_failed {type(error).__name__}\n")
            finally:
                _PG["server"].cleanup()
        atexit.register(report)
    root = Path(_PG["dir"].name)
    out = root / ("uri-" + hashlib.sha256(str(Path(data).resolve()).encode()).hexdigest()[:16])
    out.unlink(missing_ok=True)
    environment = {"PATH": os.environ.get("PATH", ""), "OMEGA_BRIDGE_POSTGRES_ADMIN_URI_PATH": str(root / "admin.uri"),
                   "OMEGA_BRIDGE_POSTGRES_KEY_PATH": str(root / "key")}
    done = subprocess.run([sys.executable, "-I", "-B", str(Path(__file__).resolve().parents[3] / "provision_cli.py"), "provision",
                           "--deployment", str(Path(data).resolve()), "--uri-out", str(out)], env=environment, capture_output=True, text=True, timeout=120)
    try:
        provisioned = json.loads(done.stdout)
    except ValueError:
        provisioned = {}
    if done.returncode != 0 or provisioned.get("ok") is not True:
        raise SetupFailure("postgres_provision_failed")
    return str(out)


def child_env(data, token, port):
    # Construct rather than copy: no provider keys, proxies, or ambient config.
    env = _child_env(data, token, port)
    if os.environ.get("OMEGA_BRIDGE_TEST_POSTGRES") == "1":
        env["OMEGA_BRIDGE_POSTGRES_URI_PATH"] = _postgres_uri_path(data)
    return env


def _child_env(data, token, port):
    return {
        "PATH": os.defpath, "LANG": "C.UTF-8", "HOME": str(data.parent),
        "TMPDIR": str(data.parent), "OMEGA_BRIDGE_PORT": str(port),
        "OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "OMEGA_BRIDGE_TOKEN": token, "OMEGA_BRIDGE_DATA": str(data),
        "OMEGA_BRIDGE_PROTOCOL": PROTOCOL, "LANGSMITH_TRACING": "false",
        "LANGSMITH_TRACING_V2": "false", "LANGCHAIN_TRACING": "false",
        "LANGCHAIN_TRACING_V2": "false",
    }


class RuntimeChild:
    def __init__(self, ctx, data):
        self.ctx, self.data = ctx, Path(data)
        self.process = None
        self.token = secrets.token_urlsafe(32)
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            self.port = reservation.getsockname()[1]

    def __enter__(self):
        # Missing adapter must reach real-child discovery on the P3-ready BASE.
        self.ctx.product(require_adapter=False)
        self.data.mkdir(parents=True, exist_ok=True)
        try:
            self.process = subprocess.Popen(
                [sys.executable, "-I", "-B", str(FIXTURE / "runtime_child.py"),
                 "--bridge-root", str(self.ctx.root), "--bootstrap", str(self.ctx.bootstrap)],
                cwd=PROJECT, env=child_env(self.data, self.token, self.port),
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                if self.process.poll() is not None:
                    raise SetupFailure("child_exited_before_health")
                try:
                    status, health = self.get("health")
                    if status == 200 and isinstance(health, dict) and health.get("ready") is True:
                        return self
                except (OSError, http.client.HTTPException):
                    pass
                time.sleep(0.05)
            raise SetupFailure("child_health_timeout")
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def __exit__(self, *unused):
        try:
            if self.process is not None:
                if self.process.poll() is None:
                    self.process.terminate()
                try:
                    self.process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    self.process.wait(timeout=5)
        finally:
            self.token = None

    def request(self, method, endpoint, body=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=20)
        headers = {"Authorization": "Bearer " + self.token}
        encoded = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            encoded = json.dumps(body, allow_nan=False).encode()
        try:
            connection.request(method, "/omega-bridge/v1/" + endpoint, encoded, headers)
            response = connection.getresponse()
            status = response.status
            if method == "POST" and status == 200:
                check(response.getheader("Content-Type", "").startswith("text/event-stream"))
                frames, event, data, total = [], None, [], 0
                # Consume ALL frames to EOF, never stop at the first terminal.
                while True:
                    raw = response.readline(1048577)
                    if not raw:
                        break
                    total += len(raw)
                    check(len(raw) <= 1048576 and total <= 8388608)
                    line = raw.decode("utf-8").rstrip("\r\n")
                    if not line:
                        if data:
                            payload = json.loads("\n".join(data))
                            check(isinstance(payload, dict) and "kind" not in payload)
                            check(event in {"message", "update", "custom", *TERMINALS})
                            frames.append({"kind": event, **payload})
                        event, data = None, []
                    elif line.startswith("event:"):
                        event = line[6:].lstrip()
                    elif line.startswith("data:"):
                        data.append(line[5:].lstrip())
                    elif not line.startswith(":"):
                        raise ProductFailure("unexpected_sse_field")
                check(not data and event is None)
                return status, frames
            payload = response.read(1048577)
            check(len(payload) <= 1048576)
            return status, json.loads(payload)
        finally:
            connection.close()

    def get(self, endpoint):
        return self.request("GET", endpoint)

    def run(self, prompt, thread="fixture-thread", content=True, resume=None):
        return self.request("POST", "runs", {
            "runId": "run-" + secrets.token_hex(12), "entryId": ENTRY,
            "threadId": thread, "input": native_input(prompt), "previous": None,
            "history": [], "resume": resume,
            "traceparent": "00-" + "1" * 32 + "-" + "2" * 16 + "-01",
            "contentLane": content,
        })


def native_input(prompt):
    return {"messages": [{"role": "user", "content": prompt}]}


def thread_state(directory):
    return dict(runId="unit-run", entryId="unit.agent", threadId="unit-thread",
                previous=None, history=[], resume=None, traceparent="",
                contentLane=True, dataDir=str(Path(directory).resolve()))


def terminal(frames, kind="final"):
    check(bool(frames))
    check(sum(frame.get("kind") in TERMINALS for frame in frames) == 1)
    check(frames[-1].get("kind") == kind)
    return frames[-1]


def text_content(content):
    if isinstance(content, str):
        return content
    check(isinstance(content, list))
    check(all(isinstance(block, dict) and block.get("type") == "text" and
              isinstance(block.get("text"), str) for block in content))
    return "".join(block["text"] for block in content)


def assert_output(output, first, count, seam):
    check(isinstance(output, dict) and output.get("llm_calls") == count)
    messages = output.get("messages")
    check(isinstance(messages, list) and len(messages) == 2 * count)
    check(all(isinstance(message, dict) for message in messages))
    check(text_content(messages[0].get("content")) == first)
    check(messages[-1].get("type") in ("ai", "AIMessageChunk"))
    check(text_content(messages[-1].get("content")) == seam.expected_reply(first, count))
    # No repr fallback: every final must be finite JSON and SDK messages are data.
    check(json.loads(json.dumps(output, allow_nan=False)) == output)


def catalog(child):
    try:
        status, description = child.get("describe")
        check(status == 200 and description.get("protocol") == PROTOCOL)
        entries = description.get("entries")
        check(isinstance(entries, list) and len(entries) == 1)
        entry = entries[0]
        check(entry.get("id") == ENTRY and "loadError" not in entry)
        check(entry.get("framework") == "langgraph" and entry.get("state") == "native")
        check(entry.get("interrupts") is True)
        check({"message", "update"}.issubset(entry.get("streams", [])))
        check(isinstance(entry.get("label"), str) and bool(entry["label"].strip()))
        check(isinstance(entry.get("requiredEnv"), list))
        check(all(isinstance(name, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name)
                  for name in entry["requiredEnv"]))
        # optionalEnv preservation/forwarding belongs to unproved r2 consumers.
        return entry
    except ProductFailure:
        raise CatalogFailure("catalog_prerequisite_failed") from None


async def collect(adapter, graph, input, state, on_final=None):
    generator = adapter.run(graph, input, state)
    check(inspect.isasyncgen(generator))
    frames = []
    try:
        async for frame in generator:
            if frame.get("kind") == "final" and on_final is not None:
                await on_final()
            frames.append(frame)
        return frames
    finally:
        await generator.aclose()


def case_source(ctx):
    source_integrity()


def case_sdk_control(ctx):
    seam = ctx.sdk()
    project = ctx.load_project()
    from langgraph.graph.state import CompiledStateGraph
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langchain_core.messages import BaseMessage
    import langchain.chat_models
    check(isinstance(project.agent, CompiledStateGraph) and project.agent.checkpointer is None)
    check(langchain.chat_models.init_chat_model("unused") is not langchain.chat_models.init_chat_model("unused"))

    async def exercise(directory):
        first = "control-" + secrets.token_hex(24)
        config = {"configurable": {"thread_id": "fixture"}, "callbacks": []}
        for database, prompt, initial, count in (
            ("state.sqlite", first, first, 1),
            ("other.sqlite", "isolated-control", "isolated-control", 1),
            ("state.sqlite", "continue-control", first, 2),
        ):
            async with AsyncSqliteSaver.from_conn_string(str(Path(directory) / database)) as saver:
                graph = project.agent.copy(update={"checkpointer": saver, "channels": dict(project.agent.channels)})
                check(graph is not project.agent and graph.checkpointer is saver)
                events = [event async for event in graph.astream(
                    native_input(prompt), config=config, stream_mode=["messages", "updates", "values"],
                    version="v1", durability="sync",
                )]
                check(any(mode == "updates" and "llm_call" in payload for mode, payload in events))
                messages = [payload[0] for mode, payload in events if mode == "messages"]
                check(bool(messages) and all(isinstance(message, BaseMessage) for message in messages))
                check("".join(text_content(message.content) for message in messages) == seam.expected_reply(initial, count))
                values = [payload for mode, payload in events if mode == "values"][-1]
                check(values["llm_calls"] == count and isinstance(values["messages"][-1], BaseMessage))
                check(text_content(values["messages"][-1].content) == seam.expected_reply(initial, count))
                checkpoint = await saver.aget_tuple(config)
                check(checkpoint is not None)
                saved = checkpoint.checkpoint["channel_values"]
                check(saved["llm_calls"] == count and len(saved["messages"]) == 2 * count)
                check(saved["messages"][0]["content"] == initial)
            closed = False
            try:
                await saver.conn.execute("SELECT 1")
            except ValueError:
                closed = True
            check(closed and project.agent.checkpointer is None)
    with tempfile.TemporaryDirectory(prefix="p4b-sdk-") as directory:
        asyncio.run(exercise(directory))


def case_metadata(ctx):
    ctx.product(require_sdk=False)
    program = '''
import importlib, importlib.abc, sys
sys.path.insert(0, sys.argv[1])
roots = {'langgraph', 'langchain', 'langchain_core', 'aiosqlite', 'langsmith', 'pydantic'}
class DenySDK(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname.split('.')[0] in roots:
            raise RuntimeError('optional_sdk_import_forbidden')
sys.meta_path.insert(0, DenySDK())
m = importlib.import_module('omega_bridge.adapters.langgraph')
assert m.ADAPTER_ID == 'langgraph'
assert m.IMPORT_ROOTS == ('langgraph',)
assert not any(name.split('.')[0] in roots for name in sys.modules)
'''
    with tempfile.TemporaryDirectory(prefix="p4b-meta-") as directory:
        result = subprocess.run(
            [sys.executable, "-I", "-B", "-c", program, str(ctx.root)],
            cwd=directory, env={"PATH": os.defpath, "HOME": directory}, timeout=20,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    check(result.returncode == 0)


def case_discovery(ctx):
    adapter = ctx.adapter()
    project = ctx.load_project()
    from langgraph.graph import StateGraph
    from langgraph.graph.state import CompiledStateGraph
    from langgraph.pregel import Pregel
    from langchain.chat_models import init_chat_model
    from omega_bridge.registry import Found
    first, second = project.agent, project.agent_builder.compile()
    module = ModuleType("fixture_catalog")
    module.z_alias, module.a_alias, module.other = first, first, second
    module._private = project.agent_builder.compile()
    module.builder = project.agent_builder
    module.lookalike = type("CompiledStateGraph", (), {})()
    module.callable = lambda: None
    module.CompiledStateGraph = CompiledStateGraph
    # Warm public schema machinery before observing find, not a graph invocation.
    first.get_input_jsonschema()
    second.get_input_jsonschema()
    check(Found._fields == ("agent", "entry"))
    forbidden = {inspect.unwrap(method).__code__ for method in (
        StateGraph.__init__, StateGraph.compile, CompiledStateGraph.__init__,
        Pregel.invoke, Pregel.ainvoke, Pregel.stream, Pregel.astream,
        init_chat_model, ctx.model_type._generate, ctx.model_type._stream, asyncio.run,
        asyncio.create_task, asyncio.BaseEventLoop.create_task, threading.Thread.start,
    )}
    calls = []
    audit_state = {"active": False}
    def audit(event, args):
        if audit_state["active"] and event in ("open", "socket.connect", "socket.getaddrinfo", "subprocess.Popen", "os.system"):
            calls.append(True)
    def profile(frame, event, arg):
        if event == "call" and frame.f_code in forbidden:
            calls.append(True)
    sys.addaudithook(audit)
    previous = sys.getprofile()
    try:
        audit_state["active"] = True
        sys.setprofile(profile)
        found = adapter.find(module)
    finally:
        sys.setprofile(previous)
        audit_state["active"] = False
    check(not calls and isinstance(found, tuple) and len(found) == 2)
    check(all(isinstance(item, Found) for item in found))
    by_id = {item.entry["id"]: item.agent for item in found}
    check(set(by_id) == {"fixture_catalog.a_alias", "fixture_catalog.other"})
    check(by_id["fixture_catalog.a_alias"] is first and by_id["fixture_catalog.other"] is second)
    check(adapter.find(ModuleType("empty")) == ())
    check(all(item.entry["framework"] == "langgraph" and item.entry["interrupts"] is True for item in found))


def case_copy_asyncgen(ctx):
    adapter, graph = ctx.adapter(), ctx.load_project().agent
    from langgraph.pregel import Pregel
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    check(inspect.isasyncgenfunction(adapter.run))
    original = dict(graph.__dict__)
    original_channels, channel_objects = graph.channels, dict(graph.channels)
    copies, savers, streams, operations, databases = [], [], [], set(), set()
    def profile(frame, event, arg):
        receiver = frame.f_locals.get("self")
        name = frame.f_code.co_name
        if (event == "call" and name == "from_conn_string" and
                frame.f_globals.get("__name__") == "langgraph.checkpoint.sqlite.aio"):
            databases.add(frame.f_locals.get("conn_string"))
        if event == "return" and frame.f_code is Pregel.copy.__code__:
            update = frame.f_locals.get("update") or {}
            if receiver is graph and isinstance(update.get("checkpointer"), AsyncSqliteSaver):
                copies.append(arg)
        if event == "call" and isinstance(receiver, AsyncSqliteSaver):
            operations.add(name)
            if frame.f_code is AsyncSqliteSaver.__init__.__code__:
                savers.append(receiver)
        if event == "call" and frame.f_code is Pregel.astream.__code__:
            streams.append((receiver, frame.f_locals.get("stream_mode"),
                            frame.f_locals.get("version"), frame.f_locals.get("durability"),
                            frame.f_locals.get("input"), frame.f_locals.get("config")))

    async def exercise(directory):
        state = thread_state(directory)
        original_state = json.dumps(state, sort_keys=True)
        first = "unit-" + secrets.token_hex(24)
        async def closed_at_final():
            check(bool(savers))
            closed = False
            try:
                await savers[-1].conn.execute("SELECT 1")
            except ValueError:
                closed = True
            check(closed)
        for prompt, count in ((first, 1), ("unit-continue", 2)):
            # Each turn is a new run, as on the platform: a repeated run_id makes LangGraph resume the finished run.
            state = dict(state, runId="unit-run-" + str(count))
            original_state = json.dumps(state, sort_keys=True)
            frames = await collect(adapter, graph, native_input(prompt), state, on_final=closed_at_final)
            final = terminal(frames)
            assert_output(final["output"], first, count, ctx.seam)
            check("save" not in final)
            check(json.dumps(state, sort_keys=True) == original_state)
            check(graph.__dict__ == original)
            check(graph.channels is original_channels and set(graph.channels) == set(channel_objects))
            check(all(graph.channels[key] is channel for key, channel in channel_objects.items()))
        check(len(savers) == 2 and len(copies) == 2)
        check(all(copy is not graph and copy.checkpointer is saver and copy.channels is not original_channels
                  for copy, saver in zip(copies, savers)))
        check({"aget_tuple", "aput", "aput_writes"} <= operations)
        check(bool(streams) and all(stream[0] in copies for stream in streams))
        check(all(stream[1] == ["messages", "updates", "values", "custom"] and stream[2:4] == ("v1", "sync") for stream in streams))
        check(all(stream[4] in (native_input(first), native_input("unit-continue")) for stream in streams))
        check(len(databases) == 1)
        database = Path(next(iter(databases)))
        check(database.is_absolute() and database.parent == Path(directory).resolve())
        check(database.is_file() and not database.is_symlink())
        # The adapter keeps the joined Store beside the checkpoints in a direct caller's dataDir.
        allowed = {name + suffix for name in (database.name, "store.sqlite3") for suffix in ("", "-wal", "-shm", "-journal")}
        check(all(path.name in allowed for path in Path(directory).iterdir()))
        thread_ids = {stream[5]["configurable"]["thread_id"] for stream in streams}
        check(len(thread_ids) == 1 and all(isinstance(value, str) and value for value in thread_ids))
        for saver in savers:
            closed = False
            try:
                await saver.conn.execute("SELECT 1")
            except ValueError:
                closed = True
            check(closed)
    with tempfile.TemporaryDirectory(prefix="p4b-copy-") as directory:
        previous, previous_thread = sys.getprofile(), threading.getprofile()
        try:
            sys.setprofile(profile)
            threading.setprofile(profile)
            asyncio.run(exercise(directory))
        finally:
            sys.setprofile(previous)
            threading.setprofile(previous_thread)


def case_configured_saver(ctx):
    """A graph compiled with its own saver is replaced, never used: it loads, runs on the bridge saver, and the
    user's saver is neither read nor written. checkpointer=False loads and runs too (no persistence promise)."""
    adapter, project = ctx.adapter(), ctx.load_project()
    from langgraph.checkpoint.memory import InMemorySaver
    async def exercise(directory):
        for configured in (False, InMemorySaver()):
            graph = project.agent_builder.compile(checkpointer=configured)
            module = ModuleType("configured_fixture")
            module.agent = graph
            check(bool(adapter.find(module)))
            frames = []
            generator = adapter.run(graph, native_input("configured"), thread_state(directory))
            try:
                async for frame in generator:
                    frames.append(frame)
            finally:
                await generator.aclose()
            terminal(frames, "final")
            check(graph.checkpointer is configured)
            if configured is not False:
                check(list(configured.list(None)) == [])
    with tempfile.TemporaryDirectory(prefix="p4b-configured-") as directory:
        asyncio.run(exercise(directory))


def case_c1(ctx):
    with tempfile.TemporaryDirectory(prefix="p4b-c1-") as directory:
        with RuntimeChild(ctx, Path(directory) / "data") as child:
            catalog(child)
            status, health = child.get("health")
            check(status == 200 and health.get("ready") is True)


def case_c2(ctx):
    seam = ctx.sdk()
    first, other = "restart-" + secrets.token_hex(24), "other-" + secrets.token_hex(24)
    with tempfile.TemporaryDirectory(prefix="p4b-c2-") as directory:
        data = Path(directory) / "data"
        with RuntimeChild(ctx, data) as child:
            catalog(child)
            status, frames = child.run(first, thread="persisted-thread")
            check(status == 200)
            assert_output(terminal(frames)["output"], first, 1, seam)
            old_process = child.process
        check(old_process.poll() is not None)
        # First child has terminated AND been waited. Only the data root crosses.
        with RuntimeChild(ctx, data) as fresh:
            catalog(fresh)
            check(fresh.process is not old_process)
            for prompt, thread, initial, count in (
                ("continue-after-restart", "persisted-thread", first, 2),
                (other, "isolated-thread", other, 1),
                ("third-turn", "persisted-thread", first, 3),
            ):
                status, frames = fresh.run(prompt, thread=thread)
                check(status == 200)
                final = terminal(frames)
                assert_output(final["output"], initial, count, seam)
                check("save" not in final)


def case_c3(ctx):
    prompt = "stream-" + secrets.token_hex(24)
    with tempfile.TemporaryDirectory(prefix="p4b-c3-") as directory:
        with RuntimeChild(ctx, Path(directory) / "data") as child:
            catalog(child)
            status, frames = child.run(prompt)
            check(status == 200)
            final = terminal(frames)
            assert_output(final["output"], prompt, 1, ctx.seam)
            messages = [frame["text"] for frame in frames if frame["kind"] == "message"]
            updates = [frame for frame in frames if frame["kind"] == "update"]
            check(bool(messages) and any(bool(text) for text in messages) and bool(updates))
            check("".join(messages) == ctx.seam.expected_reply(prompt, 1))
            check(all(isinstance(frame.get("node"), str) and bool(frame["node"]) and "data" in frame for frame in updates))
            check(any(frame["node"].split(".")[-1] == "llm_call" for frame in updates))


def case_content(ctx):
    prompt = "private-" + secrets.token_hex(24)
    expected = ctx.sdk().expected_reply(prompt, 1)
    pieces = (prompt, expected, expected[:len(expected) // 2], expected[len(expected) // 2:],
              hashlib.sha256(prompt.encode()).hexdigest())
    with tempfile.TemporaryDirectory(prefix="p4b-content-") as directory:
        with RuntimeChild(ctx, Path(directory) / "data") as child:
            catalog(child)
            status, frames = child.run(prompt, content=False)
            check(status == 200)
            assert_output(terminal(frames)["output"], prompt, 1, ctx.seam)
            check(not any(frame["kind"] == "message" for frame in frames))
            metadata = json.dumps([frame for frame in frames if frame["kind"] in ("update", "custom")])
            check(all(piece not in metadata for piece in pieces))
            # final.output intentionally remains native state; not a redaction claim.


def case_resume_interrupt(ctx):
    with tempfile.TemporaryDirectory(prefix="p4b-resume-") as directory:
        with RuntimeChild(ctx, Path(directory) / "data") as child:
            catalog(child)
            status, frames = child.run("unsupported-resume", resume={"approve": True})
            check(status == 200 and terminal(frames, "error").get("code") == "unsupported_resume")
        adapter = ctx.adapter()
        graph = ctx.load_project().agent_builder.compile(interrupt_before=["llm_call"])
        async def exercise():
            from omega_bridge.registry import validate_frame
            state = thread_state(directory)
            frames = await collect(adapter, graph, native_input("interrupt-probe"), state)
            check(terminal(frames, "interrupt") == {
                "kind": "interrupt", "value": {"breakpoint": "before", "node": "llm_call"}})
            validate_frame(frames[-1])
            state["resume"] = {}
            frames = await collect(adapter, graph, native_input("not-reinjected"), state)
            assert_output(terminal(frames)["output"], "interrupt-probe", 1, ctx.seam)
        asyncio.run(exercise())


def case_error(ctx):
    seam = ctx.sdk()
    with tempfile.TemporaryDirectory(prefix="p4b-error-") as directory:
        with RuntimeChild(ctx, Path(directory) / "data") as child:
            catalog(child)
            status, frames = child.run(seam.ERROR_INPUT)
            check(status == 200)
            error = terminal(frames, "error")
            check(isinstance(error.get("message"), str) and 0 < len(error["message"]) <= 300)
            check("\n" not in error["message"] and "\r" not in error["message"])
            check("code" in error and (error["code"] is None or isinstance(error["code"], str)))
            public = json.dumps(frames)
            check(seam.ERROR_DETAIL not in public and seam.ERROR_INPUT not in public)


CASES = (
    ("P4B-CONTROL-SOURCE", "control", case_source),
    ("P4B-CONTROL-REAL-SDK", "control", case_sdk_control),
    ("P4B-U-METADATA-NO-SDK", "unit", case_metadata),
    ("P4B-U-DISCOVERY-IDENTITY", "unit", case_discovery),
    ("P4B-U-COPY-ASYNCGEN", "unit", case_copy_asyncgen),
    ("P4B-U-CONFIGURED-SAVER-REPLACED", "unit", case_configured_saver),
    ("P4B-C1-REAL-CHILD-CATALOG", "runtime", case_c1),
    ("P4B-C2-RESTART-ISOLATION", "runtime", case_c2),
    ("P4B-C3-MESSAGE-UPDATE-FINAL", "runtime", case_c3),
    ("P4B-CONTENT-LANE-OFF", "runtime", case_content),
    ("P4B-RESUME-AND-NONFINAL-INTERRUPT", "runtime+unit", case_resume_interrupt),
    ("P4B-NEUTRAL-MODEL-ERROR", "runtime", case_error),
)


def proof_bindings(ctx):
    files = ("omega_bridge/bootstrap.py", "omega_bridge/registry.py", "omega_bridge/adapters/langgraph.py")
    return {name: digest(ctx.root / name) if (ctx.root / name).is_file() else None for name in files}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bridge-root", required=True)
    parser.add_argument("--bootstrap", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    ctx, rows, sdk_control_passed = Context(args), [], False
    for case_id, layer, function in CASES:
        try:
            # This runs BEFORE product/dependency checks, independent of layer.
            source_integrity()
            if layer != "control" and function is not case_metadata and not sdk_control_passed:
                raise DependencyFailure("real_sdk_control_required")
            with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                function(ctx)
                source_integrity()
            status, reason = "PASS", "named_assertions_satisfied"
        except SetupFailure:
            status, reason = "SETUP_ERROR", "fixture_integrity_or_child_setup_failed"
        except DependencyFailure:
            status, reason = "DEPENDENCY_ERROR", "pinned_sdk_or_built_p3_unavailable"
        except CatalogFailure:
            status, reason = "RED", "catalog_prerequisite_failed_not_independent_behavior_proof"
        except ProductFailure:
            status, reason = (("SETUP_ERROR", "fixture_control_failed") if layer == "control"
                              else ("RED", "fixed_contract_assertion_failed"))
        except Exception:
            status, reason = "SETUP_ERROR", "fixture_or_unclassified_runtime_failure"
        if function is case_sdk_control:
            sdk_control_passed = status == "PASS"
        rows.append(dict(id=case_id, layer=layer, status=status, reason=reason))
        marker = "✓" if status == "PASS" else "×" if status == "RED" else "!"
        print(f"{marker} {case_id}", flush=True)
    versions = {}
    for name in (*PINS, "aiosqlite", "langsmith", "pydantic"):
        try:
            versions[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            versions[name] = None
    result = dict(
        schema="p4b-langgraph-fixture/1", protocol=PROTOCOL, cases=rows,
        supplied_built_p3_sha256=proof_bindings(ctx), installed_versions=versions,
        seam="only-langchain.chat_models.init_chat_model", import_demo_executes=True,
        claims_scope=["C1 actual Python child catalog", "C2 native checkpoint restart/isolation",
                      "C3 message/update/final bridge frames; values are native state"],
        not_claimed=["Studio", "ordinary CLI", "no-manifest activation", "values mapping", "C4-C8",
                     "cancel", "forget", "r2 consumer", "provider HTTP", "tool calls", "OS sandbox",
                     "redeploy", "production", "durable resume", "import-side-effect-free"],
        all_pass=all(row["status"] == "PASS" for row in rows),
    )
    destination = Path(args.out).resolve()
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    if any(row["status"] in ("SETUP_ERROR", "DEPENDENCY_ERROR") for row in rows):
        return 2
    return 0 if result["all_pass"] else 1


if __name__ == "__main__":
    try:
        exit_code = main()
    except Exception:
        # Last-resort setup failure must not print a traceback or raw exception.
        print("! P4B-FIXTURE-SETUP", flush=True)
        exit_code = 2
    raise SystemExit(exit_code)
