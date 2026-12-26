"""Explicit JSON callables and trusted async adapters over omega-bridge/1."""
import asyncio
import hmac
import importlib
import inspect
import json
import os
import re
import select
import socket
import sys
from contextlib import AsyncExitStack, nullcontext
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Condition, Event, Lock
from time import monotonic, time as wall_time
from urllib.parse import parse_qs, unquote

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from omega_bridge._parent_watch import watch_parent
watch_parent()
from omega_bridge._orjson_compat import ensure_orjson
ensure_orjson()
from omega_bridge.store_migrate import migrate as migrate_legacy_stores, project_store
from omega_bridge._load_errors import LoadRefused, asked_for, load_error
from omega_bridge.registry import (ContractError, ThreadCopySourceEmpty, UnsafeThreadPath, keep_pause_as_thread, kept_pause_expired, checkpoint_rollback, copy_thread, discover, erase_deployment, forget_thread, json_value,
                                   load_adapters, recover_checkpoint_rollbacks, state_parts, supports_native_replay, supports_pending_interrupts, supports_thread_copy, supports_thread_fork, ThreadForkRefused,
                                   supports_state_edit_continue,
                                   thread_scope, thread_state, content_free_native, valid_checkpoint_namespace, valid_replay_namespace, valid_configurable, valid_recursion_limit, validate_frame, with_own_environment,
                                   _WireNumber, _compact_json_size)

from omega_bridge._secret_text import hide_secrets, hide_sent

PROTOCOL = "omega-bridge/1"


def bridge_env(name):
    """An OMEGA_BRIDGE_* name set to "" is unset: the same KeyError an absent name raises."""
    value = os.environ.get(name)
    if not value:
        raise KeyError(name)
    return value


PORT = int(bridge_env("OMEGA_BRIDGE_PORT"))
TOKEN = bridge_env("OMEGA_BRIDGE_TOKEN")
if bridge_env("OMEGA_BRIDGE_PROTOCOL") != PROTOCOL or not TOKEN:
    raise RuntimeError("Invalid bridge connection")
os.umask(0o077)  # Every file the child creates, the Store and its sidecars included, is owner-only.
os.makedirs(bridge_env("OMEGA_BRIDGE_DATA"), mode=0o700, exist_ok=True)
DATA_ROOT = Path(bridge_env("OMEGA_BRIDGE_DATA")).resolve()


