"""Advisory-lock release on a failing run and on SIGKILL of the bridge child: real bootstrap child, real Postgres.

Fixture-class evidence: real OS processes and a real Postgres (userspace pgserver), no model, no external network.
Run: python test_persistence_backend_lock_release.py   (PASS/FAIL lines, exit code 1 on any FAIL)
"""
from __future__ import annotations

import importlib.util
import json
import signal
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve()
PYTHON_ROOT = HERE.parents[1]
FAILED, SEEN = [], []
EXPECTED = ["LOCK-RELEASE-RAISING-RUN-FREES-THREAD-LOCK", "LOCK-RELEASE-RAISING-RUN-NEXT-RUN-ADMITTED",
            "LOCK-RELEASE-RUN-HOLDS-LOCK-WHILE-RUNNING", "LOCK-RELEASE-SIGKILL-FREES-LOCK-PROMPTLY",
            "LOCK-RELEASE-NEXT-BRIDGE-RUN-ADMITTED-WITHIN-WAITER-CAP"]
RAISING = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    n: int

def boom(state):
    raise ValueError("forced failure mid-run")

builder = StateGraph(State)
builder.add_node("boom", boom)
builder.add_edge(START, "boom")
builder.add_edge("boom", END)
agent = builder.compile()
'''
SLOW = '''import time
from typing import TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    n: int

def slow(state):
    time.sleep(120)
    return {"n": state["n"] + 1}

builder = StateGraph(State)
builder.add_node("slow", slow)
builder.add_edge(START, "slow")
builder.add_edge("slow", END)
agent = builder.compile()
'''


def check(name, condition):
    print(("PASS " if condition else "FAIL ") + name, flush=True)
    SEEN.append(name)
    if not condition:
        FAILED.append(name)


def load_admission():
    spec = importlib.util.spec_from_file_location("admission_helpers", HERE.with_name("test_persistence_backend_admission.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def project(root, name, source):
    directory = root / name
    directory.mkdir()
    (directory / "selected.py").write_text(source)
    (directory / "langgraph.json").write_text(json.dumps({"graphs": {"chosen": "./selected.py:agent"}}))
    return directory


def main(uri):
    sys.path.insert(0, str(PYTHON_ROOT))
    from omega_bridge import persistence as p
    A = load_admission()
    target = p.resolve_postgres_target({"POSTGRES_URI": uri})
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        # A run that raises mid-way releases the thread lock.
        raising = project(root, "raising", RAISING)
        deployment = str((root / "data").resolve())
        process, request = A.bridge(uri, root, raising)
        try:
            status, body = request("POST", "runs", A.run_body("r1", "t-raise"), timeout=60)
            try:
                lock = p.acquire_thread_lock(target, deployment, "chosen", "t-raise", timeout=2)
                lock.release()
                freed = True
            except p.AdmissionTimeout:
                freed = False
            check("LOCK-RELEASE-RAISING-RUN-FREES-THREAD-LOCK", freed)
            started = time.monotonic()
            again = request("POST", "runs", A.run_body("r2", "t-raise"), timeout=60)
            check("LOCK-RELEASE-RAISING-RUN-NEXT-RUN-ADMITTED", again[0] != 409 and time.monotonic() - started < 25)
        finally:
            process.terminate()
            process.wait(timeout=10)
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        slow = project(root, "slow", SLOW)
        deployment = str((root / "data").resolve())
        process, request = A.bridge(uri, root, slow)
        result = {}
        runner = threading.Thread(target=lambda: result.update(r=_safe(request, A.run_body("s1", "t-kill"))), daemon=True)
        runner.start()
        deadline, held = time.monotonic() + 30, False
        while time.monotonic() < deadline and not held:
            try:
                p.acquire_thread_lock(target, deployment, "chosen", "t-kill", timeout=0.3).release()
                time.sleep(0.2)
            except p.AdmissionTimeout:
                held = True
        check("LOCK-RELEASE-RUN-HOLDS-LOCK-WHILE-RUNNING", held)
        process.send_signal(signal.SIGKILL)
        process.wait(timeout=10)
        started = time.monotonic()
        try:
            p.acquire_thread_lock(target, deployment, "chosen", "t-kill", timeout=10).release()
            freed = time.monotonic() - started < 10
        except p.AdmissionTimeout:
            freed = False
        check("LOCK-RELEASE-SIGKILL-FREES-LOCK-PROMPTLY", freed)
        quick = project(root, "quick", A.GRAPH)
        process2, request2 = A.bridge(uri, root, quick)
        try:
            started = time.monotonic()
            status, body = request2("POST", "runs", A.run_body("s2", "t-kill"), timeout=60)
            check("LOCK-RELEASE-NEXT-BRIDGE-RUN-ADMITTED-WITHIN-WAITER-CAP",
                  status == 200 and '"n": 2' in body and time.monotonic() - started < p.ADMISSION_WAIT_SECONDS)
        finally:
            process2.terminate()
            process2.wait(timeout=10)
    for name in EXPECTED:
        if name not in SEEN:
            check(name, False)
    return 1 if FAILED else 0


def _safe(request, body):
    try:
        return request("POST", "runs", body, timeout=200)
    except Exception as error:
        return (0, type(error).__name__)


if __name__ == "__main__":
    sys.path.insert(0, str(PYTHON_ROOT))
    import pgserver
    with tempfile.TemporaryDirectory() as directory:
        server = pgserver.get_server(directory)
        try:
            code = main(server.get_uri())
        except Exception as error:
            print("FAIL LOCK-RELEASE-SUITE-ABORTED " + type(error).__name__ + ": " + str(error)[:200])
            code = 1
            for name in EXPECTED:
                if name not in SEEN:
                    print("FAIL " + name + " (not reached)")
        finally:
            server.cleanup()
    sys.exit(code)
