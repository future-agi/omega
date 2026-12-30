"""Cloud-only, keyless CrewAI proof. Parent and real-bootstrap child modes.

Only the default model factory is replaced. SDK Flow/Crew/Agent/Task/tool loader,
executor, registry and bootstrap remain real. Observers forward native frames
unchanged and never hydrate state or emit Flow/method events.
"""
import argparse
import hashlib
import http.client
import importlib.metadata
import inspect
import json
import os
from pathlib import Path
import runpy
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback
import xml.etree.ElementTree as ET

AUDIT_PATH = os.environ.get("CREWAI_NETWORK_AUDIT")


def deny_external_network(event, args):
    denied = (event == "socket.connect" and
              (not isinstance(args[1], tuple) or args[1][0] not in ("127.0.0.1", "::1")))
    denied = denied or (event == "socket.getaddrinfo" and args[0] not in ("127.0.0.1", "::1", None))
    if denied:
        if AUDIT_PATH:
            hostname = args[0] if event == "socket.getaddrinfo" else (
                args[1][0] if isinstance(args[1], tuple) else None)
            if isinstance(hostname, bytes):
                hostname = hostname.decode("ascii", errors="replace")
            if not (isinstance(hostname, str) and len(hostname) <= 253
                    and all(char.isascii() and (char.isalnum() or char in ".-_:")
                            for char in hostname)):
                hostname = "<non-hostname>"
            modules = []
            frame = sys._getframe(1)
            depth = 0
            while frame is not None and depth < 128:
                name = frame.f_globals.get("__name__")
                if (isinstance(name, str) and len(name) <= 200
                        and all(part.isidentifier() for part in name.split("."))
                        and (not modules or modules[-1] != name)):
                    modules.append(name)
                frame = frame.f_back
                depth += 1
            truncated = frame is not None
            del frame
            # Nearest caller outside the socket module; trail is nearest-first.
            top_module = next((name for name in modules if name not in ("socket", "__main__")), None)
            with open(AUDIT_PATH, "a") as audit:
                audit.write(json.dumps({"event": event, "denied": True,
                                        "hostname": hostname, "top_module": top_module,
                                        "modules": modules, "stack_truncated": truncated}) + "\n")
        raise RuntimeError("fixture_external_network_forbidden")


sys.addaudithook(deny_external_network)

TELEMETRY = {"OTEL_SDK_DISABLED": "1", "CREWAI_DISABLE_TELEMETRY": "1",
             "CREWAI_DISABLE_TRACKING": "1", "CREWAI_TRACING_ENABLED": "false"}
for _key, _value in TELEMETRY.items():
    os.environ[_key] = _value

FROZEN = {}
# bootstrap.py, like registry.py: RED is the frozen CORE_BASE file, HEAD the current file.
BOOT_RED = "d0f38d624cdfa76f64f981832d6bc2435be6ddfec163f31e92c550aede8d6bc2"
BOOT_HEAD = "d7bef7c03b45d273e199f1ca36ea209e44072b32ba31a034f9964152e6463df5"
BOOTSTRAP_SHA256 = {"RED": BOOT_RED, "HEAD": BOOT_HEAD}
# RED is the frozen tests-only CORE_BASE, not today's HEAD runtime. Refresh only
# HEAD when registry.py changes; run-proof.sh must carry the same two bindings.
REGISTRY_SHA256 = {
    "RED": "4d77cf5e76db0c15df5eb99730625665acd0f3db4af5ac8a5cf064d9e3efdbcf",
    "HEAD": "d3b650890851cb4b679fc3840e2d3629d0b2a418045b888ef0b17467c5bc9575",
}
SOURCES = {
    "LICENSE": "28868731966f4aa37f02879839aabc797137e27ddde4e274ef9cf965f9a71774",
    "pyproject.toml": "92ffbedaea5edc1a86fbe537f8733b683cbc8dcabaa36c46d68c459e1cc690ad",
    "src/latest_ai_flow/__init__.py": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "src/latest_ai_flow/main.py": "1592d0a1807e9020fb1eeb76ae63a397bcb8baede1ac381e39eb04bb1d847862",
    "src/latest_ai_flow/crews/content_crew/content_crew.py": "691077809cac8d453691015f5fb3f31860990e91100f7ab21e034e250c9ed71e",
    "src/latest_ai_flow/crews/content_crew/crew.jsonc": "df21e0509566c51f9491d6729d1c7eeec1eaa6543be5eafe1f3affd6fed195e0",
    "src/latest_ai_flow/crews/content_crew/agents/researcher.jsonc": "d6d1511e44d95fb2561a9a7a1af61ee7a07a40ba92160a95b95193008b0cc6ca",
}
ENTRY = "latest_ai_flow.main.LatestAiFlow"
SAFE_METADATA = {"type", "id", "seq", "timestamp", "channel", "parent_id", "previous_id",
                 "flow_name", "method_name", "event_type", "event_id"}
