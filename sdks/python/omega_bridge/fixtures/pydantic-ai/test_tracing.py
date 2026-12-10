"""Real Pydantic/traceAI, installed package, loopback OTLP protobuf proof.

Run only in the provisioned cloud interpreter. Every configuration gets a fresh
child; no SDK/instrumentor doubles and no model-provider network requests.
"""
import asyncio
from contextlib import contextmanager
import gzip
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
from threading import Thread
import time
from urllib.error import URLError
from urllib.request import Request, urlopen

import pytest
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest

PARENTS = ["00-11111111111111111111111111111111-1111111111111111-01",
           "00-22222222222222222222222222222222-2222222222222222-01"]
PROMPT = "SYNTHETIC_PRIVATE_PROMPT"
OUTPUT = "SYNTHETIC_PRIVATE_OUTPUT"
ARG = "SYNTHETIC_PRIVATE_TOOL_ARG"
ERROR = "SYNTHETIC_PRIVATE_ERROR"
HEADER = "SYNTHETIC_HEADER_ONLY"
MISSING_LINE = "tracing endpoint set but traceai-pydantic-ai is not installed; add it to your requirements"
NATIVE = '''from pydantic_ai import Agent, models
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart, UserPromptPart
from pydantic_ai.models.function import FunctionModel
models.ALLOW_MODEL_REQUESTS = False
async def answer(messages, info):
    import asyncio
    await asyncio.sleep(0.01)
    if any(isinstance(p, UserPromptPart) and p.content == "raise-private" for m in messages for p in m.parts):
        raise RuntimeError("SYNTHETIC_PRIVATE_ERROR")
    if not any(isinstance(p, ToolReturnPart) for m in messages for p in m.parts):
        return ModelResponse(parts=[ToolCallPart("lookup", {"value": "SYNTHETIC_PRIVATE_TOOL_ARG"}, tool_call_id="lookup-1")])
    return ModelResponse(parts=[TextPart("SYNTHETIC_PRIVATE_OUTPUT")])
agent = Agent(FunctionModel(answer), instructions="SYNTHETIC_PRIVATE_INSTRUCTIONS")
@agent.tool_plain
async def lookup(value: str) -> str:
    """SYNTHETIC_PRIVATE_TOOL_DESCRIPTION"""
    return "SYNTHETIC_PRIVATE_TOOL_RESULT"
'''


def installed():
    root = Path(os.environ["PYDANTIC_PROOF_ROOT"]).resolve()
    dist = Path(os.environ["PYDANTIC_INSTALLED_BRIDGE"]).resolve()
    assert dist != root / "packages/studio-adapter-bridge/dist", "use extracted packed assets"
    for name in ("bootstrap.py", "registry.py", "adapters/pydantic_ai.py"):
        assert (dist / "omega_bridge" / name).read_bytes() == (root / "sdks/python/omega_bridge" / name).read_bytes()
    return dist


@contextmanager
def collector():
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            if self.headers.get("Content-Encoding") == "gzip":
                raw = gzip.decompress(raw)
            decoded = ExportTraceServiceRequest.FromString(raw)
            requests.append((self.path, dict(self.headers), decoded, raw))
            self.send_response(200)
            self.send_header("Content-Type", "application/x-protobuf")
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def environment(tmp_path, endpoint, case):
    env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "WINDIR", "TMPDIR") if k in os.environ}
    env.update(HOME=str(tmp_path), LANG="C.UTF-8")
    if case != "unconfigured":
        env["OTEL_EXPORTER_OTLP_ENDPOINT"] = "  " if case == "blank" else endpoint
        env["OTEL_EXPORTER_OTLP_HEADERS"] = "x-proof=" + HEADER
    if case == "optout":
        env["OTEL_PYTHON_PYDANTIC_AI_INSTRUMENTATION_ENABLED"] = "false"
    return env


def spans(requests):
    return [span for _, _, request, _ in requests for resource in request.resource_spans
            for scope in resource.scope_spans for span in scope.spans]


