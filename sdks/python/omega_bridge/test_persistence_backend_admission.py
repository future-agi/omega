"""Cross-process run admission under Postgres: a per-thread advisory lock, real Postgres (userspace pgserver).

Fixture-class evidence: real OS processes and a real Postgres, no model and no external network.
Run: python test_persistence_backend_admission.py   (PASS/FAIL lines, exit code 1 on any FAIL)
"""
from __future__ import annotations

import http.client
import json
import os
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve()
PYTHON_ROOT = HERE.parents[1]
FAILED = []
SEEN = []
GRAPH = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    n: int

def bump(state):
    return {"n": state["n"] + 1}

builder = StateGraph(State)
builder.add_node("bump", bump)
builder.add_edge(START, "bump")
builder.add_edge("bump", END)
agent = builder.compile()
'''


EXPECTED = ['ADMISSION-CONTROL-DETECTOR-SEES-OVERLAP-WITHOUT-LOCK', 'ADMISSION-TWO-PROCESSES-NEVER-HOLD-AT-ONCE', 'ADMISSION-HOLDER-ACQUIRED', 'ADMISSION-LOCK-HELD-BY-OTHER-PROCESS-BLOCKS', 'ADMISSION-KILL9-RELEASES-PROMPTLY', 'ADMISSION-KEY-IS-DEPLOYMENT-ENTRY-THREAD', 'ADMISSION-WAITER-TIMEOUT-FIRES', 'ADMISSION-DEFAULT-WAIT-IS-30-SECONDS', 'ADMISSION-ABANDONED-WAITER-STOPS-WAITING', 'ADMISSION-RELEASE-FREES-LOCK-AND-IS-IDEMPOTENT', 'ADMISSION-UNREACHABLE-ERROR-REDACTED', 'ADMISSION-BRIDGE-OTHER-THREAD-NOT-BLOCKED', 'ADMISSION-BRIDGE-RUN-WAITS-FOR-OTHER-PROCESS-LOCK', 'ADMISSION-BRIDGE-RUN-PROCEEDS-AFTER-RELEASE', 'ADMISSION-BRIDGE-RUN-END-RELEASES-LOCK', 'ADMISSION-BRIDGE-30S-WAITER-TIMEOUT-IS-THREAD-BUSY', 'ADMISSION-NO-CONTENTION-DIFFERENT-THREAD', 'ADMISSION-NO-CONTENTION-DIFFERENT-ENTRY', 'ADMISSION-NO-CONTENTION-DIFFERENT-DEPLOYMENT']


def check(name, condition):
    print(("PASS " if condition else "FAIL ") + name, flush=True)
    SEEN.append(name)
    if not condition:
        FAILED.append(name)


def connect(uri):
    import psycopg
    return psycopg.connect(uri, autocommit=True)


# ---- child modes: run as separate OS processes -------------------------------------------------------------------

def worker(mode, uri, deployment, entry, thread, rounds):
    """Take the admission lock `rounds` times; while holding it, assert nobody else is recorded as holding it."""
    sys.path.insert(0, str(PYTHON_ROOT))
    from omega_bridge import persistence as p
    target = p.resolve_postgres_target({"POSTGRES_URI": uri})
    book = connect(uri)
    me = f"pid{os.getpid()}"
    for _ in range(int(rounds)):
        lock = p.acquire_thread_lock(target, deployment, entry, thread, timeout=60) if mode == "lock" else None
        try:
            book.execute("INSERT INTO admission_holds (proc) VALUES (%s)", (me,))
            others = book.execute("SELECT count(*) FROM admission_holds").fetchone()[0]
            if others != 1:
                book.execute("INSERT INTO admission_violations (proc, holders) VALUES (%s, %s)", (me, others))
            time.sleep(0.02)
            book.execute("DELETE FROM admission_holds WHERE proc=%s", (me,))
        finally:
            if lock is not None:
                lock.release()
    return 0


def holder(uri, deployment, entry, thread):
    sys.path.insert(0, str(PYTHON_ROOT))
    from omega_bridge import persistence as p
    target = p.resolve_postgres_target({"POSTGRES_URI": uri})
    keep = p.acquire_thread_lock(target, deployment, entry, thread, timeout=10)  # noqa: F841 (a dropped handle would release)
    print("HELD", flush=True)
    time.sleep(120)
    return 0


# ---- parent -------------------------------------------------------------------------------------------------------

def spawn(*arguments, **options):
    return subprocess.Popen([sys.executable, str(HERE), *arguments], text=True, **options)


def bridge(uri, data, project):
    """The real bootstrap.py on Postgres, as a child process (the way Studio starts it)."""
    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]
    token = secrets.token_urlsafe(16)
    entry = str(PYTHON_ROOT / "omega_bridge" / "bootstrap.py")
    code = (f"import sys,runpy;sys.path.insert(0,{str(PYTHON_ROOT)!r});sys.argv=[{entry!r}];"
            "runpy.run_path(sys.argv[0],run_name='__main__')")
    env = {"PATH": os.defpath, "HOME": str(data), "OMEGA_BRIDGE_PORT": str(port), "OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "OMEGA_BRIDGE_TOKEN": token,
           "OMEGA_BRIDGE_DATA": str(data / "data"), "OMEGA_BRIDGE_PROTOCOL": "omega-bridge/1", "POSTGRES_URI": uri}
    process = subprocess.Popen([sys.executable, "-B", "-c", code], cwd=project, env=env,
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def request(method, endpoint, body=None, timeout=60):
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
        try:
            connection.request(method, "/omega-bridge/v1/" + endpoint, json.dumps(body) if body is not None else None,
                               {"Authorization": "Bearer " + token, "Content-Type": "application/json"})
            response = connection.getresponse()
            return response.status, response.read().decode()
        finally:
            connection.close()

    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        try:
            if request("GET", "health", timeout=2)[0] == 200:
                return process, request
        except (OSError, http.client.HTTPException):
            time.sleep(0.1)
    process.kill()
    raise RuntimeError("bridge_child_not_ready")


def run_body(run_id, thread):
    return {"runId": run_id, "entryId": "chosen", "threadId": thread, "input": {"n": 1}, "previous": None,
            "history": [], "resume": None, "traceparent": "", "contentLane": True}


def main(uri):
    from omega_bridge import persistence as p

    target = p.resolve_postgres_target({"POSTGRES_URI": uri})
    book = connect(uri)
    book.execute("CREATE TABLE admission_holds (proc text)")
    book.execute("CREATE TABLE admission_violations (proc text, holders int)")

    # (1) Two OS processes, same deployment/entry/thread, never hold the lock at once.
    def two_processes(mode):
        book.execute("DELETE FROM admission_holds")
        book.execute("DELETE FROM admission_violations")
        children = [spawn("--worker", mode, uri, "dep", "entry", "thread", "25") for _ in range(2)]
        codes = [child.wait(timeout=120) for child in children]
        return codes, book.execute("SELECT count(*) FROM admission_violations").fetchone()[0]

    codes, violations = two_processes("nolock")
    check("ADMISSION-CONTROL-DETECTOR-SEES-OVERLAP-WITHOUT-LOCK", codes == [0, 0] and violations > 0)
    codes, violations = two_processes("lock")
    check("ADMISSION-TWO-PROCESSES-NEVER-HOLD-AT-ONCE", codes == [0, 0] and violations == 0)

    # (2) kill -9 of the holder frees the lock promptly (a session lock dies with its connection).
    child = spawn("--holder", uri, "dep", "entry", "thread", stdout=subprocess.PIPE)
    try:
        check("ADMISSION-HOLDER-ACQUIRED", child.stdout.readline().strip() == "HELD")
        try:
            p.acquire_thread_lock(target, "dep", "entry", "thread", timeout=0.3)
            blocked = False
        except p.AdmissionTimeout:
            blocked = True
        check("ADMISSION-LOCK-HELD-BY-OTHER-PROCESS-BLOCKS", blocked)
        child.send_signal(signal.SIGKILL)
        child.wait(timeout=10)
        started = time.monotonic()
        lock = p.acquire_thread_lock(target, "dep", "entry", "thread", timeout=10)
        elapsed = time.monotonic() - started
        lock.release()
        check("ADMISSION-KILL9-RELEASES-PROMPTLY", elapsed < 5)
    finally:
        child.kill()

    # (3) Different threads, entries and deployments do not contend; same triple does.
    held = p.acquire_thread_lock(target, "dep", "entry", "thread", timeout=1)
    try:
        others = {"thread": ("dep", "entry", "other-thread"), "entry": ("dep", "other-entry", "thread"),
                  "deployment": ("other-dep", "entry", "thread")}
        for label, triple in others.items():
            started = time.monotonic()
            other = p.acquire_thread_lock(target, *triple, timeout=5)
            other.release()
            check(f"ADMISSION-NO-CONTENTION-DIFFERENT-{label.upper()}", time.monotonic() - started < 2)
        check("ADMISSION-KEY-IS-DEPLOYMENT-ENTRY-THREAD",
              len({p.thread_lock_key("dep", "entry", "thread"), p.thread_lock_key("other-dep", "entry", "thread"),
                   p.thread_lock_key("dep", "other-entry", "thread"), p.thread_lock_key("dep", "entry", "other")}) == 4
              and p.thread_lock_key("dep", "ab", "c") != p.thread_lock_key("dep", "a", "bc")
              and -2**63 <= p.thread_lock_key("dep", "entry", "thread") < 2**63)

        # (4) The waiter timeout fires: AdmissionTimeout after about the given time, not before, not much later.
        started = time.monotonic()
        try:
            p.acquire_thread_lock(target, "dep", "entry", "thread", timeout=1.0)
            fired = False
        except p.AdmissionTimeout:
            fired = True
        waited = time.monotonic() - started
        check("ADMISSION-WAITER-TIMEOUT-FIRES", fired and 0.9 <= waited < 3)
        check("ADMISSION-DEFAULT-WAIT-IS-30-SECONDS", p.ADMISSION_WAIT_SECONDS == 30)
        started = time.monotonic()
        try:
            p.acquire_thread_lock(target, "dep", "entry", "thread", timeout=30,
                                  abandoned=lambda: time.monotonic() - started > 0.5)
            gave_up = False
        except p.AdmissionTimeout:
            gave_up = True
        check("ADMISSION-ABANDONED-WAITER-STOPS-WAITING", gave_up and time.monotonic() - started < 3)
    finally:
        held.release()
    again = p.acquire_thread_lock(target, "dep", "entry", "thread", timeout=1)
    again.release()
    again.release()  # idempotent
    check("ADMISSION-RELEASE-FREES-LOCK-AND-IS-IDEMPOTENT", True)

    # Errors carry a fixed code plus host only, never the URI.
    bad = p.resolve_postgres_target({"POSTGRES_URI": "postgresql://leaky:hunter2pw@127.0.0.1:1/none"})
    try:
        p.acquire_thread_lock(bad, "dep", "entry", "thread", timeout=1)
        check("ADMISSION-UNREACHABLE-ERROR-REDACTED", False)
    except p.PersistenceConfigError as error:
        text = str(error) + repr(error) + repr(error.args)
        check("ADMISSION-UNREACHABLE-ERROR-REDACTED", "hunter2pw" not in text and "leaky" not in text and "127.0.0.1" in text)

    # (5) The real bootstrap child takes the lock around a run (deployment = its data directory).
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        project = root / "project"
        project.mkdir()
        (project / "selected.py").write_text(GRAPH)
        (project / "langgraph.json").write_text(json.dumps({"graphs": {"chosen": "./selected.py:agent"}}))
        deployment = str((root / "data").resolve())
        process, request = bridge(uri, root, project)
        try:
            outside = p.acquire_thread_lock(target, deployment, "chosen", "busy", timeout=1)
            started = time.monotonic()
            free = request("POST", "runs", run_body("free", "elsewhere"))
            check("ADMISSION-BRIDGE-OTHER-THREAD-NOT-BLOCKED", free[0] == 200 and '"n": 2' in free[1]
                  and time.monotonic() - started < 10)
            import threading
            result = {}
            waiter = threading.Thread(target=lambda: result.update(r=request("POST", "runs", run_body("wait", "busy"))))
            started = time.monotonic()
            waiter.start()
            time.sleep(2.5)
            check("ADMISSION-BRIDGE-RUN-WAITS-FOR-OTHER-PROCESS-LOCK", waiter.is_alive())
            outside.release()
            waiter.join(timeout=20)
            check("ADMISSION-BRIDGE-RUN-PROCEEDS-AFTER-RELEASE", result.get("r", (0, ""))[0] == 200
                  and '"n": 2' in result["r"][1] and time.monotonic() - started >= 2.5)
            freed = p.acquire_thread_lock(target, deployment, "chosen", "busy", timeout=2)
            freed.release()
            check("ADMISSION-BRIDGE-RUN-END-RELEASES-LOCK", True)
            outside = p.acquire_thread_lock(target, deployment, "chosen", "stuck", timeout=1)
            started = time.monotonic()
            refused = request("POST", "runs", run_body("late", "stuck"), timeout=90)
            waited = time.monotonic() - started
            check("ADMISSION-BRIDGE-30S-WAITER-TIMEOUT-IS-THREAD-BUSY",
                  refused == (409, '{"error": "thread_busy"}') and 29 <= waited < 40)
            outside.release()
        finally:
            process.kill()
            process.wait(timeout=10)
    return 1 if FAILED else 0


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--worker":
        sys.exit(worker(*sys.argv[2:]))
    if len(sys.argv) > 1 and sys.argv[1] == "--holder":
        sys.exit(holder(*sys.argv[2:]))
    sys.path.insert(0, str(PYTHON_ROOT))
    import pgserver
    with tempfile.TemporaryDirectory() as directory:
        server = pgserver.get_server(directory)
        try:
            code = main(server.get_uri())
        except Exception as error:  # a missing API must show as a FAIL, not a bare traceback
            print("FAIL ADMISSION-SUITE-ABORTED " + type(error).__name__ + ": " + str(error)[:200])
            code = 1
            for name in EXPECTED:
                if name not in SEEN:
                    print("FAIL " + name + " (not reached)")
        finally:
            server.cleanup()
    sys.exit(code)