LIMITS = [
    "Model-only stand-in; simulated provider text carried through genuine SDK streaming, not live-provider proof.",
    "C2 is caller-mediated save-tier restoration after restart, not native DATA-only persistence.",
    "Official sample overwrites topic/report and does not consume prior report in the Crew prompt; conversational/history-dependent answers are NOT demonstrated.",
    "No C4/C5/C6/C8, interrupts, cancellation, native forget, redeploy durability, or blanket Crew.copy isolation claim.",
    "Explicit Python bridge discovery only; ordinary CLI/Studio no-manifest activation is NOT demonstrated.",
    "Loopback-only Python audit denial is installed before SDK imports; this is not an OS network sandbox and does not inherit prior container guarantees.",
    "Direct VM virtual environment: image size N/A; resolved versions are not a full lock.",
]


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def write_json(path, value):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text(json.dumps(value, indent=2, allow_nan=False) + "\n")


def source_hashes(root):
    return {name: digest(root / name) for name in SOURCES}


class ProofFailure(AssertionError):
    """Only static proof-owned messages are safe for the public case summary."""


def require(condition, message):
    if not condition:
        raise ProofFailure(message)


def frozen_runtime(arm):
    require(arm in REGISTRY_SHA256, "explicit RED or HEAD runtime binding required")
    return {**FROZEN, "bootstrap.py": BOOTSTRAP_SHA256[arm], "registry.py": REGISTRY_SHA256[arm]}


def check_versions():
    versions = {name: importlib.metadata.version(name)
                for name in ("crewai", "crewai-core", "crewai-cli", "crewai-tools")}
    require(set(versions.values()) == {"1.15.41"}, "actual SDK version differs from constraints")
    return versions


def install_model_only(observations):
    from crewai import Agent, Task
    from crewai.llms.base_llm import BaseLLM
    from crewai.events.types.llm_events import LLMCallType
    from crewai.utilities import llm_utils
    lock = threading.Lock()

    def record(value):
        with lock:
            with observations.open("a") as stream:
                stream.write(json.dumps(value, allow_nan=False) + "\n")

    class ModelOnly(BaseLLM):
        def call(self, messages, tools=None, callbacks=None,
                 available_functions=None, from_task=None, from_agent=None,
                 response_model=None):
            record({"kind": "model_call", "native_task": isinstance(from_task, Task),
                    "native_agent": isinstance(from_agent, Agent)})
            text = json.dumps(messages, default=str)
            topic = next((name for name in ("turn-one-topic", "turn-two-topic", "control-topic", "hidden-topic")
                          if name in text), "unspecified-topic")
            answer = "# Offline model-only report\n\nSimulated provider text for " + topic + "."
            self._emit_call_started_event(messages, from_task=from_task, from_agent=from_agent)
            self._emit_thinking_chunk_event("PRIVATE_MODEL_REASONING", from_task, from_agent)
            self._emit_stream_chunk_event(answer, from_task, from_agent,
                                          call_type=LLMCallType.LLM_CALL)
            response = "Final Answer: " + answer
            self._emit_call_completed_event(response, LLMCallType.LLM_CALL, from_task, from_agent)
            return response

        async def acall(self, *args, **kwargs):
            return self.call(*args, **kwargs)

    # Version-pinned seam used by native Agent's create_llm(None).
    llm_utils._llm_via_environment_or_fallback = lambda: ModelOnly(model="proof/model-only")
    return record