def assert_parented(requests, parents):
    exported = spans(requests)
    agents = [s for s in exported if s.name == "pydantic_ai.agent.run"]
    assert agents, "no parented span exported"
    assert len(agents) == len(parents), "instrument once; no duplicate agent spans"
    for parent in parents:
        trace_id, parent_id = parent.split("-")[1:3]
        matches = [s for s in agents if s.trace_id.hex() == trace_id and s.parent_span_id.hex() == parent_id]
        assert len(matches) == 1, "native agent span must use incoming W3C parent"
        agent = matches[0]
        children = [s for s in exported if s.trace_id == agent.trace_id and s.parent_span_id == agent.span_id]
        assert any(s.name == "pydantic_ai.model.request" for s in children)
        assert any("tool" in s.name for s in children)
    for route, headers, request, raw in requests:
        assert route == "/v1/traces"
        assert {k.lower(): v for k, v in headers.items()}["x-proof"] == HEADER
        for resource in request.resource_spans:
            attrs = {a.key: a.value.string_value for a in resource.resource.attributes}
            assert attrs["service.name"] == "omega-bridge-pydantic-ai"
        for secret in (PROMPT, OUTPUT, ARG, ERROR, HEADER, "SYNTHETIC_PRIVATE_INSTRUCTIONS",
                       "SYNTHETIC_PRIVATE_TOOL_DESCRIPTION", "SYNTHETIC_PRIVATE_TOOL_RESULT"):
            assert secret.encode() not in raw, "content/header must not appear in serialized OTLP"