def acquire_data_owner():
    # Hold an OS lock for the child's lifetime, before recovery or project imports: process-local thread
    # reservations are safe only when one child owns this native data directory. POSIX locks the directory
    # itself, so owning it adds no file (a refused request still leaves the directory empty). msvcrt cannot
    # lock a directory handle, so Windows locks a marker file inside it that must never be unlinked.
    refused = "bridge_data_already_owned: stop the other bridge child before opening this data directory"
    if os.name == "nt":
        import msvcrt
        owner = (DATA_ROOT / ".owner.lock").open("a+b")
        try:
            if owner.seek(0, os.SEEK_END) == 0:
                owner.write(b"\0")
                owner.flush()
            owner.seek(0)
            msvcrt.locking(owner.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            owner.close()
            raise RuntimeError(refused) from None
        return owner
    import fcntl
    owner = os.open(DATA_ROOT, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))  # Not inherited by subprocesses.
    try:
        fcntl.flock(owner, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(owner)
        raise RuntimeError(refused) from None
    return owner


DATA_OWNER = acquire_data_owner()
PROJECT_ROOT = Path.cwd().resolve()
from omega_bridge import persistence
from omega_bridge import store_filter
persistence.configure(os.environ, DATA_ROOT)  # the database URI is the process's own: read once, then hidden
# `omega dev --debug-port <n> [--wait-for-client]`: read before the scrub below deletes every OMEGA_* name.
DEBUG_PORT = os.environ.get("OMEGA_BRIDGE_DEBUG_PORT") or None  # "" is no debug port
DEBUG_WAIT = os.environ.get("OMEGA_BRIDGE_DEBUG_WAIT") == "1"


def start_debugger(port_text, wait):
    # Loopback only (native `langgraph dev` binds every interface; this deviates on purpose). Runs before any project
    # import. debugpy is imported only when the flag was given, so without it nothing listens and it is never loaded.
    def refuse(message):
        sys.stderr.write(message + "\n")
        sys.stderr.flush()
        os._exit(1)
    if not port_text.isdigit() or not 1 <= int(port_text) <= 65535:
        refuse("--debug-port takes a port from 1 to 65535")
    try:
        import debugpy
    except ImportError:
        refuse("--debug-port needs debugpy in the project's Python environment (pip install debugpy)")
    port = int(port_text)
    try:
        debugpy.listen(("127.0.0.1", port))
    except Exception:
        refuse(f"--debug-port could not listen on 127.0.0.1:{port} (is the port in use?)")
    sys.stderr.write(f"Python debugger listening on 127.0.0.1:{port}" + ("; waiting for a client to attach" if wait else "") + "\n")
    sys.stderr.flush()
    if wait:
        debugpy.wait_for_client()


for name in list(os.environ):
    if name.upper().startswith(("PYTHON", "FI_", "OMEGA_")) and name != "OMEGA_BRIDGE_DATA":
        del os.environ[name]
if DEBUG_PORT is not None:
    start_debugger(DEBUG_PORT, DEBUG_WAIT)
# Finish interrupted restoration before discovery, health, history or any admission.
# Failure is fail-closed: never serve a database/continuation-marker mixture.
recover_checkpoint_rollbacks(DATA_ROOT)
# Copy-only merge of per-entry Store files into the project Store, before any admission.
migrate_legacy_stores(DATA_ROOT)
explicit = len(sys.argv) > 1
entry = {"id": "agent" if explicit else "discovery-error",
         "label": sys.argv[1] if explicit else "Adapter discovery failed", "framework": None,
         "state": "replay", "streams": [], "interrupts": False, "requiredEnv": []}
catalog = {entry["id"]: (entry, None, None)}
try:
    adapters = load_adapters() if not explicit else []
    sys.path.insert(0, str(PROJECT_ROOT))
    if explicit:
        module, export = sys.argv[1].split(":")
        invoke = getattr(importlib.import_module(module), export)
        if not callable(invoke):
            raise TypeError("Export is not callable")
    else:
        catalog = discover(PROJECT_ROOT, adapters)
        for entry_id, (selected, adapter, agent) in catalog.items():
            if "loadError" not in selected and hasattr(adapter, "own_store_notice"):
                adapter.own_store_notice(entry_id, agent)
except (Exception, SystemExit) as error:
    if explicit:
        entry["loadError"] = {"code": "module_failed", "message": "Callable import failed",
                              "hint": "Check the module and exported callable in the project."}
    elif isinstance(error, ContractError):
        entry["loadError"] = {"code": "discovery_failed", "message": "Adapter discovery failed", "hint": None}
    else:
        entry["loadError"] = (error, None)

CONTROL = Lock()
from omega_bridge._event_loop import run_on_bridge_loop as _run_on_bridge_loop
ADMISSION = Condition(CONTROL)
ACTIVE = {}
# Native state is entry-scoped even when catalog aliases use the same session ID.
# All thread-operation reservations use (entryId, threadId), like active owners.
FORGETTING = set()
COPYING = set()
CHECKPOINT_OPERATIONS = set()
# Threads a read-only snapshot/history read holds (thread -> open reads). A read never makes run admission refuse the
# thread; it only keeps FORGET, COPY, seed and checkpoint-writing operations from starting under it.
READING = {}
# Per-entry/thread FIFO admission, in-memory only; no durable/disconnected job queue.
# An `enqueue` request waits as long as its client stays connected and a predecessor is still running,
# up to ENQUEUE_LIMIT waiters on one thread. ENQUEUE_WAIT_SECONDS bounds only the interrupt/rollback
# hand-off to a cancelled owner. ENQUEUE_POLL_SECONDS is how often a waiter looks for a closed client.
ENQUEUE_LIMIT = 64
ENQUEUE_WAIT_SECONDS = 30
ENQUEUE_POLL_SECONDS = 0.5
STORE_SEARCH_SECONDS = 5  # Below the Store client's default 30-second timeout.


def inject_cancel(run_id, record):
    with CONTROL:
        if (ACTIVE.get(run_id) is record and record["phase"] == "running"
                and record["requested"] and not record["injected"]):
            record["injected"] = True
            record["task"].cancel()


def request_cancel(run_id, record):
    # Caller holds CONTROL; inject only on the owning loop, never during cleanup.
    record["requested"] = True
    ADMISSION.notify_all()  # Wake waiting admissions without opening an SDK scope.
    if record["phase"] == "running" and not record["injected"]:
        record["loop"].call_soon_threadsafe(inject_cancel, run_id, record)


def state_edit_continue(body):
    resume = body.get("resume")
    fields = resume.get("__omega_command__") if isinstance(resume, dict) else None
    # Recognize even malformed variants, so they cannot preempt a busy thread or
    # fall through to an ordinary resume on an entry lacking the capability.
    return isinstance(fields, dict) and "continue" in fields


def valid_interrupt_nodes(value):
    # Per-run LangGraph breakpoints: "*" or distinct node names; the adapter checks them against the graph.
    return value == "*" or (isinstance(value, list) and 1 <= len(value) <= 256 and len(set(map(repr, value))) == len(value)
                            and all(isinstance(name, str) and 0 < len(name) <= 120 for name in value))


def valid_passthrough_context(value, request_json=None):
    """Context for a LangGraph graph that declares no context_schema: the host passes it through uninterpreted, under
    configurable's own checks (a JSON object, no reserved keys, 64 KiB of compact UTF-8 sized from the request's tokens)."""
    if request_json is None or not valid_configurable(value, check_size=False):
        return valid_configurable(value)
    try:
        sizing = json.loads(request_json, parse_int=_WireNumber, parse_float=_WireNumber)
        return _compact_json_size(sizing["context"]) <= 65536
    except (ValueError, TypeError, KeyError, RecursionError):
        return False


def valid(body, request_json=None):
    return (isinstance(body, dict)
            and all(key in body for key in ("runId", "entryId", "threadId", "input", "previous", "history", "resume", "traceparent", "contentLane"))
            and isinstance(body["runId"], str) and bool(body["runId"])
            and isinstance(body["entryId"], str) and body["entryId"] in catalog
            and ("configurable" not in body or valid_configurable(body["configurable"], request_json))
            and (explicit or (("configurable" not in body or catalog[body["entryId"]][0]["framework"] == "langgraph")
                and ("context" not in body or (isinstance(body["context"], dict)
                    and catalog[body["entryId"]][0]["framework"] == "langgraph"
                    and ("contextSchema" in catalog[body["entryId"]][0]
                         or valid_passthrough_context(body["context"], request_json))))))
            and ("recursionLimit" not in body or (not explicit and catalog[body["entryId"]][0]["framework"] == "langgraph"
                                                  and valid_recursion_limit(body["recursionLimit"])))
            and ("durability" not in body or (not explicit and catalog[body["entryId"]][0]["framework"] == "langgraph"
                                              and body["durability"] in ("exit", "async", "sync")))
            and all(key not in body or (not explicit and catalog[body["entryId"]][0]["framework"] == "langgraph"
                                        and body["threadId"] is not None and valid_interrupt_nodes(body[key]))
                    for key in ("interruptBefore", "interruptAfter"))
            and ("streamModes" not in body or (not explicit and catalog[body["entryId"]][0]["framework"] == "langgraph"
                                               and isinstance(body["streamModes"], list)
                                               and all(mode in ("debug", "tasks", "events") for mode in body["streamModes"])))
            and (body["resume"] is None or catalog[body["entryId"]][0]["interrupts"])
            and (body["threadId"] is None or isinstance(body["threadId"], str))
            and body.get("multitaskStrategy", "reject") in ("reject", "interrupt", "enqueue", "rollback")
            and ("pauseMarker" not in body or body["pauseMarker"] is True)
            # LangGraph's runs `on_completion`: "delete" (the native default, a stateless run's temporary thread is removed)
            # or "keep" (the temporary thread stays, as a durable thread named by the run id).
            and ("onCompletion" not in body or (not explicit and catalog[body["entryId"]][0]["framework"] == "langgraph"
                                                and isinstance(body["onCompletion"], str) and body["onCompletion"] in ("delete", "keep")
                                                # A kept thread is named by the run id, which the response header carries.
                                                and (body["onCompletion"] != "keep" or body["threadId"] is not None
                                                     or re.fullmatch(r"[A-Za-z0-9._:-]{1,200}", body["runId"]) is not None)))
            # Live task status: only our LangGraph adapter describes `taskStatus`, so only it may be asked.
            and ("taskStatus" not in body or (body["taskStatus"] is True and not explicit
                                              and catalog[body["entryId"]][0]["framework"] == "langgraph"
                                              and "loadError" not in catalog[body["entryId"]][0]
                                              and getattr(catalog[body["entryId"]][1], "ADAPTER_ID", None) == "langgraph"))
            # Native LangGraph stream frames: a request flag only the LangGraph adapter reads (others ignore it).
            and ("nativeStreams" not in body or body["nativeStreams"] is True)
            # Which native modes beyond the four defaults: exactly `debug`, and only with native streams.
            and ("nativeStreamModes" not in body or (body.get("nativeStreams") is True and body["nativeStreamModes"] in ([], ["debug"])))
            and ("checkpointIdentity" not in body or (body["checkpointIdentity"] is True and body["threadId"] is not None
                                                      and supports_native_replay(*catalog[body["entryId"]][1:])))
            and isinstance(body["traceparent"], str) and isinstance(body["contentLane"], bool)
            and isinstance(body["history"], list)
            and all(isinstance(turn, dict) and turn.get("role") in ("user", "assistant") and "content" in turn for turn in body["history"]))


def store_present(database):
    """Whether this entry's Store may hold rows: under Postgres the deployment's schema is the Store (no per-entry file);
    otherwise the entry's SQLite file. An unused SQLite entry is never created by a read."""
    target = persistence.active_target()
    if target is not None:
        return persistence.store_table_present(target, persistence.active_deployment())
    return database.exists()


def store_scope(entry_id):
    """The project's bridge-owned Store directory and file (shared by every entry), refusing symlinks or an escape from DATA_ROOT."""
    return project_store(DATA_ROOT)


def raw_json_field_size(text, name):
    """UTF-8 wire size of the last named field in an already-validated JSON object.

    Decoding only locates value boundaries: never reserialize numeric spellings.
    Last-field wins matches json.loads, including escaped/duplicate field names.
    """
    decoder = json.JSONDecoder()
    whitespace = re.compile(r"[ \t\r\n]*").match
    position = whitespace(text, 0).end() + 1  # Opening object brace.
    size = 0
    while True:
        position = whitespace(text, position).end()
        if text[position] == "}":
            return size
        key, position = decoder.raw_decode(text, position)
        position = whitespace(text, position).end() + 1  # Colon.
        start = whitespace(text, position).end()
        _, position = decoder.raw_decode(text, start)
        if key == name:
            size = len(text[start:position].encode("utf-8"))
        position = whitespace(text, position).end()
        if text[position] == "}":
            return size
        position += 1  # Comma; syntax was checked by json.loads.


# A thread seed body: up to 128 updates of up to 1 MiB of values each, capped at a stated hard maximum (64 MiB).
SEED_BODY_MAX = 64 * 1048576


_ENV_CRED_NAME_RE = re.compile(r"(?:KEY|TOKEN|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL)", re.IGNORECASE)
_BRIDGE_ERROR_FRAME_MAX = 300


_DECLARED_ENV_NAMES = frozenset(
    name.strip()
    for name in os.environ.get("OMEGA_BRIDGE_DEPLOY_DECLARED_ENV", "").split(",")
    if name.strip()
)


def _without_environment(text):
    for env_name, env_val in os.environ.items():
        if not env_val:
            continue
        if (len(env_val) >= 6 and _ENV_CRED_NAME_RE.search(env_name)) or (
            len(env_val) >= 8 and env_name in _DECLARED_ENV_NAMES
        ):
            text = text.replace(env_val, "[REDACTED]")
    return text


def _sanitize_error_text(text):
    cleaned = " ".join(str(text).splitlines()).strip()
    cleaned = re.sub(r"[\x00-\x1f\x7f]", " ", cleaned)
    cleaned = _without_environment(cleaned)
    return hide_secrets(cleaned)


_SENT = ("input", "resume", "context", "configurable", "previous", "history")


def _format_exception_detail(exc, max_len=500, request=None):
    cls = type(exc).__name__
    text = str(exc)
    if request is not None:  # An error raised before the graph runs can hold what was sent: a context that does not fit, for one.
        text = hide_sent(text, [request.get(name) for name in _SENT], os.environ, request.get("contentLane") is True)
    body = _sanitize_error_text(text)
    detail = f"{cls}: {body}" if body else cls
    if len(detail) > max_len:
        detail = detail[: max_len - 3] + "..."
    return detail


# The exceptions of discovery become words here. They hold no text of the error; the masking is for the name of a file or a folder.
for selected, _, _ in catalog.values():
    if isinstance(selected.get("loadError"), tuple):
        error, subject = selected["loadError"]
        asked = None if isinstance(error, (LoadRefused, ModuleNotFoundError, SyntaxError, SystemExit)) else asked_for(error)
        words = load_error(PROJECT_ROOT, error, subject, asked)
        # Only an entry whose words name the key asks for it: Omega starts the project once more with it, when it has it.
        if asked is not None and (words["hint"] or "").endswith(f" needs {asked}."):
            selected["requiredEnv"] = [asked]
            with_own_environment({selected["id"]: (selected, None, None)})
        selected["loadError"] = {key: value if key == "code" or value is None else _sanitize_error_text(value) for key, value in words.items()}

if "loadError" in entry and entry["loadError"]["code"] == "module_failed" and not explicit:
    entry["loadError"]["code"] = "discovery_failed"  # The reason of the whole catalog, not of one graph.


def _format_failure_message(prefix, exc, request):
    detail = _format_exception_detail(exc, _BRIDGE_ERROR_FRAME_MAX, request)
    full = f"{prefix}: {detail}" if detail else prefix
    if len(full) > _BRIDGE_ERROR_FRAME_MAX:
        return full[: _BRIDGE_ERROR_FRAME_MAX - 3] + "..."
    return full


def _log_execution_error(request, exc):
    try:
        detail = _format_exception_detail(exc, 500, request)
        sys.stderr.write(f"omega-bridge: {request.get('entryId', '?')} ({request.get('runId', '?')}) failed: {detail}\n")
        sys.stderr.flush()
    except Exception:
        pass

class Body:
    """The body of a request as its handler reads it, and how many bytes of it were read."""

    def __init__(self, source):
        self.source, self.taken = source, 0

    def read(self, size):
        data = self.source.read(size)
        self.taken += len(data)
        return data

    def read1(self, size):
        data = self.source.read1(size)
        self.taken += len(data)
        return data

    def close(self):
        self.source.close()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def finish(self):
        # A body refused unread is read and dropped before the connection closes. Closing with bytes unread resets it, and a
        # caller that is still sending gets a broken pipe in place of the answer. Ten seconds are enough for a whole body;
        # `read1` gives back what has come, so the time also ends for a caller that sends a byte now and then.
        if isinstance(self.rfile, Body):
            try:
                left = min(int(self.headers.get("Content-Length", "0")) - self.rfile.taken, SEED_BODY_MAX)
                deadline = monotonic() + 10
                if left > 0:
                    self.connection.settimeout(2)
                while left > 0 and monotonic() < deadline:
                    dropped = self.rfile.read1(min(left, 65536))
                    if not dropped:
                        break
                    left -= len(dropped)
            except (OSError, ValueError):
                pass  # The caller is gone, or sends nothing more.
        super().finish()

    def reply(self, status, body, content_type="application/json"):
        data = body.encode() if isinstance(body, str) else json.dumps(body, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def emit(self, kind, payload):
        self.wfile.write(f"event: {kind}\ndata: {json.dumps(payload, allow_nan=False)}\n\n".encode())
        self.wfile.flush()

    async def execute(self, body, record, *, checkpoint_id=None):
        selected, adapter, agent = catalog[body["entryId"]]
        stream = None
        terminal = None
        failure = ("error", {"message": "Callable execution failed" if explicit else "Adapter execution failed",
                             "code": "callable_failed" if explicit else "adapter_failed"})
        # Retain G11's start/cancel handshake; replay never enters checkpoint capture.
        # Rollback restores the run-local checkpoint frontier, not these handshake IDs.
        native_thread = checkpoint_id is None and record["rollbackSupported"]
        kept = body.get("keptTemporaryThread") is True

        def started(checkpoint, static_interrupt=None):
            with CONTROL:
                record.update(checkpoint=checkpoint, static_interrupt=static_interrupt, phase="running")
                if record["requested"]:
                    raise asyncio.CancelledError

        def state_edited():
            with CONTROL:
                record["stateEditCompleted"] = True

        try:
            with CONTROL:
                record.update(loop=asyncio.get_running_loop(), task=asyncio.current_task(),
                              phase="starting" if native_thread else "running")
                # The run-local frontier is captured, so registration-window cancellation
                # can stop before thread_state creates directories or opens the SDK.
                if record["requested"]:
                    raise asyncio.CancelledError
            if "loadError" in selected:
                code = selected["loadError"]["code"]
                terminal = ("error", {"message": "Callable is unavailable" if explicit else selected["loadError"]["message"],
                                      "code": code})
            elif explicit:
                output = invoke(body)
                if inspect.isawaitable(output):
                    output = await output
                terminal = ("final", {"output": json_value(output)})
            else:
                state = thread_state(body, DATA_ROOT)
                options = {"on_start": started} if native_thread else {}
                if native_thread and state_edit_continue(body):
                    options["on_state_edit"] = state_edited
                # A rollback successor reads the restored latest state normally:
                # never forward rollback_checkpoint/static_interrupt fork overrides.
                stream = (adapter.run(agent, body["input"], state, **options) if checkpoint_id is None else
                          adapter.replay(agent, body["input"], state, checkpoint_id=checkpoint_id))
                async for event in stream:
                    kind, payload = validate_frame(event)
                    if kind in ("final", "interrupt", "error"):
                        terminal = (kind, payload)
                        break
                    # The metadata-only lane gets no message text; a native frame only when it is on the content-free allowlist.
                    if kind == "message" and not body["contentLane"]:
                        continue
                    if kind == "native" and not body["contentLane"] and not content_free_native(payload):
                        continue
                    self.emit(kind, payload)
                if terminal is None:
                    raise ValueError("Adapter exhausted")
        except asyncio.CancelledError:
            with CONTROL:
                record["requested"] = True
            terminal = ("cancelled", {})
        except (BrokenPipeError, ConnectionResetError):
            terminal = None
        except Exception as exc:
            _log_execution_error(body, exc)
            with CONTROL:
                was_cancelled = bool(record["requested"])
            prefix = "Callable execution failed" if explicit else "Adapter execution failed"
            if was_cancelled:
                terminal = failure
            elif isinstance(exc, ModuleNotFoundError) and exc.name:
                terminal = ("error", {
                    "message": f"{prefix}: missing Python dependency '{exc.name}'",
                    "code": "missing_dependency",
                })
            else:
                terminal = ("error", {
                    "message": _format_failure_message(prefix, exc, body),
                    "code": "callable_failed" if explicit else "adapter_failed",
                })
        finally:
            with CONTROL:
                if record["requested"] and terminal is not None and terminal[0] != "error":
                    terminal = ("cancelled", {})
                record["phase"] = "closing" if record["requested"] else "finishing"
            if stream is not None:
                try:
                    await stream.aclose()
                except (Exception, asyncio.CancelledError) as exc:
                    if isinstance(exc, Exception):
                        _log_execution_error(body, exc)
                    terminal = failure
        if (terminal is not None and terminal[0] == "interrupt" and terminal[1].get("kept") == "paused"
                and body["threadId"] is None and not explicit):
            # A kept stateless pause becomes the durable thread named by the run id; the terminal frame names it.
            if keep_pause_as_thread(DATA_ROOT, body["entryId"], body["runId"]):
                terminal = ("interrupt", {**terminal[1], "threadId": body["runId"]})
            else:
                terminal = ("error", {"message": "A thread with this run id already exists", "code": "stateless_pause_conflict"})
        if kept and terminal is not None and terminal[0] in ("final", "interrupt", "error"):
            terminal = (terminal[0], {**terminal[1], "threadId": body["threadId"]})  # Terminal event: the same id.
        # start_run publishes only after event-loop shutdown and any rollback.
        return terminal

    async def forget(self, thread_id, entry_ids):
        for entry_id in entry_ids:
            selected, adapter, agent = catalog[entry_id]
            await forget_thread(selected, adapter, agent, thread_id, DATA_ROOT)

    def parse_request(self):
        if not super().parse_request():
            return False
        if not hmac.compare_digest(self.headers.get("Authorization", "").encode(), f"Bearer {TOKEN}".encode()):
            self.reply(401, {"error": "Unauthorized"})
            return False
        self.rfile = Body(self.rfile)
        return True

    def do_GET(self):
        if self.path == "/omega-bridge/v1/describe":
            entries = []
            try:
                for entry, adapter, agent in catalog.values():
                    described = {key: value for key, value in entry.items()
                                 if key not in ("threadCopy", "threadFork", "checkpointReplay", "subgraphReplay", "stateEditContinue", "stateEdit", "pauseMarker",
                                                "pendingInterrupts", "commandInput", "nativeStreamModes", "taskStatus")}
                    if supports_thread_copy(adapter, agent):
                        described["threadCopy"] = "idle-full-history-v1"
                    if supports_thread_fork(adapter, agent):
                        described["threadFork"] = "idle-root-checkpoint-v1"
                    if supports_native_replay(adapter, agent):
                        described["checkpointReplay"] = "idle-root-sdk-v1"
                        # A declared checkpointer=True subgraph's own checkpoint replays too (replay body checkpoint_ns).
                        if entry["framework"] == "langgraph" and any(True for _ in agent.get_subgraphs()):
                            described["subgraphReplay"] = "declared-subgraph-v1"
                    # Replay is not an update-only promise. Only our LangGraph adapter with its owned SQLite
                    # saver (supports_native_replay checks graph/backend versions) implements the native
                    # state-edit envelope without executing graph nodes. Unlike replay it also holds for
                    # compile-time interrupt_before/after graphs: the SDK keeps their pause semantics.
                    # A graph's own checkpointer is replaced by the bridge's, as on LangGraph Platform; supports_native_replay
                    # already refuses checkpointer=False, which promises no persistence.
                    if (supports_native_replay(adapter, agent)
                            and entry["framework"] == "langgraph" and entry["state"] == "native"
                            and getattr(adapter, "ADAPTER_ID", None) == "langgraph"
                            and "loadError" not in entry):
                        described["stateEdit"] = "native-update-only-v1"
                    if supports_state_edit_continue(adapter, agent):
                        described["stateEditContinue"] = "idle-root-sdk-v1"
                    # The HEAD's pending interrupt ids need only state the bridge owns; unlike replay they hold for
                    # compile-time interrupt_before/after graphs too.
                    if (supports_pending_interrupts(adapter, agent) and entry["framework"] == "langgraph"
                            and "loadError" not in entry):
                        described["pendingInterrupts"] = "head-v1"
                    # Only our LangGraph adapter marks its interrupt frames when a request asks for pauseMarker.
                    if getattr(adapter, "ADAPTER_ID", None) == "langgraph" and "loadError" not in entry:
                        described["pauseMarker"] = "marked-pause-v1"
                        # Its resume Command takes goto Send {node, input} targets and update [key, value] pairs.
                        described["commandInput"] = "send-pairs-v1"
                        # The run request may carry nativeStreamModes: ["debug"] (LangGraph's own debug parts).
                        described["nativeStreamModes"] = "debug-v1"
                        described["taskStatus"] = "task-status-v1"
                    entries.append(described)
            except Exception:
                return self.reply(500, {"error": "describe_failed"})
            self.reply(200, {"protocol": PROTOCOL, "agent": {"language": "python", "version": sys.version.split()[0]}, "entries": entries})
        elif self.path == "/omega-bridge/v1/health":
            self.reply(200, {"ready": True})  # Transport ready; describe carries entry load failures.
        else:
            self.reply(404, {"error": "Not found"})

    def copy(self):
        try:
            if not self.path.endswith("/copy"):
                raise ValueError("Invalid copy path")
            encoded = self.path[len("/omega-bridge/v1/threads/"):-len("/copy")]
            if any(char in encoded for char in "/?#") or re.search(r"%(?![0-9a-fA-F]{2})", encoded):
                raise ValueError("Invalid copy path")
            source_id = unquote(encoded, errors="strict")
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 1048576:
                raise ValueError("Invalid request size")
            body = json.loads(self.rfile.read(length))
            json.dumps(body, allow_nan=False)
            if isinstance(body, dict) and set(body) == {"entryId", "targetThreadId", "checkpointId"}:
                checkpoint = body["checkpointId"]
                if not (isinstance(checkpoint, str) and 0 < len(checkpoint) <= 200 and checkpoint.isprintable()):
                    return self.reply(400, {"error": "Invalid fork request"})
            if (not isinstance(body, dict) or set(body) not in ({"entryId", "targetThreadId"}, {"entryId", "targetThreadId", "checkpointId"})
                    or not isinstance(body["entryId"], str) or body["entryId"] not in catalog
                    or not all(isinstance(value, str) and value.strip() and value.isprintable()
                               for value in (source_id, body["targetThreadId"]))
                    or source_id == body["targetThreadId"]):
                raise ValueError("Invalid copy request")
        except (ValueError, TypeError):
            return self.reply(400, {"error": "Invalid copy request"})
        threads = {(body["entryId"], source_id), (body["entryId"], body["targetThreadId"])}
        reserved = False
        try:
            selected, adapter, agent = catalog[body["entryId"]]
            checkpoint_id = body.get("checkpointId")
            if checkpoint_id is not None and not supports_thread_fork(adapter, agent):
                response = (409, {"error": "thread_fork_unsupported"})
            elif not supports_thread_copy(adapter, agent):
                response = (409, {"error": "thread_copy_unsupported"})
            else:
                with CONTROL:
                    busy = bool(threads & (FORGETTING | COPYING | CHECKPOINT_OPERATIONS | set(READING))) or any(
                        (record["entryId"], record["threadId"]) in threads for record in ACTIVE.values())
                    if not busy:
                        COPYING.update(threads)
                        reserved = True
                if busy:
                    response = (409, {"error": "thread_busy"})
                else:
                    # Synchronous settlement precedes reply, even if the client has disconnected.
                    copy_thread(selected, adapter, agent, source_id, body["targetThreadId"], DATA_ROOT, checkpoint_id)
                    response = (200, {"status": "copied", "threadId": body["targetThreadId"]})
        except ThreadCopySourceEmpty:
            response = (409, {"error": "thread_copy_source_empty"})
        except FileExistsError:
            response = (409, {"error": "thread_copy_target_exists"})
        except ThreadForkRefused as refused:
            response = (409, {"error": refused.code})
        except (Exception, asyncio.CancelledError):
            response = (500, {"error": "thread_copy_failed"})
        finally:
            if reserved:
                with CONTROL:
                    COPYING.difference_update(threads)
        self.reply(*response)

    def history(self):
        try:
            encoded = self.path[len("/omega-bridge/v1/threads/"):-len("/history")]
            if any(char in encoded for char in "/?#") or re.search(r"%(?![0-9a-fA-F]{2})", encoded):
                raise ValueError("Invalid history path")
            thread_id = unquote(encoded, errors="strict")
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 1048576:
                raise ValueError("Invalid request size")
            body = json.loads(self.rfile.read(length))
            json.dumps(body, allow_nan=False)
            # snapshot: true asks for root ThreadState rows (adapter native_thread_states), from one
            # exact checkpoint_id or strictly before one; without it the five-key rows stay as they were.
            snapshot = isinstance(body, dict) and "snapshot" in body
            if snapshot and (body["snapshot"] is not True or "checkpoint_ns" in body
                             or "checkpoint_id" in body and "before" in body
                             or any(key in body and not (isinstance(body[key], str)
                                                         and re.fullmatch(r"[A-Za-z0-9._:-]{1,200}", body[key]))
                                    for key in ("checkpoint_id", "before"))):
                raise ValueError("Invalid snapshot history request")
            optional = {"snapshot", "checkpoint_id", "before"} if snapshot else {"checkpoint_ns", "anchors", "childrenOf"}
            if (not isinstance(body, dict) or set(body) - optional != {"entryId", "limit"}
                    or not isinstance(body["entryId"], str) or body["entryId"] not in catalog
                    or not thread_id.strip() or not thread_id.isprintable()
                    or not valid_checkpoint_namespace(body.get("checkpoint_ns", ""))
                    # anchors: true adds each item's root checkpoint and time, and only a declared child namespace has them.
                    or ("anchors" in body and (body["anchors"] is not True or not body.get("checkpoint_ns", "")))
                    # childrenOf: a root checkpoint id; the answer names that checkpoint's declared child namespaces.
                    or ("childrenOf" in body and (not isinstance(body["childrenOf"], str) or not body["childrenOf"].strip()
                                                  or not body["childrenOf"].isprintable() or "anchors" in body or body.get("checkpoint_ns", "")))
                    or type(body["limit"]) is not int or not 1 <= body["limit"] <= 100):
                raise ValueError("Invalid history request")
        except (ValueError, TypeError):
            return self.reply(400, {"error": "checkpoint_history_invalid_request"})
        thread = (body["entryId"], thread_id)
        reserved = False
        try:
            _, adapter, agent = catalog[body["entryId"]]
            if not supports_native_replay(adapter, agent) or snapshot and not inspect.iscoroutinefunction(
                    getattr(adapter, "native_thread_states", None)):
                response = (409, {"error": "checkpoint_history_unsupported"})
            else:
                with CONTROL:
                    busy = thread in (FORGETTING | COPYING | CHECKPOINT_OPERATIONS) or any(
                        (record["entryId"], record["threadId"]) == thread for record in ACTIVE.values())
                    if not busy:
                        READING[thread] = READING.get(thread, 0) + 1
                        reserved = True
                if busy:
                    response = (409, {"error": "thread_busy"})
                else:
                    parts = state_parts({"entryId": body["entryId"], "threadId": thread_id})
                    leaf = DATA_ROOT.joinpath(*parts)
                    with thread_scope(DATA_ROOT, parts):
                        # Root history stays empty without creating a scope; a child must exist.
                        if not leaf.is_dir():
                            if body.get("checkpoint_ns", ""):
                                raise ValueError("Checkpoint namespace not found in this thread")
                            checkpoints = []
                        else:
                            state = {"entryId": body["entryId"], "threadId": thread_id, "runId": None,
                                     "previous": None, "history": [], "resume": None, "traceparent": "",
                                     "checkpoint_ns": body.get("checkpoint_ns", ""), **({"anchors": True} if "anchors" in body else {}),
                                     **({"childrenOf": body["childrenOf"]} if "childrenOf" in body else {}),
                                     "contentLane": False, "dataDir": str(leaf)}
                            if "childrenOf" in body:
                                children = json_value(_run_on_bridge_loop(adapter.native_children(agent, state, body["childrenOf"])))
                                checkpoints = []
                            else:
                                checkpoints = json_value(_run_on_bridge_loop(
                                    adapter.native_thread_states(agent, state, limit=body["limit"],
                                                                 checkpoint_id=body.get("checkpoint_id"), before=body.get("before"))
                                    if snapshot else adapter.native_history(agent, state, limit=body["limit"])))
                    if not isinstance(checkpoints, list) or len(checkpoints) > body["limit"]:
                        raise ValueError("Invalid checkpoint history")
                    payload = json.dumps({"entryId": body["entryId"], "threadId": thread_id,
                                          "checkpoints": checkpoints, **({"children": children} if "childrenOf" in body else {})}, allow_nan=False)
                    response = ((413, {"error": "checkpoint_history_too_large"}) if len(payload.encode()) > 1048576
                                else (200, payload))
        except (Exception, asyncio.CancelledError):
            response = (500, {"error": "checkpoint_history_failed"})
        finally:
            if reserved:
                with CONTROL:
                    READING[thread] -= 1
                    if READING[thread] == 0:
                        del READING[thread]
        # The SDK coroutine and saver have settled before reply, including disconnected clients.
        self.reply(*response)

    def subgraph_state(self):
        """The declared child states of one root checkpoint (native get_state(subgraphs=True)); read-only."""
        try:
            encoded = self.path[len("/omega-bridge/v1/threads/"):-len("/subgraphs")]
            if any(char in encoded for char in "/?#") or re.search(r"%(?![0-9a-fA-F]{2})", encoded):
                raise ValueError("Invalid subgraph state path")
            thread_id = unquote(encoded, errors="strict")
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 1048576:
                raise ValueError("Invalid request size")
            body = json.loads(self.rfile.read(length))
            json.dumps(body, allow_nan=False)
            if (not isinstance(body, dict) or set(body) != {"entryId", "checkpointId", "depth"}
                    or not isinstance(body["entryId"], str) or body["entryId"] not in catalog
                    or not isinstance(body["checkpointId"], str) or not body["checkpointId"].strip()
                    or not body["checkpointId"].isprintable()
                    or not thread_id.strip() or not thread_id.isprintable()
                    or type(body["depth"]) is not int or not 1 <= body["depth"] <= 8):
                raise ValueError("Invalid subgraph state request")
        except (ValueError, TypeError):
            return self.reply(400, {"error": "subgraph_state_invalid_request"})
        thread = (body["entryId"], thread_id)
        reserved = False
        try:
            _, adapter, agent = catalog[body["entryId"]]
            if not supports_native_replay(adapter, agent) or not hasattr(adapter, "native_subgraph_state"):
                response = (409, {"error": "subgraph_state_unsupported"})
            else:
                with CONTROL:
                    busy = thread in (FORGETTING | COPYING | CHECKPOINT_OPERATIONS) or any(
                        (record["entryId"], record["threadId"]) == thread for record in ACTIVE.values())
                    if not busy:
                        CHECKPOINT_OPERATIONS.add(thread)
                        reserved = True
                if busy:
                    response = (409, {"error": "thread_busy"})
                else:
                    parts = state_parts({"entryId": body["entryId"], "threadId": thread_id})
                    leaf = DATA_ROOT.joinpath(*parts)
                    with thread_scope(DATA_ROOT, parts):
                        if not leaf.is_dir():
                            raise ValueError("Checkpoint not found in this thread")
                        state = {"entryId": body["entryId"], "threadId": thread_id, "runId": None,
                                 "previous": None, "history": [], "resume": None, "traceparent": "",
                                 "checkpoint_ns": "", "contentLane": False, "dataDir": str(leaf)}
                        subgraphs = json_value(_run_on_bridge_loop(adapter.native_subgraph_state(
                            agent, state, checkpoint_id=body["checkpointId"], depth=body["depth"])))
                    payload = json.dumps({"entryId": body["entryId"], "threadId": thread_id,
                                          "checkpointId": body["checkpointId"], "subgraphs": subgraphs}, allow_nan=False)
                    response = ((413, {"error": "subgraph_state_too_large"}) if len(payload.encode()) > 1048576
                                else (200, payload))
        except (Exception, asyncio.CancelledError):
            response = (500, {"error": "subgraph_state_failed"})
        finally:
            if reserved:
                with CONTROL:
                    CHECKPOINT_OPERATIONS.remove(thread)
        self.reply(*response)

    def pending_interrupts(self):
        """The interrupt ids pending at a thread's native HEAD, nothing else (no values, no payload text)."""
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 65536:
                raise ValueError("Invalid request size")
            body = json.loads(self.rfile.read(length))
            json.dumps(body, allow_nan=False)
            if (not isinstance(body, dict) or set(body) != {"entryId", "thread_id"}
                    or not isinstance(body["entryId"], str) or not isinstance(body["thread_id"], str)
                    or not body["thread_id"].strip() or not body["thread_id"].isprintable()):
                raise ValueError("Invalid pending interrupts request")
        except (ValueError, TypeError):
            return self.reply(400, {"error": "pending_interrupts_invalid_request"})
        if body["entryId"] not in catalog:
            return self.reply(404, {"error": "unknown_entry"})
        thread = (body["entryId"], body["thread_id"])
        reserved = False
        try:
            _, adapter, agent = catalog[body["entryId"]]
            if not supports_pending_interrupts(adapter, agent):
                response = (409, {"error": "pending_interrupts_unsupported"})
            else:
                with CONTROL:
                    busy = thread in (FORGETTING | COPYING | CHECKPOINT_OPERATIONS) or any(
                        (record["entryId"], record["threadId"]) == thread for record in ACTIVE.values())
                    if not busy:
                        CHECKPOINT_OPERATIONS.add(thread)
                        reserved = True
                if busy:
                    response = (409, {"error": "thread_busy"})
                else:
                    parts = state_parts({"entryId": body["entryId"], "threadId": body["thread_id"]})
                    leaf = DATA_ROOT.joinpath(*parts)
                    with thread_scope(DATA_ROOT, parts):
                        if not leaf.is_dir():
                            result = {"checkpoint_id": None, "interrupts": []}
                        else:
                            state = {"entryId": body["entryId"], "threadId": body["thread_id"], "runId": None,
                                     "previous": None, "history": [], "resume": None, "traceparent": "",
                                     "checkpoint_ns": "", "contentLane": False, "dataDir": str(leaf)}
                            result = json_value(_run_on_bridge_loop(adapter.native_pending_interrupts(agent, state)))
                    response = (200, json.dumps(result, allow_nan=False))
        except (Exception, asyncio.CancelledError):
            response = (500, {"error": "pending_interrupts_failed"})
        finally:
            if reserved:
                with CONTROL:
                    CHECKPOINT_OPERATIONS.remove(thread)
        self.reply(*response)

    def seed(self):
        """Seed an empty thread natively (LangGraph threads.create supersteps); never a run, never retried."""
        try:
            encoded = self.path[len("/omega-bridge/v1/threads/"):-len("/seed")]
            if any(char in encoded for char in "/?#") or re.search(r"%(?![0-9a-fA-F]{2})", encoded):
                raise ValueError("Invalid seed path")
            thread_id = unquote(encoded, errors="strict")
            length = int(self.headers.get("Content-Length", "0"))
            if length > SEED_BODY_MAX:
                # Refused before any read or write: its own fixed error, not a malformed request.
                return self.reply(413, {"error": "thread_seed_too_large"})
            if not 0 < length:
                raise ValueError("Invalid request size")
            body = json.loads(self.rfile.read(length))
            json.dumps(body, allow_nan=False)
            supersteps = body.get("supersteps") if isinstance(body, dict) else None
            if (not isinstance(body, dict) or set(body) != {"entryId", "supersteps"}
                    or not isinstance(body["entryId"], str) or body["entryId"] not in catalog
                    or not thread_id.strip() or not thread_id.isprintable()
                    or not isinstance(supersteps, list) or not 1 <= len(supersteps) <= 256
                    or any(not isinstance(step, dict) or set(step) != {"updates"} or not isinstance(step["updates"], list)
                           or not 1 <= len(step["updates"]) <= 128 for step in supersteps)):
                raise ValueError("Invalid seed request")
        except (ValueError, TypeError, RecursionError):
            return self.reply(400, {"error": "invalid_thread_seed_request"})
        thread = (body["entryId"], thread_id)
        reserved = False
        try:
            _, adapter, agent = catalog[body["entryId"]]
            if not (supports_native_replay(adapter, agent) and inspect.iscoroutinefunction(getattr(adapter, "seed_thread", None))):
                response = (409, {"error": "thread_seed_unsupported"})
            else:
                with CONTROL:
                    busy = thread in (FORGETTING | COPYING | CHECKPOINT_OPERATIONS | set(READING)) or any(
                        (record["entryId"], record["threadId"]) == thread for record in ACTIVE.values())
                    if not busy:
                        CHECKPOINT_OPERATIONS.add(thread)
                        reserved = True
                if busy:
                    response = (409, {"error": "thread_busy"})
                else:
                    state = thread_state({"entryId": body["entryId"], "threadId": thread_id, "runId": None, "previous": None,
                                          "history": [], "resume": None, "traceparent": "", "contentLane": False}, DATA_ROOT)
                    with thread_scope(DATA_ROOT, state_parts({"entryId": body["entryId"], "threadId": thread_id})):
                        seeded = json_value(_run_on_bridge_loop(adapter.seed_thread(agent, state, supersteps=supersteps)))
                    payload = json.dumps({"status": "seeded", "entryId": body["entryId"], "threadId": thread_id,
                                          "checkpointId": seeded["checkpointId"], "next": seeded["next"],
                                          "values": seeded["values"]}, allow_nan=False)
                    # The seed is committed; an oversized echo is still a seed whose values are read via history.
                    response = (200, payload if len(payload.encode()) <= 1048576 else json.dumps(
                        {"status": "seeded", "entryId": body["entryId"], "threadId": thread_id,
                         "checkpointId": seeded["checkpointId"], "next": seeded["next"], "values": None}))
        except FileExistsError:
            response = (409, {"error": "thread_not_empty"})
        except ValueError:
            response = (422, {"error": "invalid_thread_seed"})
        except (Exception, asyncio.CancelledError):
            response = (500, {"error": "thread_seed_failed"})
        finally:
            if reserved:
                with CONTROL:
                    CHECKPOINT_OPERATIONS.remove(thread)
        # The SDK coroutine, its rollback and the saver have settled before reply.
        self.reply(*response)

    def replay(self):
        try:
            encoded = self.path[len("/omega-bridge/v1/threads/"):-len("/replay")]
            if any(char in encoded for char in "/?#") or re.search(r"%(?![0-9a-fA-F]{2})", encoded):
                raise ValueError("Invalid replay path")
            thread_id = unquote(encoded, errors="strict")
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 1048576:
                raise ValueError("Invalid request size")
            request_json = self.rfile.read(length)
            body = json.loads(request_json)
            json.dumps(body, allow_nan=False)
            if (not isinstance(body, dict)
                    or set(body) - {"configurable", "context", "checkpointIdentity", "pauseMarker", "recursionLimit", "durability",
                                    "interruptBefore", "interruptAfter", "streamModes", "nativeStreams", "serverAuthUser", "taskStatus", "checkpoint_ns"} != {"entryId", "runId", "checkpointId", "traceparent", "contentLane"}
                    or ("checkpoint_ns" in body and not valid_replay_namespace(body["checkpoint_ns"]))
                    or ("configurable" in body and not valid_configurable(body["configurable"], request_json))
                    or ("recursionLimit" in body and not valid_recursion_limit(body["recursionLimit"]))
                    or ("checkpointIdentity" in body and body["checkpointIdentity"] is not True)
                    or ("pauseMarker" in body and body["pauseMarker"] is not True)
                    # The same per-run options, rules and values as an ordinary run (a replay is always on a thread).
                    or ("durability" in body and body["durability"] not in ("exit", "async", "sync"))
                    or any(key in body and not valid_interrupt_nodes(body[key]) for key in ("interruptBefore", "interruptAfter"))
                    or ("streamModes" in body and not (isinstance(body["streamModes"], list)
                                                       and all(mode in ("debug", "tasks", "events") for mode in body["streamModes"])))
                    or ("nativeStreams" in body and body["nativeStreams"] is not True)
                    or ("taskStatus" in body and (body["taskStatus"] is not True or body["entryId"] not in catalog
                        or catalog[body["entryId"]][0]["framework"] != "langgraph" or "loadError" in catalog[body["entryId"]][0]
                        or getattr(catalog[body["entryId"]][1], "ADAPTER_ID", None) != "langgraph"))
                    or not isinstance(body["entryId"], str) or body["entryId"] not in catalog
                    or not all(isinstance(value, str) and value.strip() and value.isprintable()
                               for value in (thread_id, body["runId"], body["checkpointId"]))
                    or not isinstance(body["traceparent"], str) or not isinstance(body["contentLane"], bool)):
                raise ValueError("Invalid replay request")
        except (ValueError, TypeError, RecursionError):
            return self.reply(400, {"error": "checkpoint_replay_invalid_request"})
        selected, adapter, agent = catalog[body["entryId"]]
        if "context" in body and (not isinstance(body["context"], dict) or selected["framework"] != "langgraph"
                                  or ("contextSchema" not in selected and not valid_passthrough_context(body["context"], request_json))):
            return self.reply(400, {"error": "checkpoint_replay_invalid_request"})
        # As an ordinary run: these options belong to LangGraph entries only.
        if selected["framework"] != "langgraph" and any(
                key in body for key in ("durability", "interruptBefore", "interruptAfter", "streamModes")):
            return self.reply(400, {"error": "checkpoint_replay_invalid_request"})
        try:
            supported = supports_native_replay(adapter, agent)
        except Exception:
            return self.reply(500, {"error": "checkpoint_replay_failed"})
        if not supported:
            return self.reply(409, {"error": "checkpoint_replay_unsupported"})
        checkpoint_id = body.pop("checkpointId")
        body.update(threadId=thread_id, input=None, previous=None, history=[], resume=None)
        return self.start_run(body, checkpoint_id=checkpoint_id)

    def cancel(self, *, scoped=False):
        action, wait, thread_id = "interrupt", False, None
        if scoped:
            try:
                path, _, query = self.path.partition("?")
                parts = path[len("/omega-bridge/v1/threads/"):].split("/")
                if (len(parts) != 4 or parts[1] != "runs" or parts[3] != "cancel"
                        or "#" in self.path or re.search(r"%(?![0-9a-fA-F]{2})", path)):
                    raise ValueError("Invalid cancel path")
                thread_id, run_id = (unquote(value, errors="strict") for value in (parts[0], parts[2]))
                options = parse_qs(query, keep_blank_values=True, strict_parsing=True)
                if (not all(value.strip() and value.isprintable() for value in (thread_id, run_id))
                        or set(options) - {"action", "wait"}
                        or any(len(values) != 1 for values in options.values())):
                    raise ValueError("Invalid cancel request")
                action = options.get("action", ["interrupt"])[0]
                waiting = options.get("wait", ["false"])[0]
                if action not in ("interrupt", "rollback") or waiting not in ("true", "false"):
                    raise ValueError("Invalid cancel options")
                wait = waiting == "true"
            except (ValueError, TypeError):
                return self.reply(400, {"error": "invalid_cancel_request"})
        else:
            run_id = unquote(self.path[len("/omega-bridge/v1/runs/"):-len("/cancel")])
        with CONTROL:
            record = ACTIVE.get(run_id)
            if record is None or (scoped and record["threadId"] != thread_id):
                response = (404, {"error": "run_not_active"})
            elif record["phase"] == "finishing":
                response = (409, {"error": "run_finishing"})
            elif action == "rollback" and not record["rollbackSupported"]:
                response = (409, {"error": "rollback_unsupported"})
            else:
                # Repeated interrupt requests must not downgrade a pending rollback
                # or inject cancellation again while the adapter is cleaning up.
                record["rollback"] = record["rollback"] or action == "rollback"
                request_cancel(run_id, record)
                response = (202, {"status": "requested"})
        if wait and response[0] == 202 and not record["done"].wait(30):
            response = (409, {"error": "thread_busy"})
        return self.reply(*response)

    def store_search(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 1048576:
                raise ValueError("Invalid request size")
            raw_body = self.rfile.read(length).decode("utf-8-sig")
            body = json.loads(raw_body)
            json.dumps(body, allow_nan=False)
            if (not isinstance(body, dict) or set(body) - {"filter"} != {"entryId", "namespacePrefix", "limit", "offset"}
                    or not isinstance(body["entryId"], str) or body["entryId"] not in catalog
                    or not isinstance(body["namespacePrefix"], list) or len(body["namespacePrefix"]) > 16
                    or any(not isinstance(part, str) or not 1 <= len(part) <= 128 or not part.isprintable() or "." in part
                           for part in body["namespacePrefix"])
                    or type(body["limit"]) is not int or not 1 <= body["limit"] <= 100
                    or type(body["offset"]) is not int or not 0 <= body["offset"] <= 10000
                    or ("filter" in body and (not isinstance(body["filter"], dict)
                        or raw_json_field_size(raw_body, "filter") > 65536
                        # Pinned SQLite Store: safe field paths and exactly six
                        # comparison operators. Validate even for unused stores,
                        # before preflight or any database-dependent behavior.
                        or any(re.fullmatch(r"[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*", key) is None  # no empty path segments
                               or store_filter.refused(key, value)
                               for key, value in body["filter"].items())))):
                raise ValueError("Invalid Store search")
        except (ValueError, TypeError, RecursionError):
            return self.reply(400, {"error": "store_search_invalid_request"})
        selected, adapter, agent = catalog[body["entryId"]]
        # A graph's own Store is replaced by the one project Store, so every entry's view is the same.
        if explicit or "loadError" in selected or selected["framework"] != "langgraph":
            return self.reply(409, {"error": "store_search_unsupported"})
        try:
            directory, database = store_scope(body["entryId"])
            deadline = monotonic() + STORE_SEARCH_SECONDS
            async def read_page(resources):
                encoder = json.JSONEncoder(allow_nan=False)
                prefix = '{"entryId": ' + encoder.encode(body["entryId"]) + ', "items": ['
                parts = [prefix]
                size = len(prefix.encode()) + 2  # Reserve the closing ]} too.
                # Inspection of an unused entry must not create a store or thread scope.
                if store_present(database):
                    # One native SELECT, connection and snapshot, consumed one row
                    # at a time. Never fetch the rest of an already-oversized reply.
                    search = await resources.enter_async_context(adapter.search_store(agent, {"dataDir": str(directory), "storeEntry": body["entryId"]},
                            namespace_prefix=body["namespacePrefix"], filter=body.get("filter"),
                            limit=body["limit"], offset=body["offset"], deadline=deadline))
                    count = 0
                    async for item in search:
                        if monotonic() >= deadline:
                            raise TimeoutError("Store search deadline exceeded")
                        if item is None:
                            return 413, {"error": "store_search_too_large"}
                        if not isinstance(item, dict) or count >= body["limit"]:
                            raise ValueError("Invalid Store item")
                        if count:
                            size += 2
                            if size > 1048576:
                                return 413, {"error": "store_search_too_large"}
                            parts.append(", ")
                        # Only size-probed native values reach the JSON encoder.
                        for chunk in encoder.iterencode(item):
                            if monotonic() >= deadline:
                                raise TimeoutError("Store search deadline exceeded")
                            size += len(chunk.encode())
                            if size > 1048576:
                                return 413, {"error": "store_search_too_large"}
                            parts.append(chunk)
                        count += 1
                if monotonic() >= deadline:
                    raise TimeoutError("Store search deadline exceeded")
                return 200, "".join(parts) + "]}"

            async def bounded_page():
                # Time out acquisition and reading, not rollback or close. SQLite's
                # progress handler can interrupt first, while wait_for is still armed.
                async with AsyncExitStack() as resources:
                    return await asyncio.wait_for(read_page(resources), timeout=STORE_SEARCH_SECONDS)

            response = _run_on_bridge_loop(bounded_page())
        except TimeoutError:
            response = (504, {"error": "store_search_timeout"})
        except (Exception, asyncio.CancelledError):
            response = (500, {"error": "store_search_failed"})
        self.reply(*response)

    def store_read(self, kind):
        """Read-only namespaces listing or single-item get: the same scope, snapshot, deadline and size rules as search."""
        def parts(value, least):
            return (isinstance(value, list) and least <= len(value) <= 16 and all(
                isinstance(part, str) and 1 <= len(part) <= 128 and part.isprintable() and "." not in part for part in value))
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 1048576:
                raise ValueError("Invalid request size")
            body = json.loads(self.rfile.read(length).decode("utf-8-sig"))
            if kind == "namespaces":
                valid = (isinstance(body, dict) and {"entryId", "limit", "offset"} <= set(body)
                         and set(body) <= {"entryId", "prefix", "suffix", "maxDepth", "limit", "offset"}
                         and all(parts(body[name], 0) for name in ("prefix", "suffix") if name in body)
                         and ("maxDepth" not in body or (type(body["maxDepth"]) is int and 1 <= body["maxDepth"] <= 16))
                         and type(body["limit"]) is int and 1 <= body["limit"] <= 100
                         and type(body["offset"]) is int and 0 <= body["offset"] <= 10000)
            else:
                valid = (isinstance(body, dict) and set(body) == {"entryId", "namespace", "key"}
                         and parts(body["namespace"], 1) and isinstance(body["key"], str) and len(body["key"]) <= 1024)
            if not valid or not isinstance(body["entryId"], str) or body["entryId"] not in catalog:
                raise ValueError("Invalid Store read")
            if kind != "namespaces":
                body["key"].encode("utf-8")  # A lone surrogate cannot bind in SQLite: 400 here, not 500 later.
        except (ValueError, TypeError, RecursionError):
            return self.reply(400, {"error": "store_read_invalid_request"})
        selected, adapter, agent = catalog[body["entryId"]]
        if explicit or "loadError" in selected or selected["framework"] != "langgraph":
            return self.reply(409, {"error": "store_read_unsupported"})
        try:
            directory, database = store_scope(body["entryId"])
            deadline = monotonic() + STORE_SEARCH_SECONDS
            encoder = json.JSONEncoder(allow_nan=False)

            async def read(resources):
                found = []
                # Inspection of an unused entry must not create a store or thread scope.
                if store_present(database):
                    state = {"dataDir": str(directory), "storeEntry": body["entryId"]}
                    if kind == "namespaces":
                        rows = adapter.list_store_namespaces(
                            agent, state, prefix=body.get("prefix"), suffix=body.get("suffix"),
                            max_depth=body.get("maxDepth"), limit=body["limit"], offset=body["offset"], deadline=deadline)
                    else:
                        rows = adapter.get_store_item(agent, state, namespace=body["namespace"], key=body["key"],
                                                      deadline=deadline)
                    size = 0
                    async for row in await resources.enter_async_context(rows):
                        if monotonic() >= deadline:
                            raise TimeoutError("Store read deadline exceeded")
                        if row is None:
                            return 413, {"error": "store_read_too_large"}
                        if len(found) >= (body["limit"] if kind == "namespaces" else 1):
                            raise ValueError("Invalid Store read")
                        size += len(encoder.encode(row).encode()) + 2
                        if size > 1048000:
                            return 413, {"error": "store_read_too_large"}
                        found.append(row)
                if monotonic() >= deadline:
                    raise TimeoutError("Store read deadline exceeded")
                if kind == "namespaces":
                    return 200, encoder.encode({"entryId": body["entryId"], "namespaces": found})
                if not found:
                    return 404, {"error": "store_item_not_found"}
                return 200, encoder.encode({"entryId": body["entryId"], "item": found[0]})

            async def bounded():
                # Time out acquisition and reading, not rollback or close.
                async with AsyncExitStack() as resources:
                    return await asyncio.wait_for(read(resources), timeout=STORE_SEARCH_SECONDS)

            response = _run_on_bridge_loop(bounded())
        except TimeoutError:
            response = (504, {"error": "store_read_timeout"})
        except (Exception, asyncio.CancelledError):
            response = (500, {"error": "store_read_failed"})
        self.reply(*response)

    def store_op(self):
        """One HTTP-store operation (put, get, delete, search, namespaces) on the entry's own Store, the one runs use."""
        from omega_bridge.store_ttl import MAX_TTL_MINUTES
        seconds = 25  # Writes may embed with the entry's own embedder; below the client's 30-second timeout.

        def labels(value, least, wildcard=False):
            # The native SQLite Store joins labels with ".", so a dotted label could not round-trip.
            return (isinstance(value, list) and least <= len(value) <= 16 and all(
                isinstance(part, str) and 1 <= len(part) <= 128 and part.isprintable() and "." not in part
                and (wildcard or part != "*") for part in value))
        shapes = {"put": ({"namespace", "key", "value"}, {"ttl", "index"}),
                  "get": ({"namespace", "key"}, {"refreshTtl"}),
                  "delete": ({"namespace", "key"}, set()),
                  "search": ({"namespacePrefix", "limit", "offset"}, {"filter", "query", "refreshTtl"}),
                  "namespaces": ({"limit", "offset"}, {"prefix", "suffix", "maxDepth"})}
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 1048576:
                raise ValueError("Invalid request size")
            raw_body = self.rfile.read(length).decode("utf-8-sig")
            body = json.loads(raw_body)
            json.dumps(body, allow_nan=False)
            if not isinstance(body, dict) or body.get("op") not in shapes or not isinstance(body.get("entryId"), str) \
                    or body["entryId"] not in catalog:
                raise ValueError("Invalid Store operation")
            required, optional = shapes[body["op"]]
            args = {name: value for name, value in body.items() if name not in ("entryId", "op")}
            if not required <= set(args) <= required | optional:
                raise ValueError("Invalid Store operation")
            if "namespace" in args and not labels(args["namespace"], 1):
                raise ValueError("Invalid Store namespace")
            if "key" in args:
                if not isinstance(args["key"], str) or not 1 <= len(args["key"]) <= 1024:
                    raise ValueError("Invalid Store key")
                args["key"].encode("utf-8")  # A lone surrogate cannot bind in SQLite.
            if "value" in args and not isinstance(args["value"], dict):
                raise ValueError("Invalid Store value")
            if "ttl" in args and args["ttl"] is not None and (type(args["ttl"]) not in (int, float)
                                                              or not 0 < args["ttl"] <= MAX_TTL_MINUTES):
                raise ValueError("Invalid Store ttl")
            if "index" in args and args["index"] is not False and not (
                    isinstance(args["index"], list) and len(args["index"]) <= 32
                    and all(isinstance(field, str) and field.strip() and len(field) <= 256 for field in args["index"])):
                raise ValueError("Invalid Store index")
            if "refreshTtl" in args and type(args["refreshTtl"]) is not bool:
                raise ValueError("Invalid Store refreshTtl")
            if "namespacePrefix" in args and not labels(args["namespacePrefix"], 0):
                raise ValueError("Invalid Store prefix")
            if any(name in args and not labels(args[name], 0, wildcard=True) for name in ("prefix", "suffix")):
                raise ValueError("Invalid Store namespace match")
            if "maxDepth" in args and (type(args["maxDepth"]) is not int or not 1 <= args["maxDepth"] <= 16):
                raise ValueError("Invalid Store maxDepth")
            if "limit" in args and (type(args["limit"]) is not int or not 1 <= args["limit"] <= 100
                                    or type(args["offset"]) is not int or not 0 <= args["offset"] <= 10000):
                raise ValueError("Invalid Store page")
            if "query" in args and (not isinstance(args["query"], str) or len(args["query"]) > 2048):
                raise ValueError("Invalid Store query")
            if "filter" in args and (not isinstance(args["filter"], dict) or raw_json_field_size(raw_body, "filter") > 65536
                                     or any(re.fullmatch(r"[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*", key) is None
                                            or store_filter.refused(key, value)
                                            for key, value in args["filter"].items())):
                raise ValueError("Invalid Store filter")
        except (ValueError, TypeError, RecursionError, UnicodeError):
            return self.reply(400, {"error": "store_op_invalid_request"})
        selected, adapter, agent = catalog[body["entryId"]]
        # A graph's own Store is replaced by the one project Store, so every entry's view is the same.
        if (explicit or "loadError" in selected or selected["framework"] != "langgraph"
                or not hasattr(adapter, "store_op")):
            return self.reply(409, {"error": "store_op_unsupported"})
        op = body["op"]
        try:
            directory, database = store_scope(body["entryId"])
            if not store_present(database):
                # Reading or deleting in an unused entry must not create its store or scope.
                if op == "get":
                    return self.reply(404, {"error": "store_item_not_found"})
                if op != "put":
                    empty = {"delete": {"deleted": False}, "search": {"mode": adapter.store_search_mode(agent, args.get("query")), "items": []},
                             "namespaces": {"namespaces": []}}[op]
                    return self.reply(200, {"entryId": body["entryId"], "result": empty})
                directory.mkdir(mode=0o700, parents=True, exist_ok=True)
                directory, database = store_scope(body["entryId"])  # Re-check: no symlink appeared on the way.

            async def bounded():
                return await asyncio.wait_for(adapter.store_op(agent, {"dataDir": str(directory), "storeEntry": body["entryId"]}, op, args),
                                              timeout=seconds)

            result = _run_on_bridge_loop(bounded())
            if op == "get" and result["item"] is None:
                return self.reply(404, {"error": "store_item_not_found"})
            text = json.dumps({"entryId": body["entryId"], "result": result}, allow_nan=False)
            response = (413, {"error": "store_op_too_large"}) if len(text.encode()) > 1048000 else (200, text)
        except adapter.StoreOpRefused as refused:
            response = (409 if refused.code == "store_op_unsupported" else 413 if refused.code in ("store_op_too_large", "store_cap_exceeded") else 400,
                        {"error": refused.code})
        except TimeoutError:
            response = (504, {"error": "store_op_timeout"})
        except (Exception, asyncio.CancelledError):
            response = (500, {"error": "store_op_failed"})
        self.reply(*response)

    def do_POST(self):
        if self.path == "/omega-bridge/v1/pending-interrupts":
            return self.pending_interrupts()
        if self.path == "/omega-bridge/v1/store/op":
            return self.store_op()
        if self.path == "/omega-bridge/v1/store/search":
            return self.store_search()
        if self.path in ("/omega-bridge/v1/store/namespaces", "/omega-bridge/v1/store/item"):
            return self.store_read(self.path.rpartition("/")[2])
        if self.path.startswith("/omega-bridge/v1/threads/"):
            if self.path.partition("?")[0].endswith("/cancel"):
                return self.cancel(scoped=True)
            if self.path.endswith("/copy"):
                return self.copy()
            if self.path.endswith("/history"):
                return self.history()
            if self.path.endswith("/subgraphs"):
                return self.subgraph_state()
            if self.path.endswith("/replay"):
                return self.replay()
            if self.path.endswith("/seed"):
                return self.seed()
            return self.reply(400, {"error": "invalid_thread_operation"})
        if self.path.startswith("/omega-bridge/v1/runs/") and self.path.endswith("/cancel"):
            return self.cancel()
        if self.path != "/omega-bridge/v1/runs":
            return self.reply(404, {"error": "Not found"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 1048576:
                raise ValueError("Invalid request size")
            request_json = self.rfile.read(length)
            body = json.loads(request_json)
            json.dumps(body, allow_nan=False)
            if isinstance(body, dict) and state_edit_continue(body):
                selected = catalog.get(body.get("entryId"))
                if selected is not None and not supports_state_edit_continue(*selected[1:]):
                    return self.reply(409, {"error": "state_edit_continue_unsupported"})
                if body.get("threadId") is None or body.get("durability", "sync") != "sync":
                    raise ValueError("State edit continuation requires a thread and sync durability")
            if isinstance(body, dict):
                body.pop("keptTemporaryThread", None)  # Internal marker; a client cannot send it.
            if not valid(body, request_json):
                raise ValueError("Invalid run request")
        except (ValueError, TypeError, RecursionError):
            return self.reply(400, {"error": "Invalid run request"})
        if (body["threadId"] is not None and not explicit and body["entryId"] in catalog
                and kept_pause_expired(body, DATA_ROOT, wall_time(), 7 * 24 * 3600)):
            return self.reply(410, {"error": "pause_expired", "message": "This kept pause expired and was deleted"})
        if body.get("onCompletion") == "keep" and body["threadId"] is None:
            # A kept stateless run is an ordinary run on a durable thread whose id is the run id: it pauses at interrupts,
            # resumes and reads history through the usual thread paths, and nothing deletes it.
            body = {**body, "threadId": body["runId"], "keptTemporaryThread": True}
        return self.start_run(body)

    def client_gone(self):
        """True once the peer has closed its end; a waiting request has nothing left to read or write."""
        try:
            if not select.select([self.connection], [], [], 0)[0]:
                return False
            return self.connection.recv(1, socket.MSG_PEEK) == b""
        except (OSError, ValueError):
            return True

    def start_run(self, body, *, checkpoint_id=None):
        predecessor = None
        queued = []
        continuing_edit = state_edit_continue(body)
        strategy = "reject" if continuing_edit else body.get("multitaskStrategy", "reject")
        deadline = monotonic() + ENQUEUE_WAIT_SECONDS
        selected, adapter, agent = catalog[body["entryId"]]
        # The run adapter owns a scoped SQLite saver regardless of optional
        # copy/replay version gates. Never make ordinary execution require them.
        rollback_supported = (not explicit and body["threadId"] is not None
                              and selected["framework"] == "langgraph")
        if strategy == "rollback" and not rollback_supported:
            return self.reply(409, {"error": "thread_rollback_unsupported"})
        thread = (body["entryId"], body["threadId"])
        with CONTROL:
            conflict = None
            owners = [(run_id, active) for run_id, active in ACTIVE.items()
                      if body["threadId"] is not None and (active["entryId"], active["threadId"]) == thread]
            if body["runId"] in ACTIVE:
                conflict = "run_active"
            elif thread in (FORGETTING | COPYING | CHECKPOINT_OPERATIONS) or (checkpoint_id is not None and thread in READING):
                conflict = "thread_busy"
            elif owners and strategy == "enqueue" and checkpoint_id is None:
                if sum(active["phase"] == "waiting" for _, active in owners) >= ENQUEUE_LIMIT:
                    conflict = "thread_queue_full"
                else:
                    # An expired middle waiter must not release a later request
                    # ahead of the still-running owner: retain EVERY predecessor.
                    queued = [active for _, active in owners]
            elif strategy == "rollback":
                if owners:
                    if (checkpoint_id is not None or len(owners) != 1
                            or owners[0][1]["phase"] in ("waiting", "finishing")):
                        conflict = "thread_busy"
                    else:
                        predecessor = owners[0]
            elif owners:
                if (checkpoint_id is not None or strategy != "interrupt"
                        or len(owners) != 1 or owners[0][1]["phase"] in ("waiting", "finishing")):
                    conflict = "thread_busy"
                else:
                    predecessor = owners[0]
            if conflict is None:
                record = {"entryId": body["entryId"], "threadId": body["threadId"],
                          "phase": "waiting" if predecessor or queued else "reserved", "done": Event(),
                          "requested": False, "injected": False, "cancelled": False,
                          "rollbackSupported": rollback_supported, "rollback": False,
                          "stateEditCompleted": False}
                # Reserve the successor before cancellation; no admission/forget gap.
                ACTIVE[body["runId"]] = record
                if predecessor is not None:
                    if strategy == "rollback":
                        # Same flag and settlement path as scoped action=rollback.
                        predecessor[1]["rollback"] = True
                    request_cancel(*predecessor)
                if checkpoint_id is not None:
                    CHECKPOINT_OPERATIONS.add(thread)
        if conflict is not None:
            return self.reply(409, {"error": conflict})
        pg_lock = None
        try:
            # Keep every predecessor even when a middle waiter is cancelled or
            # expires. Cancellation settles only its own admission; it cannot let
            # later requests overtake the active owner or its cleanup/rollback.
            dependencies = queued if queued else ([predecessor[1]] if predecessor is not None else [])
            timed_out = disconnected = False
            with ADMISSION:
                while not record["requested"] and not all(earlier["done"].is_set() for earlier in dependencies):
                    if queued:
                        # A queued request waits for its predecessors, however long they run, while its client
                        # stays connected; a closed client leaves the queue and later waiters keep their order.
                        if self.client_gone():
                            disconnected = True
                            break
                        ADMISSION.wait(ENQUEUE_POLL_SECONDS)
                        continue
                    remaining = deadline - monotonic()
                    if remaining <= 0:
                        timed_out = True
                        break
                    ADMISSION.wait(remaining)
                cancelled = record["requested"] or disconnected
                record["phase"] = "finishing" if cancelled else "reserved"
            if disconnected:
                record["cancelled"] = True
                return  # Nobody is listening: no frame, capture, thread directory, saver or execution.
            if cancelled:
                record["cancelled"] = True
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.emit("cancelled", {})
                return  # No capture, thread directory, saver or adapter execution.
            if timed_out:
                return self.reply(409, {"error": "thread_busy"})
            if predecessor is not None and not predecessor[1]["cancelled"]:
                failure = "thread_rollback_failed" if strategy == "rollback" else "thread_interrupt_failed"
                return self.reply(409, {"error": failure})
            if persistence.active_target() is not None and body["threadId"] is not None:
                # Another bridge process sharing this database may be running the same thread: wait for its lock.
                try:
                    pg_lock = persistence.acquire_thread_lock(
                        persistence.active_target(), persistence.active_deployment(), body["entryId"], body["threadId"],
                        abandoned=lambda: record["requested"] or self.client_gone())
                except persistence.AdmissionAbandoned:
                    record["cancelled"] = True
                    if not record["requested"]:
                        return  # The client left: nobody is listening.
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    return self.emit("cancelled", {})
                except persistence.AdmissionTimeout:
                    return self.reply(409, {"error": "thread_busy"})
                except persistence.PersistenceConfigError:
                    return self.reply(503, {"error": "adapter_unavailable"})
            # Capture only after admission, with no earlier owner still executing.
            # Replay and update_state can mutate a selected historical root's writes.
            resume = body["resume"]
            # Validate selector shape here; capture checks root/thread ownership.
            # The adapter still validates declared channels/nodes before any write.
            fields = (resume.get("__omega_command__") if isinstance(resume, dict)
                      and set(resume) == {"__omega_command__"} else None)
            edit_checkpoint_id = (fields["checkpoint_id"] if isinstance(fields, dict)
                and not set(fields) - {"update", "as_node", "checkpoint_id", "continue"}
                and isinstance(fields.get("update"), dict)
                and isinstance(fields.get("checkpoint_id"), str) and fields["checkpoint_id"] else None)
            snapshot = (checkpoint_rollback(body, DATA_ROOT, checkpoint_id=checkpoint_id,
                                            edit_checkpoint_id=edit_checkpoint_id)
                        if rollback_supported else nullcontext(None))
            started = False
            try:
                with snapshot as restore:
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    if body.get("keptTemporaryThread") is True:
                        self.send_header("Omega-Bridge-Thread-Id", body["threadId"])  # Before the first event: the kept thread's id.
                    self.end_headers()
                    started = True
                    try:
                        terminal = _run_on_bridge_loop(self.execute(body, record, checkpoint_id=checkpoint_id))
                    finally:
                        with CONTROL:
                            record["phase"] = "finishing"
                            rollback = record["rollback"]
                        if rollback or (continuing_edit and not record["stateEditCompleted"]):
                            # ANY failed edit phase can touch selected-base writes,
                            # regardless of the exception/error code. Once the adapter
                            # completes the edit, continuation failures retain its head
                            # unless the caller explicitly requested rollback.
                            restore()
                record["cancelled"] = terminal is not None and terminal[0] == "cancelled"
                if terminal is not None:
                    self.emit(*terminal)
            except (BrokenPipeError, ConnectionResetError):
                raise
            except (Exception, asyncio.CancelledError):
                record["cancelled"] = False
                if started:
                    self.emit("error", {"message": "Checkpoint settlement failed", "code": "checkpoint_rollback_failed"})
                else:
                    self.reply(500, {"error": "checkpoint_rollback_failed"})
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            if pg_lock is not None:
                pg_lock.release()
            with CONTROL:
                if ACTIVE.get(body["runId"]) is record:
                    del ACTIVE[body["runId"]]
                    if checkpoint_id is not None:
                        CHECKPOINT_OPERATIONS.remove(thread)
                record["done"].set()
                ADMISSION.notify_all()

    def erase_deployment(self):
        # Postgres only. Idle means no run, copy, rollback or forget anywhere; CONTROL stays held so nothing is
        # admitted until the schema is gone (a request that arrives meanwhile simply waits on the lock).
        with CONTROL:
            if FORGETTING or COPYING or CHECKPOINT_OPERATIONS or ACTIVE:
                return self.reply(409, {"error": "thread_busy"})
            try:
                _run_on_bridge_loop(erase_deployment(DATA_ROOT))
                response = (200, {"status": "erased"})
            except UnsafeThreadPath:
                response = (409, {"error": "unsafe_thread_path"})
            except (Exception, asyncio.CancelledError):
                response = (500, {"error": "deployment_erase_failed"})
        self.reply(*response)

    def do_DELETE(self):
        if self.path == "/omega-bridge/v1/deployment" and persistence.active_target() is not None:
            return self.erase_deployment()
        prefix = "/omega-bridge/v1/threads/"
        if not self.path.startswith(prefix):
            return self.reply(404, {"error": "Not found"})
        try:
            encoded = self.path[len(prefix):]
            if any(char in encoded for char in "/?#") or re.search(r"%(?![0-9a-fA-F]{2})", encoded):
                raise ValueError("Invalid forget path")
            thread_id = unquote(encoded, errors="strict")
            # This handler only reads Content-Length framing. Never treat an
            # unsupported/chunked selector as a bodyless catalog-wide deletion.
            if "Transfer-Encoding" in self.headers:
                raise ValueError("Invalid forget framing")
            length = int(self.headers.get("Content-Length", "0"))
            # Run admission accepts every string thread ID; do not narrow it here.
            if not 0 <= length <= 1048576:
                raise ValueError("Invalid forget request")
            # Bodyless legacy peers retain catalog-wide cleanup; Studio always names
            # the deleted entry so aliases sharing a session cannot erase each other.
            entry_ids = sorted(catalog)
            if length:
                body = json.loads(self.rfile.read(length))
                if (not isinstance(body, dict) or set(body) != {"entryId"}
                        or not isinstance(body["entryId"], str) or body["entryId"] not in catalog):
                    raise ValueError("Invalid forget entry")
                entry_ids = [body["entryId"]]
        except (ValueError, TypeError, RecursionError):
            return self.reply(400, {"error": "invalid_forget_request"})
        threads = {(entry_id, thread_id) for entry_id in entry_ids}
        with CONTROL:
            busy = bool(threads & (FORGETTING | COPYING | CHECKPOINT_OPERATIONS | set(READING))) or any(
                (record["entryId"], record["threadId"]) in threads for record in ACTIVE.values())
            if not busy:
                FORGETTING.update(threads)
        if busy:
            return self.reply(409, {"error": "thread_busy"})
        try:
            if any("loadError" in catalog[entry_id][0] for entry_id in entry_ids):
                response = (503, {"error": "adapter_unavailable"})
            else:
                _run_on_bridge_loop(self.forget(thread_id, entry_ids))
                response = (200, {"status": "forgotten"})
        except UnsafeThreadPath:
            response = (409, {"error": "unsafe_thread_path"})
        except (Exception, asyncio.CancelledError):
            response = (500, {"error": "thread_forget_failed"})
        finally:
            with CONTROL:
                FORGETTING.difference_update(threads)
        self.reply(*response)


ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
