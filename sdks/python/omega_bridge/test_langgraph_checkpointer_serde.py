"""langgraph.json `checkpointer.serde` (pickle_fallback, allowed_json_modules) for Python bridge entries, on SQLite and Postgres.

Run in both modes: plain, and with OMEGA_BRIDGE_TEST_POSTGRES=1 (a throwaway pgserver cluster). Deterministic graph and a real Python
child over HTTP only; checkpoint rows are read back through the saver with the project's serializer (the same one a native
AsyncSqliteSaver / AsyncPostgresSaver would use). No live provider, Studio or serve claim.

A RED fails BY ASSERTION at the base commit, where `serde` is refused outright: the tests assert the behaviour with serde ON (or the
named refusal reason), so a missing module or a refusal is an assertion failure, not a crash.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import importlib
import importlib.util
import json
import os
from pathlib import Path
import pickle
import re
import secrets
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import _pg_reads as P  # noqa: E402

S = None
GRAPHS = {"probe": "./selected.py:probe"}
RESTRICTED = "OMEGA_BRIDGE_SERDE_RESTRICTED"
LC_DICT = {"lc": 2, "type": "constructor", "id": ["boxes", "Trap"], "args": [9]}
LC1_DICT = {"lc": 1, "type": "constructor", "id": ["boxes", "Trap"], "args": [9]}
ALLOWED = [["boxes", "Box"], ["boxes", "Trap"]]

BOXES = '''import os
from pathlib import Path

class Box:
    def __init__(self, x):
        self.x = x
    def __eq__(self, other):
        return isinstance(other, Box) and other.x == self.x
    def __repr__(self):
        return f"Box({self.x})"

def _mark():
    Path(__file__ + ".bomb").write_text("decoded")

class Bomb:
    """A pickled instance runs `_mark` when it is decoded."""
    def __reduce__(self):
        return (_mark, ())

class Trap:
    """Built only by a revival: its constructor leaves a marker file."""
    def __init__(self, *args, **kwargs):
        Path(os.environ.get("TRAP_MARKER", "/nonexistent/marker") if False else __file__ + ".marker").write_text("constructed")
'''
SOURCE_TEXT = '''from typing import Any, TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt
from boxes import Box

class State(TypedDict, total=False):
    n: int
    v: Any
    api: Any
    answer: Any

class Out(TypedDict):
    done: bool

def make(state):
    return {"n": 7, "v": Box(7)}

def ask(state):
    return {"answer": interrupt("question?")}

def finish(state):
    return {"done": True}

builder = StateGraph(State, output_schema=Out)
for name, node in (("make", make), ("ask", ask), ("finish", finish)):
    builder.add_node(name, node)
builder.add_edge(START, "make")
builder.add_edge("make", "ask")
builder.add_edge("ask", "finish")
builder.add_edge("finish", END)
probe = builder.compile()
'''
SOURCE = SOURCE_TEXT
# The same graph without the project-class value: its whole state is JSON, so the child's history rows can show it.
SOURCE_JSON = SOURCE_TEXT.replace('"v": Box(7)', '"v": 7')
# Value (a) that the default serializer cannot store but the wire can show: an integer beyond 64 bits (ormsgpack refuses it).
BIG = 2 ** 70
SOURCE_BIG = SOURCE_TEXT.replace('"v": Box(7)', '"v": 2 ** 70')
SOURCE_BOMB = SOURCE_TEXT.replace('from boxes import Box', 'from boxes import Box, Bomb').replace('"v": Box(7)', '"v": Bomb()')
PLAIN = '''from typing import Any, TypedDict
from langgraph.graph import StateGraph, START, END
from boxes import Box

class State(TypedDict, total=False):
    n: int
    v: Any

def make(state):
    return {"n": 7, "v": Box(7)}

builder = StateGraph(State)
builder.add_node("make", make)
builder.add_edge(START, "make")
builder.add_edge("make", END)
probe = builder.compile()
'''


def config(serde=None, ttl=None, graphs=None):
    checkpointer = {}
    if ttl is not None:
        checkpointer["ttl"] = ttl
    if serde is not None:
        checkpointer["serde"] = serde
    return {"graphs": graphs or GRAPHS, "checkpointer": checkpointer}


def run_body(thread, input=None, resume=None, entry="probe"):
    return {"runId": "serde-" + secrets.token_hex(10), "entryId": entry, "threadId": thread,
            "input": input if input is not None else {}, "previous": None, "history": [], "resume": resume,
            "traceparent": "", "contentLane": True}


def kinds(frames):
    # A refused start answers with a JSON error object, not a frame list: not a stream, so the assertion on the last kind fails.
    return [frame["kind"] for frame in frames] if isinstance(frames, list) else ["not-a-stream"]


def raw(runtime, endpoint, body):
    import http.client
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    try:
        connection.request("POST", "/omega-bridge/v1/" + endpoint, json.dumps(body).encode(),
                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        return response.status, json.loads(response.read(1048577) or b"null")
    finally:
        connection.close()


def history(runtime, thread, entry="probe", snapshot=True):
    """The thread's checkpoint history through the child's own saver (snapshot rows carry the channel values)."""
    return raw(runtime, f"threads/{thread}/history", {"entryId": entry, "limit": 20, **({"snapshot": True} if snapshot else {})})


def values_of(rows):
    """Every channel value of every snapshot row, as plain JSON text (the wire form)."""
    return json.dumps(rows, default=str)


@contextlib.contextmanager
def restricted_child_env(flag=True):
    """The host's restriction flag in the child's start environment (the TypeScript host sets it for hosted and hand-off)."""
    original = S.HARNESS.child_env
    if flag:
        S.HARNESS.child_env = lambda *args: {**original(*args), RESTRICTED: "1"}
    try:
        yield
    finally:
        S.HARNESS.child_env = original


def cases():
    class Serde(S.Assertions):
        def serde_module(self):
            try:
                return importlib.import_module("omega_bridge.checkpointer_serde")
            except ImportError:
                self.fail("omega_bridge.checkpointer_serde is missing: checkpointer.serde is not supported")

        @contextlib.contextmanager
        def started(self, root, data=None):
            """A running child, or an assertion failure when it does not start with this configuration."""
            manager = S.child(root, data)
            try:
                runtime = manager.__enter__()
            except Exception:
                self.fail("the child did not start with this checkpointer configuration")
            try:
                yield runtime
            finally:
                manager.__exit__(None, None, None)

        def native_serde(self, **kwargs):
            from langgraph.checkpoint.serde.jsonplus import JsonPlusSerializer
            return JsonPlusSerializer(**kwargs)

        def project(self, serde=None, source=SOURCE, **extra):
            return S.project(source, config=config(serde, **extra), extras={"boxes.py": BOXES})

        async def read_values(self, root, thread, serde):
            """The thread's newest checkpoint channel values, read through the saver with `serde`."""
            path = root.joinpath(".data", *S.REGISTRY.state_parts({"entryId": "probe", "threadId": thread}), "checkpoints.sqlite3")
            async with P.checkpoint_saver(path, serde=serde) as saver:
                found = await saver.aget_tuple({"configurable": {"thread_id": thread, "checkpoint_ns": ""}})
                return None if found is None else found.checkpoint["channel_values"]

        def read(self, root, thread, serde):
            return asyncio.run(self.read_values(root, thread, serde))

        def sync_boxes(self, root):
            sys.modules.pop("boxes", None)
            sys.path.insert(0, str(root))
            try:
                return importlib.import_module("boxes")
            finally:
                sys.path.remove(str(root))

        def refused_with(self, settings, fragment, restricted=False):
            module = self.serde_module()
            source = 'raise AssertionError("configuration imported before validation")\n' + SOURCE
            with S.project(source, config={"graphs": GRAPHS, **settings}, extras={"boxes.py": BOXES}) as root:
                sys.modules.pop("boxes", None)
                module.capture({RESTRICTED: "1" if restricted else "0"})
                try:
                    with self.assertRaises(ValueError) as caught:
                        S.REGISTRY.discover(root, S.REGISTRY.load_adapters())
                finally:
                    module.capture({RESTRICTED: "0"})
                self.assertNotIn("selected", sys.modules)
            self.assertIn(fragment, str(caught.exception))
            return str(caught.exception)

        def accepted(self, settings, restricted=False, extras=None):
            module = self.serde_module()
            with S.project(SOURCE, config={"graphs": GRAPHS, **settings}, extras={"boxes.py": BOXES, **(extras or {})}) as root:
                sys.modules.pop("boxes", None)
                module.capture({RESTRICTED: "1" if restricted else "0"})
                try:
                    try:
                        catalog = S.REGISTRY.discover(root, S.REGISTRY.load_adapters())
                    except ValueError as error:
                        self.fail(f"checkpointer settings should be accepted: {error}")
                finally:
                    module.capture({RESTRICTED: "0"})
                self.assertEqual(list(catalog), ["probe"])

        # ---- the seven REDs ----
        def test_serde_pickle_fallback_roundtrip(self):
            serde = {"pickle_fallback": True}
            with self.project(serde) as root, self.started(root) as runtime:
                status, frames = runtime.request("POST", "runs", run_body("t1"))
                self.assertEqual(status, 200)
                self.assertEqual(kinds(frames)[-1], "interrupt", kinds(frames))
                boxes = self.sync_boxes(root)
                native = self.native_serde(pickle_fallback=True)
                self.assertEqual(self.read(root, "t1", native)["v"], boxes.Box(7))

        def test_serde_reads_after_restart(self):
            serde = {"pickle_fallback": True}
            with self.project(serde, source=SOURCE_BIG) as root:
                with self.started(root) as runtime:
                    self.assertEqual(kinds(runtime.request("POST", "runs", run_body("t2"))[1])[-1], "interrupt")
                with self.started(root) as runtime:
                    status, rows = history(runtime, "t2")
                    self.assertEqual(status, 200, rows)
                    self.assertIn(str(BIG), values_of(rows))
                    status, frames = runtime.request("POST", "runs", run_body("t2", resume="go"))
                    self.assertEqual((status, kinds(frames)[-1]), (200, "final"), frames)
                    status, copied = raw(runtime, "threads/t2/copy", {"entryId": "probe", "targetThreadId": "t2-copy"})
                    self.assertEqual(status, 200, copied)
                    status, rows = history(runtime, "t2-copy")
                    self.assertEqual(status, 200, rows)
                    self.assertIn(str(BIG), values_of(rows))
                native = self.native_serde(pickle_fallback=True)
                self.assertEqual(self.read(root, "t2", native)["v"], BIG)

        def test_serde_allowed_json_modules(self):
            # At langgraph-checkpoint 4.3.1 the list gates only json-typed constructor rows, which the saver does not write:
            # accepted, the run completes and the built serializer decodes exactly as the native one with the same kwargs.
            serde = {"allowed_json_modules": [["boxes", "Box"]]}
            module = self.serde_module()
            self.accepted({"checkpointer": {"serde": serde}})
            payload = json.dumps({"lc": 2, "type": "constructor", "id": ["boxes", "Box"], "args": [7]}).encode()
            with self.project(serde) as root:
                module.capture({RESTRICTED: "0"})
                module.configure(serde, root)
                built = module.serde()
                module.configure(None, root, present=False)
                sys.path.insert(0, str(root))
                try:
                    sys.modules.pop("boxes", None)
                    native = self.native_serde(allowed_json_modules=[("boxes", "Box")]).loads_typed(("json", payload))
                    self.assertEqual(built.loads_typed(("json", payload)), native)
                    self.assertEqual(type(native).__name__, "Box")
                finally:
                    sys.path.remove(str(root))
                    sys.modules.pop("boxes", None)
            with self.project(serde, source=SOURCE_JSON) as root, self.started(root) as runtime:
                status, frames = runtime.request("POST", "runs", run_body("t3"))
                self.assertEqual((status, kinds(frames)[-1]), (200, "interrupt"), frames)

        def test_serde_with_ttl(self):
            ttl = {"default_ttl": 60}
            self.accepted({"checkpointer": {"ttl": ttl, "serde": {"allowed_json_modules": None}}})
            self.accepted({"checkpointer": {"ttl": ttl, "serde": {"pickle_fallback": False}}})
            self.refused_with({"checkpointer": {"ttl": {"default_ttl": 0}, "serde": {"pickle_fallback": True}}}, "default_ttl")
            self.refused_with({"checkpointer": {"ttl": ttl, "serde": {"pickle_fallback": "yes"}}}, "pickle_fallback")

        # ---- guards ----
        def refused_before_import(self, settings):
            source = 'raise AssertionError("configuration imported before validation")\n' + SOURCE
            with S.project(source, config={"graphs": GRAPHS, **settings}, extras={"boxes.py": BOXES}) as root:
                with self.assertRaises(ValueError):
                    S.REGISTRY.discover(root, S.REGISTRY.load_adapters())
                self.assertNotIn("selected", sys.modules)

        def test_serde_refused_forms(self):
            for settings in ({}, {"x": 1}, {"pickle_fallback": "yes"}, {"allowed_json_modules": [["a"]]}, {"allowed_json_modules": [[1, 2]]},
                             {"allowed_json_modules": "all"}):
                self.refused_before_import({"checkpointer": {"serde": settings}})

        def test_serde_absent_unchanged(self):
            # No serde key: the value the default serializer cannot encode is refused as at the base commit.
            with S.project(PLAIN, config={"graphs": GRAPHS}, extras={"boxes.py": BOXES}) as root, self.started(root) as runtime:
                status, frames = runtime.request("POST", "runs", run_body("t4"))
                self.assertEqual(status, 200)
                self.assertEqual(kinds(frames)[-1], "error", kinds(frames))
            with S.project(PLAIN, config={"graphs": GRAPHS, "checkpointer": {"ttl": {"default_ttl": 5}}}, extras={"boxes.py": BOXES}) as root, self.started(root) as runtime:
                self.assertEqual(kinds(runtime.request("POST", "runs", run_body("t4"))[1])[-1], "error")

        # ---- fi-security ----
        def api_run(self, serde, api_value, via):
            with self.project(serde, source=SOURCE_BIG) as root:
                marker = root / "boxes.py.marker"
                with self.started(root) as runtime:
                    if via == "input":
                        status, frames = runtime.request("POST", "runs", run_body("api", input={"api": api_value}))
                        self.assertEqual((status, kinds(frames)[-1]), (200, "interrupt"), frames)
                    elif via == "resume":
                        runtime.request("POST", "runs", run_body("api"))
                        status, frames = runtime.request("POST", "runs", run_body("api", resume=api_value))
                        self.assertEqual((status, kinds(frames)[-1]), (200, "final"), frames)
                    else:
                        runtime.request("POST", "runs", run_body("api"))
                        status, frames = runtime.request("POST", "runs", run_body("api", resume={"__omega_command__": {"resume": "go", "update": {"api": api_value}}}))
                        self.assertEqual((status, kinds(frames)[-1]), (200, "final"), frames)
                    status, rows = history(runtime, "api")
                    self.assertEqual(status, 200, rows)
                    wire = json.loads(values_of(rows))
                with self.started(root) as runtime:
                    status, again = history(runtime, "api")
                    self.assertEqual(status, 200, again)
                    reloaded = json.loads(values_of(again))
                values = self.read(root, "api", self.native_serde(pickle_fallback=True, allowed_json_modules=[tuple(item) for item in ALLOWED]))
                return wire, reloaded, values, marker

        def test_serde_api_lc_dict_stays_data(self):
            serde = {"pickle_fallback": True, "allowed_json_modules": ALLOWED}
            for via, field in (("input", "api"), ("resume", "answer"), ("update", "api")):
                for shape in (LC_DICT, LC1_DICT):
                    wire, reloaded, values, marker = self.api_run(serde, shape, via)
                    self.assertEqual(values[field], shape, (via, shape))
                    self.assertIn(json.dumps(shape["id"]), json.dumps(wire), (via, "history"))
                    self.assertEqual(json.dumps(wire, sort_keys=True), json.dumps(reloaded, sort_keys=True))
                    self.assertFalse(marker.exists(), f"{via}: a constructor named by API data was called")

        def test_serde_api_pickle_payload_stays_data(self):
            class Evil:
                def __reduce__(self):
                    return (open, (str(Path("EVIL_MARKER")), "w"))
            serde = {"pickle_fallback": True, "allowed_json_modules": ALLOWED}
            for via, field in (("input", "api"), ("resume", "answer"), ("update", "api")):
                with tempfile.TemporaryDirectory(prefix="evil-") as directory:
                    marker = Path(directory) / "marker"
                    class Planted:
                        def __reduce__(self):
                            return (Path(marker).write_text, ("loaded",))
                    payload = pickle.dumps(Planted(), protocol=0).decode("ascii")  # protocol 0 is text: no NUL byte, which Postgres refuses in a string
                    wire, reloaded, values, _ = self.api_run(serde, payload, via)
                    self.assertEqual(values[field], payload, via)
                    self.assertFalse(marker.exists(), f"{via}: a pickle payload sent as data was loaded")

        def test_serde_api_data_via_seed_and_continue_stays_data(self):
            # API data reaches the checkpoint through a thread seed and through the state-edit `continue` form too. Each
            # reads back as the same plain data, with no constructor call and no marker.
            serde = {"pickle_fallback": True, "allowed_json_modules": ALLOWED}
            for shape in (LC_DICT, LC1_DICT):
                with self.project(serde, source=SOURCE_BIG) as root:
                    marker = root / "boxes.py.marker"
                    with self.started(root) as runtime:
                        status, reply = raw(runtime, "threads/seeded/seed", {"entryId": "probe", "supersteps": [
                            {"updates": [{"values": {"api": shape}, "as_node": "make"}]}]})
                        self.assertEqual(status, 200, reply)
                        status, rows = history(runtime, "seeded")
                        self.assertEqual(status, 200, rows)
                        self.assertIn(json.dumps(shape["id"]), values_of(rows), "seed")
                        # The continue form: a completed thread, an edit at its last checkpoint that continues.
                        runtime.request("POST", "runs", run_body("cont"))
                        status, frames = runtime.request("POST", "runs", run_body("cont", resume="go"))
                        self.assertEqual((status, kinds(frames)[-1]), (200, "final"), frames)
                        status, rows = history(runtime, "cont")
                        found = re.search(r'"checkpoint_id": "([^"]+)"', values_of(rows))  # newest snapshot first
                        self.assertIsNotNone(found, rows)
                        head = found.group(1)
                        status, frames = runtime.request("POST", "runs", run_body("cont", resume={"__omega_command__": {
                            "update": {"api": shape}, "as_node": "make", "checkpoint_id": head, "continue": True}}))
                        self.assertEqual(status, 200, frames)
                        status, rows = history(runtime, "cont")
                        self.assertIn(json.dumps(shape["id"]), values_of(rows), "continue")
                    read = self.native_serde(pickle_fallback=True, allowed_json_modules=[tuple(item) for item in ALLOWED])
                    self.assertEqual(self.read(root, "seeded", read)["api"], shape)
                    self.assertEqual(self.read(root, "cont", read)["api"], shape)
                    self.assertFalse(marker.exists(), "a constructor named by API data was called")

        def test_serde_api_data_via_thread_copy_stays_data(self):
            # Data copied from an API-seeded thread reads back as the same plain data in the copy, with no constructor
            # call and no marker.
            serde = {"pickle_fallback": True, "allowed_json_modules": ALLOWED}
            for shape in (LC_DICT, LC1_DICT):
                with self.project(serde, source=SOURCE_BIG) as root:
                    marker = root / "boxes.py.marker"
                    with self.started(root) as runtime:
                        status, reply = raw(runtime, "threads/seeded/seed", {"entryId": "probe", "supersteps": [
                            {"updates": [{"values": {"api": shape}, "as_node": "make"}]}]})
                        self.assertEqual(status, 200, reply)
                        status, copied = raw(runtime, "threads/seeded/copy", {"entryId": "probe", "targetThreadId": "seeded-copy"})
                        self.assertEqual(status, 200, copied)
                        status, rows = history(runtime, "seeded-copy")
                        self.assertEqual(status, 200, rows)
                        self.assertIn(json.dumps(shape["id"]), values_of(rows), "copy")
                    read = self.native_serde(pickle_fallback=True, allowed_json_modules=[tuple(item) for item in ALLOWED])
                    self.assertEqual(self.read(root, "seeded", read)["api"], shape)
                    self.assertEqual(self.read(root, "seeded-copy", read)["api"], shape)
                    self.assertFalse(marker.exists(), "a constructor named by API data was called")

        def test_serde_pickle_refused_hosted(self):
            self.refused_with({"checkpointer": {"serde": {"pickle_fallback": True}}}, "pickle_fallback", restricted=True)
            self.accepted({"checkpointer": {"serde": {"pickle_fallback": False}}}, restricted=True)
            self.accepted({"checkpointer": {"serde": {"pickle_fallback": True}}}, restricted=False)

        def test_serde_pickle_refused_layout_h(self):
            # The host passes the flag to a child that runs under its own identity; the child refuses before any project import:
            # the one refusal of the whole catalog, with the project's marker absent, in the registry's words, which name the key and echo no value.
            with restricted_child_env():
                with self.project({"pickle_fallback": True}) as root:
                    with S.child(root) as runtime:
                        status, described = runtime.get("describe")
                    self.assertEqual(status, 200)
                    self.assertEqual(described["entries"], [{
                        "id": "discovery-error", "label": "Adapter discovery failed", "framework": None, "state": "replay", "streams": [],
                        "interrupts": False, "requiredEnv": [],
                        "loadError": {"code": "discovery_failed", "message": described["entries"][0]["loadError"]["message"], "hint": None}}])
                    self.assertIn("refused in a hosted deployment", described["entries"][0]["loadError"]["message"])
                    self.assertFalse((root / "boxes.py.marker").exists())
            message = self.refused_with({"checkpointer": {"serde": {"pickle_fallback": True}}}, "pickle_fallback", restricted=True)
            self.assertIn("refused in a hosted deployment", message)
            with restricted_child_env(False):
                with self.project({"pickle_fallback": True}) as root, self.started(root) as runtime:
                    self.assertEqual(kinds(runtime.request("POST", "runs", run_body("lh"))[1])[-1], "interrupt")

        def test_serde_modules_refused(self):
            for modules in (True, [["*", "X"]], [["pkg.", "X"]], [["", "X"]], [["pkg", ""]], [["boxes", "*"]]):
                self.refused_with({"checkpointer": {"serde": {"allowed_json_modules": modules}}}, "allowed_json_modules")
            for root_name in ("os", "posix", "nt", "sys", "subprocess", "builtins", "importlib", "pickle", "marshal", "shelve", "ctypes",
                              "runpy", "code", "codeop", "pty", "socket", "shutil", "multiprocessing", "concurrent"):
                self.refused_with({"checkpointer": {"serde": {"allowed_json_modules": [[root_name, "X"]]}}}, "always refused")

        def test_serde_modules_dotted_child_refused(self):
            for entry in (["os.path", "X"], ["importlib.util", "X"], ["pickle._Unpickler", "X"], ["langgraph.pregel.anything", "X"],
                          ["langgraph", "pregel", "anything"], ["langchain_core", "runnables", "base", "Runnable"],
                          ["langchain_experimental", "x", "Y"], ["os", "path", "join"]):
                self.refused_with({"checkpointer": {"serde": {"allowed_json_modules": [entry]}}}, "always refused")
            self.accepted({"checkpointer": {"serde": {"allowed_json_modules": [["langgraph", "types", "Command"]]}}})

        def test_serde_modules_restricted_to_the_project_folder(self):
            outside = {"checkpointer": {"serde": {"allowed_json_modules": [["json", "JSONDecoder"]]}}}
            self.accepted(outside, restricted=False)
            self.refused_with(outside, "shadows a standard-library or imported module", restricted=True)
            inside = {"checkpointer": {"serde": {"allowed_json_modules": [["boxes", "Box"]]}}}
            self.accepted(inside, restricted=True)
            self.refused_with({"checkpointer": {"serde": {"allowed_json_modules": [["missing_pkg", "Box"]]}}}, "inside the project folder", restricted=True)

        def test_serde_flag_absent_fails_closed(self):
            """SERDE-FLAG-ABSENT-FAILS-CLOSED: a child started without the host's flag refuses at capture, with the specific refusal."""
            module = self.serde_module()
            for environ in ({}, {RESTRICTED: ""}, {RESTRICTED: "true"}, {RESTRICTED: "2"}, {RESTRICTED: " 1"}):
                with self.assertRaises(RuntimeError, msg=repr(environ)) as caught:
                    module.capture(dict(environ))
                self.assertEqual(str(caught.exception), "checkpointer.serde restriction flag is missing or invalid")
            module.capture({RESTRICTED: "0"})
            self.assertFalse(module.restricted())
            module.capture({RESTRICTED: "1"})
            self.assertTrue(module.restricted())
            module.capture({RESTRICTED: "0"})
            # A real child started without it does not start at all (capture runs in the bootstrap, outside discovery).
            original = S.HARNESS.child_env
            S.HARNESS.child_env = lambda *args: {key: value for key, value in original(*args).items() if key != RESTRICTED}
            try:
                with self.project({"pickle_fallback": False}) as root:
                    with self.assertRaises(S.HARNESS.SetupFailure):
                        with S.child(root):
                            pass
            finally:
                S.HARNESS.child_env = original

        def test_serde_stdlib_shadow_refused(self):
            """SERDE-STDLIB-SHADOW-REFUSED: under the restricted rules a project-folder module that shadows a standard-library name is refused."""
            module = self.serde_module()
            unrefused = []
            for name in ("json", "codecs", "io", "_posixsubprocess", "string", "JSON"):
                modules = {"checkpointer": {"serde": {"allowed_json_modules": [[name, "Thing"]]}}}
                with S.project(SOURCE, config={"graphs": GRAPHS, **modules}, extras={"boxes.py": BOXES, name + ".py": "class Thing:\n    pass\n"}) as root:
                    sys.modules.pop("boxes", None)
                    module.capture({RESTRICTED: "1"})
                    try:
                        S.REGISTRY.discover(root, S.REGISTRY.load_adapters())
                        unrefused.append(name)
                    except ValueError:
                        pass
                    finally:
                        module.capture({RESTRICTED: "0"})
            self.assertEqual(unrefused, [], "shadowing names accepted under the restricted rules")
            # The same file under another name is a project module, accepted: the refusal is about the shadowed name.
            self.accepted({"checkpointer": {"serde": {"allowed_json_modules": [["boxes", "Box"]]}}}, restricted=True)

        def test_serde_extra_roots_refused(self):
            """SERDE-EXTRA-ROOTS-REFUSED: each added always-refused root, and one dotted child of each, is refused."""
            roots = ("pdb", "bdb", "timeit", "cProfile", "profile", "pydoc", "_posixsubprocess", "io", "_io", "codecs", "posixpath", "ntpath",
                     "tempfile", "glob", "webbrowser", "ensurepip", "venv", "site", "asyncio", "threading", "_ctypes", "imp", "zipimport",
                     "pkgutil", "_pickle", "copyreg", "dbm", "operator", "functools", "types", "inspect", "gc", "signal", "select",
                     "selectors", "ssl", "http", "urllib", "ftplib", "smtplib", "xmlrpc", "linecache", "sysconfig", "distutils",
                     "setuptools", "pip")
            module = self.serde_module()
            unrefused = []
            for name in roots:
                for entry in ([name, "X"], [name + ".child", "X"]):
                    with S.project(SOURCE, config={"graphs": GRAPHS, "checkpointer": {"serde": {"allowed_json_modules": [entry]}}}, extras={"boxes.py": BOXES}) as root:
                        module.capture({RESTRICTED: "0"})
                        try:
                            S.REGISTRY.discover(root, S.REGISTRY.load_adapters())
                            unrefused.append(entry[0])
                        except ValueError as error:
                            if "always refused" not in str(error):
                                unrefused.append(entry[0] + ": " + str(error))
            self.assertEqual(unrefused, [], "added roots accepted")

        def test_serde_null_refused(self):
            """SERDE-NULL-REFUSED: `"serde": null` is refused by name, as Studio refuses it."""
            self.refused_with({"checkpointer": {"serde": None}}, "checkpointer.serde")

        def test_serde_pickle_row_refused_under_restricted(self):
            """SERDE-PICKLE-ROW-REFUSED-UNDER-RESTRICTED: a pickle-typed row written single-tenant is refused, not decoded, under the restricted rules."""
            with self.project({"pickle_fallback": True}, source=SOURCE_BOMB) as root:
                marker = root / "boxes.py.bomb"
                with self.started(root) as runtime:
                    self.assertEqual(kinds(runtime.request("POST", "runs", run_body("rows"))[1])[-1], "interrupt")
                # Positive control: single-tenant, the pause's own read decodes the row (the marker is written).
                self.assertTrue(marker.exists(), "the single-tenant read did not decode the pickle row")
                marker.unlink()
                (root / "langgraph.json").write_text(json.dumps({"graphs": GRAPHS, "checkpointer": {"serde": {"pickle_fallback": False}}}), encoding="utf-8")
                with restricted_child_env(), self.started(root) as runtime:
                    status, frames = runtime.request("POST", "runs", run_body("rows", resume="go"))
                    self.assertEqual(status, 200)
                    self.assertNotEqual(kinds(frames)[-1], "final", frames)
                    status, rows = history(runtime, "rows")
                    self.assertNotIn("decoded", json.dumps(rows, default=str))
                self.assertFalse(marker.exists(), "a pickle row was decoded under the restricted rules")

        def test_serde_restricted_bigint_with_pickle_fallback_refused(self):
            """SERDE-API-BIGINT-RESTRICTED-REFUSED: under the restricted rules a project with pickle_fallback is refused at load, so an API int beyond 64 bits is not pickled."""
            with self.project({"pickle_fallback": True}, source=SOURCE_BIG) as root:
                with restricted_child_env():
                    with S.child(root) as runtime:
                        status, described = runtime.get("describe")
                        self.assertEqual(status, 200)
                        self.assertEqual(described["entries"][0]["id"], "discovery-error")
                        status, frames = runtime.request("POST", "runs", run_body("big", input={"api": BIG}))
                        self.assertNotEqual(kinds(frames)[-1], "final", frames)
                self.assertEqual(list(root.glob(".data/**/checkpoints.sqlite3")) and [p for p in root.glob(".data/**/checkpoints.sqlite3") if p.stat().st_size > 0 and b"1180591620717411303424" in p.read_bytes()], [])

        def test_serde_no_cross_deployment_rows(self):
            serde = {"pickle_fallback": True}
            with self.project(serde, source=SOURCE_BIG) as root:
                first, second = root / ".data-a", root / ".data-b"
                with self.started(root, first) as runtime:
                    self.assertEqual(kinds(runtime.request("POST", "runs", run_body("shared"))[1])[-1], "interrupt")
                with self.started(root, second) as runtime:
                    status, rows = history(runtime, "shared")
                    self.assertEqual(status, 200, rows)
                    self.assertNotIn('"n": 7', values_of(rows))
                    status, frames = runtime.request("POST", "runs", run_body("shared", resume="b"))
                    self.assertNotEqual(kinds(frames)[-1], "final", "deployment B resumed deployment A's pause")
                with self.started(root, first) as runtime:
                    status, rows = history(runtime, "shared")
                    self.assertIn('"n": 7', values_of(rows))
                if P.is_pg():
                    # Two deployments' schemas: a raw SELECT by one deployment's own role on the other's table is refused
                    # by the database itself (SQLSTATE 42501), not by the adapter.
                    import psycopg
                    uri_a, schema_a = P.target(first)
                    uri_b, schema_b = P.target(second)
                    self.assertNotEqual(schema_a, schema_b)
                    with psycopg.connect(uri_a, autocommit=True) as connection:
                        connection.execute(f'SELECT count(*) FROM "{schema_a}".checkpoints')
                        with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                            connection.execute(f'SELECT count(*) FROM "{schema_b}".checkpoints')
                    with psycopg.connect(uri_b, autocommit=True) as connection:
                        with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                            connection.execute(f'SELECT count(*) FROM "{schema_a}".checkpoints')
                else:
                    # SQLite: each deployment has its own data directory and database file; no file is shared.
                    files_a = {p.relative_to(first) for p in first.rglob("checkpoints.sqlite3")}
                    files_b = {p.relative_to(second) for p in second.rglob("checkpoints.sqlite3")}
                    self.assertTrue(files_a and files_b)
                    for relative in files_a & files_b:
                        self.assertNotEqual((first / relative).stat().st_ino, (second / relative).stat().st_ino)
                        self.assertFalse((first / relative).is_symlink() or (second / relative).is_symlink())
                    self.assertTrue(first.resolve() != second.resolve() and not first.resolve().is_relative_to(second.resolve()))

        def test_serde_templates_off(self):
            roots = [path for name in ("templates", "examples", "scaffolds", "packages", "sdks/python/omega_bridge/fixtures") for path in [HERE.parents[2] / name] if path.exists()]
            offenders = []
            for top in roots:
                for found in top.rglob("langgraph.json"):
                    if "node_modules" in found.parts:
                        continue
                    try:
                        document = json.loads(found.read_text())
                    except ValueError:
                        continue
                    checkpointer = document.get("checkpointer") if isinstance(document, dict) else None
                    if isinstance(checkpointer, dict) and "serde" in checkpointer:
                        offenders.append(str(found))
            self.assertEqual(offenders, [])

    return (Serde,)


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    spec = importlib.util.spec_from_file_location("_serde_selection", HERE / "test_langgraph_selection.py")
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    classes = cases()
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    class Result(S.Result):
        # Assertion payloads stay out of the report unless OMEGA_SERDE_DEBUG names a file for them (a local debugging aid).
        def addFailure(self, test, error):
            super().addFailure(test, error)
            self.debug(test, error)

        def addError(self, test, error):
            super().addError(test, error)
            self.debug(test, error)

        def debug(self, test, error):
            if os.environ.get("OMEGA_SERDE_DEBUG"):
                import traceback
                with open(os.environ["OMEGA_SERDE_DEBUG"], "a") as sink:
                    sink.write(test._testMethodName + ": " + "".join(traceback.format_exception(*error))[-1500:] + "\n")

    result = Result()
    workspace = HERE.parents[2] / ".omega" / "langgraph-checkpointer-serde"
    workspace.mkdir(parents=True, exist_ok=True)
    old_tempdir = tempfile.tempdir
    with tempfile.TemporaryDirectory(prefix="suite-", dir=workspace) as directory:
        tempfile.tempdir = directory
        try:
            with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                try:
                    S.preflight(args)
                    P.bind(S)
                except Exception:
                    for cls, name in selected:
                        result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
                else:
                    for cls, name in selected:
                        cls(name).run(result)
        finally:
            tempfile.tempdir = old_tempdir
    for row in result.rows:
        print(row["status"] + " " + row["id"] + ("" if row["status"] == "PASS" else " :: " + str(row.get("detail", ""))[:300]), flush=True)
    Path(args.out).resolve().write_text(json.dumps({"schema": "langgraph-checkpointer-serde-tests/1", "cases": result.rows}, indent=2) + "\n", encoding="utf-8")
    return 2 if any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if all(row["status"] == "PASS" for row in result.rows) else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR checkpointer_serde_fixture", flush=True)
        raise SystemExit(2)