def child(args):
    check_versions()
    bridge = Path(args.bridge)
    for name, expected in frozen_runtime(args.arm).items():
        require(digest(bridge / name) == expected, "frozen P3 child bytes changed")
    observation_path = Path(args.observations)
    record = install_model_only(observation_path)
    from crewai.events.event_bus import crewai_event_bus
    from crewai.events.types.flow_events import MethodExecutionStartedEvent, FlowFinishedEvent
    from crewai.types.streaming import AsyncStreamSession, StreamFrame

    def observe_state(source, event):
        state = event.state
        if hasattr(state, "model_dump"):
            state = state.model_dump(mode="json")
        # State was copied by the native event BEFORE method execution. Do not
        # inspect source.state here: asynchronous handlers could see later state.
        record({"kind": "native_state", "type": event.type,
                "method": getattr(event, "method_name", None), "state": state})

    crewai_event_bus.on(MethodExecutionStartedEvent)(observe_state)
    crewai_event_bus.on(FlowFinishedEvent)(observe_state)
    original_subscribe = AsyncStreamSession.subscribe
    original_close = AsyncStreamSession.aclose

    async def observe_frames(self, channels=None):
        async for frame in original_subscribe(self, channels):
            require(isinstance(frame, StreamFrame), "SDK did not produce StreamFrame")
            record({"kind": "native_frame", "frame": frame.model_dump(mode="json")})
            yield frame
        result = self.result
        if hasattr(result, "model_dump"):
            result = result.model_dump(mode="json")
        record({"kind": "native_result", "result": result})

    async def observe_close(self):
        try:
            return await original_close(self)
        finally:
            record({"kind": "native_close"})

    AsyncStreamSession.subscribe = observe_frames
    AsyncStreamSession.aclose = observe_close
    bootstrap = bridge / "bootstrap.py"
    sys.argv = [str(bootstrap)]  # NO positional target: real discovery mode.
    runpy.run_path(str(bootstrap), run_name="__main__")


def inspect_environment(args):
    versions = check_versions()
    from crewai.tools import BaseTool
    from crewai_tools import SerperDevTool
    # No keys, tool stand-in, or constructor bypass. Refusal is a real failure.
    tool = SerperDevTool()
    require(isinstance(tool, BaseTool), "real tool construction required")
    write_json(args.environment, {
        "status": "PASS", "versions": versions, "serper_constructor": "keyless_native",
        "tool_executed": False,
        "source_sha256": {name: digest(inspect.getfile(cls))
                          for name, cls in (("BaseTool", BaseTool), ("SerperDevTool", SerperDevTool))},
        "resolved_distributions": sorted(
            [{"name": item.metadata["Name"], "version": item.version}
             for item in importlib.metadata.distributions()], key=lambda item: item["name"].lower()),
        "python": sys.version.split()[0], "telemetry_controls": TELEMETRY,
        "full_lock": False,
    })


