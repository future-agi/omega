"""Standalone CLOUD-ONLY fixture cases, not a replacement acceptance kit.

python -I -B /absolute/fixture/tests/test_openai_agents.py \
  --bridge-root /trusted/sdks/python \
  --bootstrap /trusted/sdks/python/omega_bridge/bootstrap.py --out /proof/results.json

--bridge-root is the directory CONTAINING omega_bridge. No tests execute on import.
All assertions/logs are fixed strings or booleans; raw responses stay in memory.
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
import time
from types import ModuleType

FIXTURE = Path(__file__).resolve().parents[1]
PROJECT = FIXTURE / "project"
QUICKSTART_SHA = "570574ec7229d69428aff15f74ba0ce42fab98bab3421295c5e36e8c53f78eb6"
ADAPTER_MODULE = "omega_bridge.adapters.openai_agents"
ENTRY = "quickstart.agent"
PROTOCOL = "omega-bridge/1"
TERMINALS = {"final", "error", "interrupt"}


class ProductFailure(Exception):
    pass


class DependencyFailure(Exception):
    pass


class FixtureSetupFailure(Exception):
    pass


def check(condition):
    if not condition:
        raise ProductFailure("fixed_contract_assertion_failed")


def source_hash():
    return hashlib.sha256((PROJECT / "quickstart.py").read_bytes()).hexdigest()


class Context:
    def __init__(self, args):
        self.root = Path(args.bridge_root).resolve()
        self.bootstrap = Path(args.bootstrap).resolve()
        self.seam = None

    def sdk(self):
        if self.seam is not None:
            return self.seam
        try:
            for package, version in (("openai-agents", "0.24.0"), ("openai", "3.0.0")):
                if importlib.metadata.version(package) != version:
                    raise DependencyFailure("pinned_sdk_version_required")
            spec = importlib.util.spec_from_file_location(
                "_p51_fixture_model", FIXTURE / "model_standin.py"
            )
            seam = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(seam)
            seam.deny_external_network()
            seam.install_model_seam()
            self.seam = seam
        except Exception:
            raise DependencyFailure("pinned_sdk_environment_unavailable") from None
        return self.seam

    def product(self, require_sdk=True, require_adapter=True):
        if require_sdk:
            self.sdk()
        if self.bootstrap != self.root / "omega_bridge" / "bootstrap.py":
            raise DependencyFailure("trusted_bootstrap_root_mismatch")
        if not self.bootstrap.is_file():
            raise DependencyFailure("trusted_bootstrap_missing")
        if not (self.root / "omega_bridge" / "registry.py").is_file():
            raise DependencyFailure("p3_slice2_registry_not_composed")
        if require_adapter and not (self.root / "omega_bridge" / "adapters" / "openai_agents.py").is_file():
            raise ProductFailure("openai_agents_adapter_not_composed")
        if str(self.root) not in sys.path:
            sys.path.insert(0, str(self.root))

    def adapter(self):
        self.product()
        try:
            module = importlib.import_module(ADAPTER_MODULE)
            check(Path(module.__file__).resolve() ==
                  self.root / "omega_bridge" / "adapters" / "openai_agents.py")
            return module
        except ProductFailure:
            raise
        except Exception:
            raise ProductFailure("trusted_adapter_import_failed") from None


def child_env(data, token, port):
    # Construct, rather than copy, environment: no inherited provider keys/proxies.
    return {
        "PATH": os.defpath, "LANG": "C.UTF-8", "HOME": str(data.parent),
        "TMPDIR": str(data.parent), "OMEGA_BRIDGE_PORT": str(port),
        "OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "OMEGA_BRIDGE_TOKEN": token, "OMEGA_BRIDGE_DATA": str(data),
        "OMEGA_BRIDGE_PROTOCOL": PROTOCOL,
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
        # On the P3-ready RED baseline, discover through the real child even if
        # the OpenAI adapter is absent. Do not turn C1-C3 into import-unit aliases.
        self.ctx.product(require_adapter=False)
        self.data.mkdir(parents=True, exist_ok=True)
        self.process = subprocess.Popen(
            [sys.executable, "-I", "-B", str(FIXTURE / "runtime_child.py"),
             "--bridge-root", str(self.ctx.root), "--bootstrap", str(self.ctx.bootstrap)],
            cwd=PROJECT, env=child_env(self.data, self.token, self.port),
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        deadline = time.monotonic() + 15
        try:
            while time.monotonic() < deadline:
                if self.process.poll() is not None:
                    raise RuntimeError("real_child_exited_before_health")
                try:
                    status, health = self.get("health")
                    if status == 200 and health.get("ready") is True:
                        return self
                except (OSError, http.client.HTTPException):
                    pass
                time.sleep(0.05)
            raise RuntimeError("real_child_health_timeout")
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def __exit__(self, *unused):
        if self.process is not None and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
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
                frames, event, data = [], None, []
                # Read through EOF, including after terminal, to detect later frames.
                for raw in response:
                    check(len(raw) <= 1048576)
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
                check(not data)
                return status, frames
            payload = response.read(1048577)
            check(len(payload) <= 1048576)
            return status, json.loads(payload)
        finally:
            connection.close()

    def get(self, endpoint):
        return self.request("GET", endpoint)

    def run(self, input, thread="fixture-thread", content=True, resume=None):
        return self.request("POST", "runs", {
            "runId": "run-" + secrets.token_hex(12), "entryId": ENTRY,
            "threadId": thread, "input": input, "previous": None, "history": [],
            "resume": resume, "traceparent": "00-" + "1" * 32 + "-" + "2" * 16 + "-01",
            "contentLane": content,
        })


def terminal(frames, kind="final"):
    check(bool(frames))
    check(sum(frame.get("kind") in TERMINALS for frame in frames) == 1)
    check(frames[-1].get("kind") == kind)
    return frames[-1]


def catalog(child):
    status, description = child.get("describe")
    check(status == 200 and description.get("protocol") == PROTOCOL)
    entries = description.get("entries")
    check(isinstance(entries, list) and len(entries) == 1)
    entry = entries[0]
    check(entry.get("id") == ENTRY and "loadError" not in entry)
    check(entry.get("framework") == "openai-agents" and entry.get("state") == "native")
    check(entry.get("interrupts") is False)
    check({"message", "update"}.issubset(entry.get("streams", [])))
    check(isinstance(entry.get("label"), str) and bool(entry["label"]))
    check(isinstance(entry.get("requiredEnv"), list))
    check(all(isinstance(name, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name)
              for name in entry["requiredEnv"]))
    return entry


def case_source(ctx):
    check(source_hash() == QUICKSTART_SHA)
    check(sorted(path.name for path in PROJECT.iterdir()) == ["quickstart.py"])
    for name, digest in (
        ("requirements.txt", "7b5fbea4e19e16b1ff448f2bc3a09abedff9b7bf3e2aa183555107336e737288"),
        ("LICENSE.upstream.txt", "13df7812ca53ecaae1cb4a868844bb598373047ae1d580e4debfbef1dd5b6915"),
    ):
        check(hashlib.sha256((FIXTURE / name).read_bytes()).hexdigest() == digest)


async def close_session(session):
    result = session.close()
    if inspect.isawaitable(result):
        await result


def case_sdk_control(ctx):
    seam = ctx.sdk()
    from agents import Agent, Runner, SQLiteSession

    async def exercise(directory):
        agent = Agent(name="Fixture control")
        first = "control-" + secrets.token_hex(12)
        for database, prompt, expected in (
            ("state.sqlite", first, seam.expected_reply(first, 1)),
            ("other.sqlite", "isolated-control", seam.expected_reply("isolated-control", 1)),
            ("state.sqlite", "continue-control", seam.expected_reply(first, 2)),
        ):
            session = SQLiteSession("control", db_path=str(Path(directory) / database))
            try:
                result = Runner.run_streamed(agent, prompt, session=session)
                events = [event async for event in result.stream_events()]
                check(result.final_output == expected)
                check(any(event.type == "raw_response_event" and
                          event.data.type == "response.output_text.delta" for event in events))
                check(any(event.type == "run_item_stream_event" for event in events))
            finally:
                await close_session(session)
    with tempfile.TemporaryDirectory(prefix="p51-sdk-") as directory:
        asyncio.run(exercise(directory))


def case_metadata(ctx):
    ctx.product(require_sdk=False)
    # Deny optional-SDK imports; no fake SDK modules and no project on sys.path.
    program = '''
import importlib, importlib.abc, sys
sys.path.insert(0, sys.argv[1])
class DenySDK(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname.split('.')[0] in ('agents', 'openai'):
            raise RuntimeError('optional_sdk_import_forbidden')
sys.meta_path.insert(0, DenySDK())
m = importlib.import_module('omega_bridge.adapters.openai_agents')
assert m.ADAPTER_ID == 'openai-agents'
assert m.IMPORT_ROOTS == ('agents',)
assert not any(n.split('.')[0] in ('agents', 'openai') for n in sys.modules)
'''
    with tempfile.TemporaryDirectory(prefix="p51-meta-") as directory:
        completed = subprocess.run(
            [sys.executable, "-I", "-B", "-c", program, str(ctx.root)],
            cwd=directory, env={"PATH": os.defpath, "HOME": directory}, timeout=20,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    check(completed.returncode == 0)


def case_discovery(ctx):
    adapter = ctx.adapter()
    from agents import Agent, Runner
    from agents.models.openai_provider import OpenAIProvider
    from omega_bridge.registry import Found
    class NativeSubclass(Agent):
        pass
    first, second = Agent(name="First"), NativeSubclass(name="Second")
    module = ModuleType("fixture_catalog")
    module.z_alias = first
    module.a_alias = first
    module.other = second
    module._private = Agent(name="Private")
    module.lookalike = type("Agent", (), {})()
    module.callable = lambda: None
    module.Agent = Agent
    check(Found._fields == ("agent", "entry"))
    forbidden_codes = {
        Agent.__init__.__code__, ctx.seam.HistoryModel.stream_response.__code__,
        ctx.seam.HistoryModel.get_response.__code__, OpenAIProvider.get_model.__code__,
    }
    for method in (Runner.run, Runner.run_streamed, Agent.__post_init__, asyncio.run,
                   asyncio.create_task, asyncio.BaseEventLoop.create_task,
                   asyncio.BaseEventLoop.run_until_complete):
        forbidden_codes.add(inspect.unwrap(method).__code__)
    calls = []
    def profile(frame, event, arg):
        if event == "call" and (frame.f_code in forbidden_codes or
                                (frame.f_code.co_name == "get_model" and
                                 frame.f_globals.get("__name__", "").startswith("agents"))):
            calls.append(True)
    previous = sys.getprofile()
    try:
        sys.setprofile(profile)
        found = adapter.find(module)
    finally:
        sys.setprofile(previous)
    check(not calls and isinstance(found, tuple) and len(found) == 2)
    check(all(isinstance(item, Found) for item in found))
    by_id = {item.entry["id"]: item.agent for item in found}
    check(set(by_id) == {"fixture_catalog.a_alias", "fixture_catalog.other"})
    check(by_id["fixture_catalog.a_alias"] is first and by_id["fixture_catalog.other"] is second)
    check(adapter.find(ModuleType("empty")) == ())
    check(all(item.entry["framework"] == "openai-agents" for item in found))


def case_asyncgen(ctx):
    adapter = ctx.adapter()
    from agents import Agent, SQLiteSession
    check(inspect.isasyncgenfunction(adapter.run))
    seen = set()
    def profile(frame, event, arg):
        if event == "call":
            name = frame.f_code.co_name
            if isinstance(frame.f_locals.get("self"), SQLiteSession):
                seen.add(name)
            if frame.f_globals.get("__name__", "").startswith("agents") and name in (
                "run_streamed", "stream_events",
            ):
                seen.add(name)
    async def exercise(directory):
        state = dict(runId="unit-run", entryId="unit.agent", threadId="unit-thread",
                     previous=None, history=[], resume=None, traceparent="",
                     contentLane=True, dataDir=str(Path(directory).resolve()))
        original = json.dumps(state, sort_keys=True)
        prompt = "unit-" + secrets.token_hex(12)
        generator = adapter.run(Agent(name="Unit"), prompt, state)
        check(inspect.isasyncgen(generator))
        try:
            frames = [frame async for frame in generator]
        finally:
            await generator.aclose()
        check(terminal(frames)["output"] == ctx.seam.expected_reply(prompt, 1))
        check(json.dumps(state, sort_keys=True) == original)
    with tempfile.TemporaryDirectory(prefix="p51-unit-") as directory:
        previous = sys.getprofile()
        try:
            sys.setprofile(profile)
            asyncio.run(exercise(directory))
        finally:
            sys.setprofile(previous)
    check({"__init__", "get_items", "add_items", "close", "run_streamed", "stream_events"} <= seen)


def case_c1(ctx):
    with tempfile.TemporaryDirectory(prefix="p51-c1-") as directory:
        with RuntimeChild(ctx, Path(directory) / "data") as child:
            catalog(child)
            status, health = child.get("health")
            check(status == 200 and health.get("ready") is True)


def case_c2_restart(ctx):
    seam = ctx.sdk()
    first = "restart-" + secrets.token_hex(24)
    other = "other-" + secrets.token_hex(24)
    with tempfile.TemporaryDirectory(prefix="p51-c2-") as directory:
        data = Path(directory) / "data"
        with RuntimeChild(ctx, data) as child:
            catalog(child)
            status, frames = child.run(first, thread="persisted-thread")
            check(status == 200 and terminal(frames)["output"] == seam.expected_reply(first, 1))
            old_process = child.process
        check(old_process.poll() is not None)
        # No model/bridge object or history crosses this process boundary.
        with RuntimeChild(ctx, data) as fresh:
            catalog(fresh)
            check(fresh.process is not old_process)
            status, frames = fresh.run("continue-after-restart", thread="persisted-thread")
            check(status == 200 and terminal(frames)["output"] == seam.expected_reply(first, 2))
            status, frames = fresh.run(other, thread="isolated-thread")
            check(status == 200 and terminal(frames)["output"] == seam.expected_reply(other, 1))
            status, frames = fresh.run("third-turn", thread="persisted-thread")
            check(status == 200 and terminal(frames)["output"] == seam.expected_reply(first, 3))


def case_c3(ctx):
    seam = ctx.sdk()
    prompt = "stream-" + secrets.token_hex(12)
    with tempfile.TemporaryDirectory(prefix="p51-c3-") as directory:
        with RuntimeChild(ctx, Path(directory) / "data") as child:
            catalog(child)
            status, frames = child.run(prompt)
            check(status == 200)
            final = terminal(frames)
            messages = [frame["text"] for frame in frames if frame["kind"] == "message"]
            updates = [frame for frame in frames if frame["kind"] == "update"]
            check(len(messages) >= 2 and bool(updates))
            check("".join(messages) == final["output"] == seam.expected_reply(prompt, 1))
            check(all(isinstance(frame.get("node"), str) and bool(frame["node"])
                      and "data" in frame for frame in updates))


def case_content_lane(ctx):
    seam = ctx.sdk()
    prompt = "private-fixture-" + secrets.token_hex(24)
    expected = seam.expected_reply(prompt, 1)
    pieces = (expected, expected[:len(expected) // 2], expected[len(expected) // 2:],
              hashlib.sha256(prompt.encode()).hexdigest(), prompt)
    with tempfile.TemporaryDirectory(prefix="p51-content-") as directory:
        with RuntimeChild(ctx, Path(directory) / "data") as child:
            catalog(child)
            status, frames = child.run(prompt, content=False)
            check(status == 200 and terminal(frames)["output"] == expected)
            check(not any(frame["kind"] == "message" for frame in frames))
            metadata = json.dumps([frame for frame in frames if frame["kind"] in ("update", "custom")])
            check(all(piece not in metadata for piece in pieces))
            # final.output is intentionally not a content-redaction claim.


def case_resume(ctx):
    with tempfile.TemporaryDirectory(prefix="p51-resume-") as directory:
        with RuntimeChild(ctx, Path(directory) / "data") as child:
            catalog(child)
            status, _ = child.run("unsupported-resume", resume={"approve": True})
            check(status == 400)


def case_error(ctx):
    seam = ctx.sdk()
    with tempfile.TemporaryDirectory(prefix="p51-error-") as directory:
        with RuntimeChild(ctx, Path(directory) / "data") as child:
            catalog(child)
            status, frames = child.run(seam.ERROR_INPUT)
            check(status == 200)
            error = terminal(frames, "error")
            check(isinstance(error.get("message"), str) and 0 < len(error["message"]) <= 300)
            check("\n" not in error["message"] and "\r" not in error["message"])
            check("code" in error and (error["code"] is None or isinstance(error["code"], str)))
            public = json.dumps(frames)
            check(seam.ERROR_INPUT not in public)
            check(error["code"] == "adapter_failed")


CASES = (
    ("P51-CONTROL-SOURCE", "control", case_source),
    ("P51-CONTROL-REAL-SDK", "control", case_sdk_control),
    ("P51-U-METADATA-NO-SDK", "unit", case_metadata),
    ("P51-U-DISCOVERY-IDENTITY", "unit", case_discovery),
    ("P51-U-ASYNCGEN-LIFECYCLE", "unit", case_asyncgen),
    ("P51-C1-REAL-CHILD-CATALOG", "runtime", case_c1),
    ("P51-C2-RESTART-ISOLATION", "runtime", case_c2_restart),
    ("P51-C3-MESSAGE-UPDATE-FINAL", "runtime", case_c3),
    ("P51-CONTENT-LANE-OFF", "runtime", case_content_lane),
    ("P51-UNSUPPORTED-RESUME", "runtime", case_resume),
    ("P51-NEUTRAL-SDK-ERROR", "runtime", case_error),
)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bridge-root", required=True)
    parser.add_argument("--bootstrap", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    ctx = Context(args)
    rows = []
    sdk_control_passed = False
    for case_id, layer, function in CASES:
        try:
            if layer != "control" and function is not case_metadata and not sdk_control_passed:
                raise DependencyFailure("real_sdk_control_must_pass_before_product_cases")
            # Suppress SDK logs; never serialize exception repr/traceback or frames.
            with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                try:
                    case_source(ctx)
                except ProductFailure:
                    raise FixtureSetupFailure("preexisting_fixture_integrity_failure") from None
                function(ctx)
                case_source(ctx)
            status, reason = "PASS", "named_assertions_satisfied"
        except DependencyFailure:
            status, reason = "DEPENDENCY_ERROR", "required_pinned_sdk_or_p3_composition_unavailable"
        except FixtureSetupFailure:
            status, reason = "SETUP_ERROR", "preexisting_fixture_integrity_failure"
        except ProductFailure:
            if layer == "control":
                status, reason = "SETUP_ERROR", "fixture_control_failed"
            else:
                status, reason = "RED", "fixed_contract_assertion_failed"
        except Exception:
            status, reason = "SETUP_ERROR", "fixture_or_unclassified_runtime_failure"
        if function is case_sdk_control:
            sdk_control_passed = status == "PASS"
        rows.append(dict(id=case_id, layer=layer, status=status, reason=reason))
        marker = "✓" if status == "PASS" else "×" if status == "RED" else "!"
        print(f"{marker} {case_id}", flush=True)
    # This is fixture output only; an unchanged external kit adjudicates acceptance.
    result = dict(
        schema="p51-openai-agents-fixture/1", protocol=PROTOCOL,
        seam="real-sdk-model-only-provider-override", cases=rows,
        claims_scope=["C1 real Python child discovery", "C2 native restart/isolation",
                      "C3 bridge message/update/final frames"],
        not_claimed=["Studio", "ordinary CLI activation", "values mapping", "C4-C8",
                     "cancel", "forget", "redeploy", "production", "approval durability"],
        all_pass=all(row["status"] == "PASS" for row in rows),
    )
    destination = Path(args.out).resolve()
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    if any(row["status"] in ("SETUP_ERROR", "DEPENDENCY_ERROR") for row in rows):
        return 2
    return 0 if result["all_pass"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