@contextmanager
def child(tmp_path, endpoint, case="enabled"):
    dist = installed()
    project = tmp_path / "project"
    project.mkdir()
    (project / "tracing_agent.py").write_text(NATIVE)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = environment(tmp_path, endpoint, case)
    env.update(OMEGA_BRIDGE_PORT=str(port), OMEGA_BRIDGE_SERDE_RESTRICTED="0", OMEGA_BRIDGE_TOKEN="loopback-fixture",
               OMEGA_BRIDGE_PROTOCOL="omega-bridge/1", OMEGA_BRIDGE_DATA=str(tmp_path / "data"))
    proc = subprocess.Popen([sys.executable, "-I", "-B", str(Path(__file__).resolve()),
                             "--child", str(dist), case], cwd=project, env=env,
                            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    startup_stderr = b""

    def request(route, body=None):
        req = Request(f"http://127.0.0.1:{port}/omega-bridge/v1/{route}",
                      data=None if body is None else json.dumps(body).encode(),
                      headers={"Authorization": "Bearer loopback-fixture", "Content-Type": "application/json"})
        with urlopen(req, timeout=20) as response:
            return response.read().decode()

    try:
        deadline = time.monotonic() + 25
        while True:
            assert proc.poll() is None, "installed child remains alive"
            try:
                description = json.loads(request("describe"))
                assert [e["id"] for e in description["entries"]] == ["tracing_agent.agent"]
                break
            except URLError:
                assert time.monotonic() < deadline
                time.sleep(0.05)
        if case == "missing-instrumentor":
            import selectors
            with selectors.DefaultSelector() as ready:
                ready.register(proc.stderr, selectors.EVENT_READ)
                assert ready.select(5), "missing tracing package must be reported at startup, before any run"
                startup_stderr = proc.stderr.readline()
            assert startup_stderr.decode().strip() == MISSING_LINE
        yield request
    finally:
        proc.terminate()
        try:
            _, stderr = proc.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            _, stderr = proc.communicate(timeout=10)
        stderr = startup_stderr + stderr
        assert not any(value.encode() in stderr for value in (PROMPT, OUTPUT, ARG, ERROR, HEADER))
        if case == "missing-instrumentor":
            assert stderr.decode().splitlines().count(MISSING_LINE) == 1


def run_child(request, parent, lane=False, prompt=PROMPT, index=0):
    raw = request("runs", {"runId": f"run-{index}", "entryId": "tracing_agent.agent",
                           "threadId": f"thread-{index}", "input": prompt, "previous": None,
                           "history": [], "resume": None, "traceparent": parent, "contentLane": lane})
    return [{"kind": block.split("\n", 1)[0][7:], **json.loads(block.split("data: ", 1)[1])}
            for block in raw.strip().split("\n\n")]


@pytest.mark.parametrize("lane", [False, True], ids=["metadata-lane", "content-lane"])
def test_installed_child_exports_native_parented_spans(tmp_path, lane):
    with collector() as (endpoint, requests):
        with child(tmp_path, endpoint) as request:
            for index, parent in enumerate(PARENTS):
                assert run_child(request, parent, lane, index=index)[0]["output"] == OUTPUT
            assert_parented(requests, PARENTS)


@pytest.mark.parametrize("case", ["unconfigured", "blank", "optout", "missing-instrumentor"])
def test_installed_child_no_export_controls(tmp_path, case):
    with collector() as (endpoint, requests):
        with child(tmp_path, endpoint, case) as request:
            assert run_child(request, PARENTS[0])[0]["output"] == OUTPUT
        assert requests == []


@pytest.mark.parametrize("parent", ["", "malformed", PROMPT, "00-" + "0" * 32 + "-" + "0" * 16 + "-01"],
                         ids=["missing", "malformed", "malformed-sensitive", "zero"])
def test_invalid_parent_is_not_fabricated(tmp_path, parent):
    with collector() as (endpoint, requests):
        with child(tmp_path, endpoint) as request:
            assert run_child(request, parent)[0]["output"] == OUTPUT
            agents = [s for s in spans(requests) if s.name == "pydantic_ai.agent.run"]
            assert agents, "no parented span exported"
            assert len(agents) == 1 and agents[0].parent_span_id == b""


def test_error_details_absent_from_serialized_otlp(tmp_path):
    with collector() as (endpoint, requests):
        with child(tmp_path, endpoint) as request:
            assert run_child(request, PARENTS[0], prompt="raise-private") == [
                {"kind": "error", "message": "Adapter execution failed", "code": "adapter_failed"}]
            exported = spans(requests)
            assert exported, "no parented span exported"
            assert any(s.status.code == 2 for s in exported)
            assert all(ERROR.encode() not in raw for _, _, _, raw in requests)


@pytest.mark.parametrize("case", ["concurrent", "global-provider", "app-owned", "unconfigured",
                                   "optout", "missing-instrumentor", "cancellation"])
def test_fresh_interpreter_ownership_and_context(tmp_path, case):
    with collector() as (endpoint, requests):
        completed = subprocess.run([sys.executable, "-I", "-B", str(Path(__file__).resolve()),
                                    "--direct", str(installed()), case], cwd=tmp_path,
                                   env=environment(tmp_path, endpoint, case), capture_output=True,
                                   text=True, timeout=45)
        assert completed.returncode == 0, "isolated ownership/context probe failed: " + completed.stdout
        assert not any(value in completed.stderr for value in (PROMPT, OUTPUT, ARG, ERROR, HEADER))
        result = json.loads(completed.stdout)
        assert result["context_restored"] and result["globals_unchanged"]
        if case in ("concurrent", "global-provider"):
            assert_parented(requests, PARENTS)
        elif case in ("unconfigured", "optout", "app-owned", "missing-instrumentor"):
            assert requests == []
        if case == "missing-instrumentor":
            assert result["error"] is None, "missing optional tracing must leave native execution available"
            assert completed.stderr.splitlines().count(MISSING_LINE) == 1
        if case in ("unconfigured", "optout"):
            assert result["optional_imports"] == []
        if case == "app-owned":
            assert result["app_spans"] > 0 and result["instrumentor_unchanged"]
        if case == "cancellation":
            assert result["cancelled"]
            assert spans(requests), "no parented span exported"


def _network_guard():
    original = socket.socket.connect

    def connect(sock, address):
        assert isinstance(address, tuple) and address[0] in ("127.0.0.1", "::1"), "non-loopback network refused"
        return original(sock, address)

    socket.socket.connect = connect
    socket.socket.connect_ex = lambda *args: (_ for _ in ()).throw(AssertionError("connect_ex refused"))


def _hide_instrumentor():
    import importlib.abc

    class Missing(importlib.abc.MetaPathFinder):
        def find_spec(self, fullname, path=None, target=None):
            if fullname == "traceai_pydantic_ai":
                raise ModuleNotFoundError("SYNTHETIC_PRIVATE_ERROR", name=fullname)

    sys.meta_path.insert(0, Missing())


def _direct(dist, case):
    from opentelemetry import context, propagate, trace
    from opentelemetry.trace import NonRecordingSpan, SpanContext, TraceFlags
    from pydantic_ai import Agent, models
    from pydantic_ai.messages import ModelResponse, TextPart
    from pydantic_ai.models.function import FunctionModel

    models.ALLOW_MODEL_REQUESTS = False
    sys.path.insert(0, dist)
    from omega_bridge.adapters import pydantic_ai as adapter
    app_exporter = None
    original_tracer = None
    if case in ("global-provider", "app-owned"):
        from opentelemetry.sdk.trace import TracerProvider
        from opentelemetry.sdk.trace.export import SimpleSpanProcessor
        from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
        provider = TracerProvider()
        app_exporter = InMemorySpanExporter()
        provider.add_span_processor(SimpleSpanProcessor(app_exporter))
        trace.set_tracer_provider(provider)
        if case == "app-owned":
            from fi_instrumentation import TraceConfig
            from traceai_pydantic_ai import PydanticAIInstrumentor
            from importlib.metadata import version
            from packaging.version import Version
            assert Version(version("pydantic-ai-slim")) == Version("2.63.0")
            instrumentor = PydanticAIInstrumentor()
            instrumentor.instrument(tracer_provider=provider, skip_dep_check=True,
                                    config=TraceConfig(hide_inputs=True, hide_outputs=True))
            assert instrumentor.is_instrumented
            original_tracer = instrumentor._tracer
    if case == "missing-instrumentor":
        _hide_instrumentor()
    global_before, propagator_before = trace.get_tracer_provider(), propagate.get_global_textmap()
    before_optional = set(sys.modules)
    namespace = {"__name__": "probe_agent"}
    exec(NATIVE, namespace)
    agent = namespace["agent"]
    result = {"error": None, "cancelled": False}

    async def execute():
        sentinel = trace.set_span_in_context(NonRecordingSpan(SpanContext(0x33, 0x44, False, TraceFlags(1))))
        token = context.attach(sentinel)
        try:
            async def run(parent):
                before = context.get_current()
                try:
                    frames = [f async for f in adapter.run(agent, PROMPT, {
                        "previous": None, "traceparent": parent, "contentLane": False})]
                    assert frames[0]["output"] == OUTPUT
                finally:
                    assert context.get_current() is before, "request context leaks"
            if case == "cancellation":
                started = asyncio.Event()
                async def wait(messages, info):
                    started.set()
                    await asyncio.Event().wait()
                    return ModelResponse(parts=[TextPart(OUTPUT)])
                agent.model = FunctionModel(wait)
                task = asyncio.create_task(run(PARENTS[0]))
                await started.wait()
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    result["cancelled"] = True
            else:
                try:
                    await asyncio.gather(*(run(p) for p in PARENTS))
                except RuntimeError as error:
                    if case != "missing-instrumentor":
                        raise
                    result["error"] = str(error)
            result["context_restored"] = context.get_current() is sentinel
        finally:
            context.detach(token)
    asyncio.run(execute())
    result["globals_unchanged"] = (trace.get_tracer_provider() is global_before and
                                    propagate.get_global_textmap() is propagator_before)
    result["optional_imports"] = sorted(n for n in set(sys.modules) - before_optional
                                        if n.startswith(("traceai_pydantic_ai", "fi_instrumentation", "opentelemetry.exporter")))
    if app_exporter is not None:
        result["app_spans"] = len(app_exporter.get_finished_spans())
        if case == "global-provider":
            assert result["app_spans"] == 0, "private provider must not export through app global"
        else:
            result["instrumentor_unchanged"] = instrumentor._tracer is original_tracer
    print(json.dumps(result))


if __name__ == "__main__":
    _network_guard()
    if sys.argv[1] == "--child":
        import runpy
        if sys.argv[3] == "missing-instrumentor":
            _hide_instrumentor()
        bootstrap = str(Path(sys.argv[2]) / "omega_bridge/bootstrap.py")
        sys.argv = [bootstrap]
        runpy.run_path(bootstrap, run_name="__main__")
    else:
        _direct(sys.argv[2], sys.argv[3])