class Child:
    def __init__(self, project, bridge, data, raw, label, arm):
        self.raw = raw
        self.label = label
        self.observations = raw / (label + ".observations.jsonl")
        self.token = "synthetic-proof-auth-" + os.urandom(16).hex()
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        home = data.parent / "home"
        home.mkdir(exist_ok=True)
        env = {"PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
               "HOME": str(home), "TMPDIR": str(home), "LANG": "C.UTF-8", **TELEMETRY,
               "CREWAI_NETWORK_AUDIT": str(raw.parent / "network-denials.jsonl"),
               "OMEGA_BRIDGE_PORT": str(self.port), "OMEGA_BRIDGE_PROTOCOL": "omega-bridge/1",
               "OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "OMEGA_BRIDGE_TOKEN": self.token, "OMEGA_BRIDGE_DATA": str(data)}
        if "CREWAI_DISABLE_VERSION_CHECK" in os.environ:
            env["CREWAI_DISABLE_VERSION_CHECK"] = os.environ["CREWAI_DISABLE_VERSION_CHECK"]
        self.log = (raw / (label + ".child.log")).open("wb")
        self.started = time.monotonic()
        self.process = subprocess.Popen(
            [sys.executable, "-I", "-B", str(Path(__file__).resolve()), "child",
             "--bridge", str(bridge), "--observations", str(self.observations), "--arm", arm],
            cwd=project / "src", env=env, stdout=self.log, stderr=subprocess.STDOUT)

    def stop(self):
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
        self.log.close()

    def request(self, method, route, body=None, timeout=60):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            payload = json.dumps(body, allow_nan=False).encode() if body is not None else None
            connection.request(method, "/omega-bridge/v1/" + route, payload,
                               {"Authorization": "Bearer " + self.token,
                                "Content-Type": "application/json"})
            response = connection.getresponse()
            require(response.status == 200, "unexpected bridge HTTP status")
            raw = response.read(4 * 1024 * 1024 + 1)
            require(len(raw) <= 4 * 1024 * 1024, "bounded response exceeded")
            return raw
        finally:
            connection.close()

    def c1(self):
        deadline = self.started + 60
        while time.monotonic() < deadline:
            require(self.process.poll() is None, "child exited before C1; inspect raw log")
            try:
                health = json.loads(self.request("GET", "health", timeout=2))
                description = json.loads(self.request("GET", "describe", timeout=2))
            except (OSError, http.client.HTTPException):
                time.sleep(0.05)
                continue
            write_json(self.raw / (self.label + ".describe.json"), description)
            require(health.get("ready") is True, "health not ready")
            require(description.get("protocol") == "omega-bridge/1", "wrong protocol")
            entries = description.get("entries", [])
            require(not any("loadError" in item for item in entries), "discovery reported loadError")
            eligible = [item for item in entries if item.get("id") == ENTRY]
            require(len(eligible) == 1,
                    "official native Flow entry is absent: CrewAI discovery feature missing")
            entry = eligible[0]
            require(entry["framework"] == "crewai" and entry["state"] == "save"
                    and entry["interrupts"] is False, "Flow capability metadata is incorrect")
            require("update" in entry["streams"], "native stream capability missing")
            return {"spawn_to_C1_seconds": time.monotonic() - self.started,
                    "entry": entry["id"], "state_tier": entry["state"]}
        raise AssertionError("child C1 readiness deadline exceeded")

    def turn(self, name, topic, previous=None, content_lane=True):
        start = self.observations.stat().st_size if self.observations.exists() else 0
        body = {"runId": name, "entryId": ENTRY, "threadId": "same-thread",
                "input": {"crewai_trigger_payload": {"topic": topic}},
                "previous": previous, "history": [], "resume": None,
                "traceparent": "00-00000000000000000000000000000001-0000000000000001-01",
                "contentLane": content_lane}
        raw = self.request("POST", "runs", body)
        (self.raw / (name + ".sse")).write_bytes(raw)
        events = []
        for block in raw.decode().split("\n\n"):
            if not block.strip():
                continue
            lines = block.splitlines()
            kinds = [line[7:] for line in lines if line.startswith("event: ")]
            payloads = [line[6:] for line in lines if line.startswith("data: ")]
            require(len(kinds) == len(payloads) == 1, "unexpected SSE framing")
            events.append({"kind": kinds[0], **json.loads(payloads[0])})
        endings = [event for event in events if event["kind"] in ("final", "error", "interrupt")]
        require(len(endings) == 1 and events[-1] == endings[0], "expected exactly one terminal")
        require(endings[0]["kind"] == "final", "native run did not produce final; inspect raw artifacts")
        final = endings[0]
        require(final.get("output", "missing") is None, "official Flow result must be actual None")
        require(isinstance(final.get("save"), dict), "native Flow save missing")
        require(final["save"].get("topic") == topic, "native trigger input was not applied")
        require(isinstance(final["save"].get("report"), str) and final["save"]["report"], "native report missing")
        require("history" not in final["save"], "invented history in save")
        write_json(self.raw / (name + ".final.json"), final)
        # Native event handlers may be asynchronous. Wait only for observation,
        # never modify the SDK state or use observations as run inputs.
        deadline = time.monotonic() + 5
        rows = []
        while time.monotonic() < deadline:
            if self.observations.exists():
                with self.observations.open() as stream:
                    stream.seek(start)
                    text = stream.read()
                if text.endswith("\n"):
                    rows = [json.loads(line) for line in text.splitlines()]
            if any(row["kind"] == "native_close" for row in rows) and any(
                    row.get("type") == "flow_finished" for row in rows):
                break
            time.sleep(0.02)
        snapshots = [row["state"] for row in rows if row.get("type") == "flow_finished"]
        require(snapshots and snapshots[-1] == final["save"], "final.save differs from actual native state")
        require(any(row["kind"] == "native_result" and row["result"] == final["output"] for row in rows),
                "final.output lacks actual SDK session.result evidence")
        return {"events": events, "rows": rows, "final": final}


def started_state(turn):
    states = [row["state"] for row in turn["rows"]
              if row.get("type") == "method_execution_started" and row.get("method") == "prepare_topic"]
    require(len(states) == 1, "missing unique native pre-prepare_topic snapshot")
    return states[0]


def verify_stream(turn, content_lane):
    frames = [row["frame"] for row in turn["rows"] if row["kind"] == "native_frame"]
    require(frames and any(frame["channel"] == "flow" for frame in frames), "no genuine Flow StreamFrames observed")
    updates = [event for event in turn["events"] if event["kind"] in ("update", "custom")]
    require(updates, "native updates missing")
    for update in updates:
        require(update["kind"] == "update", "unexpected custom frame")
        data = update["data"]
        require(isinstance(data, dict) and set(data) <= SAFE_METADATA, "update contains non-allowlisted fields")
        require(all(value is None or isinstance(value, (str, int, float, bool)) for value in data.values()),
                "update contains nested content")
        event_type = data.get("type", data.get("event_type"))
        event_id = data.get("id", data.get("event_id"))
        matches = [frame for frame in frames if frame["type"] == event_type
                   and (event_id is None or frame["id"] == event_id)]
        require(matches, "update has no genuine native frame provenance")
        for key in set(data) - {"event_type", "event_id"}:
            require(any(data[key] == frame.get(key, frame["data"].get(key)) for frame in matches),
                    "update metadata differs from native frame")
    chunks = [frame["data"].get("chunk") for frame in frames
              if frame["type"] == "llm_stream_chunk" and not frame["data"].get("tool_call")
              and frame["data"].get("call_type") != "tool_call"
              and isinstance(frame["data"].get("chunk"), str)]
    require(chunks, "model-only provider chunks did not reach genuine SDK streaming")
    messages = [event["text"] for event in turn["events"] if event["kind"] == "message"]
    require(messages == (chunks if content_lane else []), "contentLane/message mapping is incorrect")
    safe = json.dumps([event for event in turn["events"] if event["kind"] in ("update", "custom")])
    for forbidden in ("PRIVATE_MODEL_REASONING", "Offline model-only report", "Senior Data Researcher",
                      "turn-one-topic", "turn-two-topic", "control-topic", "hidden-topic"):
        require(forbidden not in safe, "content leaked through metadata lane")
    require(not any(frame["channel"] == "tools" for frame in frames), "tool unexpectedly executed")
    calls = [row for row in turn["rows"] if row["kind"] == "model_call"]
    require(calls and all(row["native_task"] and row["native_agent"] for row in calls),
            "model events lack actual Task/Agent context")
    require(any(row["kind"] == "native_close" for row in turn["rows"]), "native session was not closed")
    return {"native_frames": len(frames), "updates": len(updates), "messages": len(messages),
            "final_count": 1, "contentLane": content_lane, "provider": "model-only"}


def parent(args):
    out = Path(args.out)
    raw = out / "raw"
    raw.mkdir(parents=True, exist_ok=True)
    work = Path(args.work)
    work.mkdir(parents=True, exist_ok=True)
    project = work / "project"
    bridge = Path(args.bridge)
    result = {"status": "NOT_RUN", "tested_commit": args.commit, "arm": args.arm,
              "cases": {}, "limits": LIMITS, "raw_logs": "raw/; fi-security review before reading",
              "execution_environment": "direct VM venv", "image_id": None,
              "image_size_bytes": None, "image_size": "N/A",
              "network_guard": "Python audit hook; not an OS network sandbox"}
    names = ["ENV.frozen_child", "ENV.sdk_and_keyless_constructor", "UNIT.actual_sdk",
             "FIXTURE.before", "C1.first", "TURN.first", "C3.content_on", "C1.restart",
             "TURN.second", "TURN.no_previous_control", "C2.save_restore", "TURN.content_off",
             "C3.content_off", "FIXTURE.after"]
    result["cases"] = {name: {"status": "NOT_RUN"} for name in names}

    def save():
        write_json(out / "results.json", result)

    def case(name, action):
        try:
            detail = action()
            public_detail = {"artifacts": "raw/", "native_final_observed": True} if name.startswith("TURN.") else detail
            result["cases"][name] = {"status": "PASS", "detail": public_detail}
            return detail
        except Exception as exc:
            with (raw / "parent-errors.log").open("a") as stream:
                traceback.print_exc(file=stream)
            # Only our static assertion messages enter the public case summary.
            detail = str(exc) if isinstance(exc, ProofFailure) else type(exc).__name__
            result["cases"][name] = {"status": "FAIL", "reason": detail}
            return None
        finally:
            save()

    def frozen():
        expected = frozen_runtime(args.arm)
        actual = {name: digest(bridge / name) for name in expected}
        require(actual == expected, "P3 bootstrap/registry do not match the selected arm")
        return actual

    def environment():
        envfile = out / "environment.json"
        with (raw / "environment.log").open("wb") as log:
            process = subprocess.run([sys.executable, "-I", "-B", __file__, "environment",
                                      "--environment", str(envfile)], stdout=log,
                                     stderr=subprocess.STDOUT, timeout=90)
        require(process.returncode == 0, "actual SDK import or keyless Serper constructor refused; no bypass applied")
        return {"manifest": "environment.json", "serper_constructor": "keyless_native"}

    def units():
        tests = bridge / "fixtures/crewai/test_crewai_adapter.py"
        xml = raw / "unit-tests.xml"
        with (raw / "unit-tests.log").open("wb") as log:
            process = subprocess.run([sys.executable, "-I", "-B", __file__, "units",
                                      "--work", str(work), "--unit-tests", str(tests),
                                      "--unit-xml", str(xml)], cwd=work,
                                     stdout=log, stderr=subprocess.STDOUT, timeout=240,
                                     env={**os.environ, "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1"})
        rows = []
        if xml.exists():
            for item in ET.parse(xml).getroot().iter("testcase"):
                status = "FAIL" if item.find("failure") is not None or item.find("error") is not None else (
                    "SKIP" if item.find("skipped") is not None else "PASS")
                rows.append({"name": item.attrib["name"], "status": status})
        expected_names = {
            "test_crewai_adapter_is_installed",
            "test_metadata_import_without_optional_sdk",
            "test_find_native_flow_subtypes_aliases_without_construction",
            "test_find_native_crew_instances_distinct_and_replay",
            "test_declares_only_verified_optional_offline_controls[flow]",
            "test_declares_only_verified_optional_offline_controls[crew]",
            "test_names_the_key_that_a_crew_cannot_answer_without",
            "test_flow_previous_uses_native_inputs_current_wins_and_is_json",
            "test_flow_dict_state_and_none_result_are_not_fabricated",
            "test_native_session_is_closed_without_cancellation_claim",
            "test_native_session_closed_when_consumer_closes_generator",
            "test_native_model_frames_filter_reasoning_tools_and_state[content-on]",
            "test_native_model_frames_filter_reasoning_tools_and_state[content-off]",
            "test_crew_copy_uses_official_chat_input_without_durable_history_duplication",
        }
        red_shape = (len(rows) == 14 and {row["name"] for row in rows} == expected_names
                     and [row["name"] for row in rows if row["status"] == "FAIL"]
                     == ["test_crewai_adapter_is_installed"]
                     and sum(row["status"] == "SKIP" for row in rows) == 13)
        write_json(out / "unit-cases.json", {"returncode": process.returncode, "cases": rows,
                   "expected_baseline_red_shape_matches": red_shape if args.arm == "RED" else None})
        require(len(rows) == 14 and {row["name"] for row in rows} == expected_names,
                "expected exactly the 14 sealed test names; inspect collection output")
        if args.arm == "RED":
            require(red_shape, "baseline did not produce the expected missing-feature failure and thirteen dependent skips")
        require(process.returncode == 0 and all(row["status"] == "PASS" for row in rows),
                "actual SDK tests failed or skipped; inspect unit-cases.json")
        return {"passed": len(rows)}

    def fixture_before():
        require(not project.exists(), "runtime project directory must start empty")
        shutil.copytree(args.fixture, project)
        actual = source_hashes(project)
        require(actual == SOURCES, "official fixture bytes differ from protected manifest")
        require(not (project / ".env").exists(), "fixture unexpectedly includes credentials file")
        provenance = digest(Path(args.fixture).parent / "PROVENANCE.json")
        require(provenance == "2709d61adc0c6d9818c313aed5d93756533483784833cb6225a8b03ad6ee8ec6", "official provenance changed")
        write_json(out / "fixture-before.json", {"quickstart": actual, "provenance_sha256": provenance})
        return {"source_count": len(actual), "provenance_count": 1}

    save()
    if case("ENV.frozen_child", frozen) is None:
        result["status"] = "FAIL"
        save()
        return 1
    case("ENV.sdk_and_keyless_constructor", environment)
    case("UNIT.actual_sdk", units)
    if case("FIXTURE.before", fixture_before) is None:
        result["status"] = "FAIL"
        save()
        return 1
    first = second = None
    turn1 = turn2 = control = hidden = None
    try:
        first = Child(project, bridge, work / "data", raw, "first", args.arm)
        if case("C1.first", first.c1) is not None:
            turn1 = case("TURN.first", lambda: first.turn("turn-one", "turn-one-topic"))
            if turn1:
                # Do not persist raw content inside the public result summary.
                result["cases"]["TURN.first"]["detail"] = {"final_artifact": "raw/turn-one.final.json"}
                case("C3.content_on", lambda: verify_stream(turn1, True))
        first.stop()
        first = None
        if turn1:
            second = Child(project, bridge, work / "data", raw, "restarted", args.arm)
            if case("C1.restart", second.c1) is not None:
                prior = turn1["final"]["save"]
                turn2 = case("TURN.second", lambda: second.turn("turn-two", "turn-two-topic", prior))
                if turn2:
                    result["cases"]["TURN.second"]["detail"] = {"final_artifact": "raw/turn-two.final.json"}
                control = case("TURN.no_previous_control", lambda: second.turn("control", "control-topic"))
                if control:
                    result["cases"]["TURN.no_previous_control"]["detail"] = {"final_artifact": "raw/control.final.json"}
                if turn2 and control:
                    def restore():
                        restored = started_state(turn2)
                        empty = started_state(control)
                        require(restored["id"] == prior["id"] and restored["report"] == prior["report"],
                                "actual prior save not hydrated before prepare_topic")
                        require(empty["id"] != prior["id"] and empty["report"] == "",
                                "no-previous control did not start with fresh native state")
                        require(turn2["final"]["save"]["topic"] == "turn-two-topic", "current trigger did not win")
                        return {"tier": "save", "caller_supplied_previous": True, "same_data_root": True,
                                "pre_method_id_and_report_restored": True, "no_previous_control_fresh": True,
                                "history_dependent_answers": "NOT_DEMONSTRATED"}
                    case("C2.save_restore", restore)
                hidden = case("TURN.content_off", lambda: second.turn("hidden", "hidden-topic", prior, False))
                if hidden:
                    result["cases"]["TURN.content_off"]["detail"] = {"final_artifact": "raw/hidden.final.json"}
                    case("C3.content_off", lambda: verify_stream(hidden, False))
    except Exception as exc:
        with (raw / "parent-errors.log").open("a") as log:
            traceback.print_exc(file=log)
        result["cases"]["HARNESS"] = {"status": "FAIL", "reason": type(exc).__name__}
    finally:
        if first:
            first.stop()
        if second:
            second.stop()
        def fixture_after():
            actual = source_hashes(project)
            provenance = digest(Path(args.fixture).parent / "PROVENANCE.json")
            write_json(out / "fixture-after.json", {"quickstart": actual, "provenance_sha256": provenance})
            require(provenance == "2709d61adc0c6d9818c313aed5d93756533483784833cb6225a8b03ad6ee8ec6", "official provenance changed")
            require(actual == SOURCES, "official tracked fixture sources changed")
            require(source_hashes(Path(args.fixture)) == SOURCES, "installed fixture source changed")
            return {"unchanged_source_count": len(actual),
                    "generated_report_is_source": False,
                    "generated_report_exists": (project / "src/output/report.md").is_file()}
        case("FIXTURE.after", fixture_after)
    audit = Path(AUDIT_PATH) if AUDIT_PATH else None
    result["network_guard_denials"] = len(audit.read_text().splitlines()) if audit and audit.exists() else 0
    result["status"] = "PASS" if (all(item["status"] == "PASS" for item in result["cases"].values())
                                  and result["network_guard_denials"] == 0) else "FAIL"
    save()
    print(json.dumps({"status": result["status"], "cases": {name: item["status"]
                     for name, item in result["cases"].items()}}, sort_keys=True))
    return 0 if result["status"] == "PASS" else 1


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("parent", "child", "environment", "units"))
    parser.add_argument("--bridge", default="/opt/bridge/omega_bridge")
    parser.add_argument("--fixture", default="/opt/fixture")
    parser.add_argument("--out", default="/out")
    parser.add_argument("--work", default="/work/runtime")
    parser.add_argument("--commit", default="unbound")
    parser.add_argument("--arm", default="unbound")
    parser.add_argument("--observations")
    parser.add_argument("--environment")
    parser.add_argument("--unit-tests")
    parser.add_argument("--unit-xml")
    args = parser.parse_args()
    if args.mode == "units":
        import pytest
        return pytest.main(["-q", "-o", "addopts=", "--rootdir", args.work,
                            "--junitxml", args.unit_xml, args.unit_tests])
    if args.mode == "child":
        child(args)
        return 0
    if args.mode == "environment":
        inspect_environment(args)
        return 0
    return parent(args)


if __name__ == "__main__":
    raise SystemExit(main())
