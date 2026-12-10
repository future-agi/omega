"""Opt-in OTLP tracing; never install packages or replace application globals."""
import asyncio
from contextlib import asynccontextmanager
import os
import re
import sys
from threading import Lock

_lock = Lock()
_provider = None
_warned_missing = False
_UNAVAILABLE = "Pydantic AI OTLP tracing unavailable; install compatible tracing dependencies or disable instrumentation"


def _initialize():
    global _provider
    from traceai_pydantic_ai import PydanticAIInstrumentor

    with _lock:
        instrumentor = PydanticAIInstrumentor()
        if instrumentor.is_instrumented:
            return _provider  # None means the application owns instrumentation/export.
        from importlib.metadata import PackageNotFoundError, version
        from packaging.requirements import Requirement
        from pydantic_ai import Agent
        from fi_instrumentation import TraceConfig
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
        from opentelemetry.sdk.resources import Resource
        from opentelemetry.sdk.trace import TracerProvider
        from opentelemetry.sdk.trace.export import BatchSpanProcessor

        # Upstream declares the full distribution; slim ships the same real SDK.
        # Validate every declared constraint before using its public skip option.
        slim = False
        for dependency in instrumentor.instrumentation_dependencies():
            requirement = Requirement(dependency)
            if requirement.marker and not requirement.marker.evaluate():
                continue
            try:
                installed = version(requirement.name)
            except PackageNotFoundError:
                if requirement.name != "pydantic-ai":
                    raise
                installed = version("pydantic-ai-slim")
                slim = True
            if not requirement.specifier.contains(installed, prereleases=True):
                raise ValueError("Incompatible instrumentation dependency")
        if not callable(Agent.run):
            raise ValueError("Native Pydantic AI required")
        config = TraceConfig(hide_inputs=True, hide_outputs=True,
                             hide_input_messages=True, hide_output_messages=True,
                             hide_input_text=True, hide_output_text=True,
                             hide_llm_invocation_parameters=True, hide_error_details=True)
        provider = TracerProvider(resource=Resource({"service.name": "omega-bridge-pydantic-ai"}))
        try:
            provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(timeout=2)))
            instrumentor.instrument(tracer_provider=provider, config=config, skip_dep_check=slim)
            if not instrumentor.is_instrumented:
                raise RuntimeError("Instrumentation declined")
        except Exception:
            provider.shutdown()
            raise
        _provider = provider
        return provider


def initialize_tracing():
    global _warned_missing
    if (not os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT", "").strip() or
            os.environ.get("OTEL_PYTHON_PYDANTIC_AI_INSTRUMENTATION_ENABLED", "").strip().lower() == "false"):
        return False
    try:
        _initialize()
    except ModuleNotFoundError as error:
        if error.name != "traceai_pydantic_ai":
            raise RuntimeError(_UNAVAILABLE) from None
        with _lock:
            if not _warned_missing:
                print("tracing endpoint set but traceai-pydantic-ai is not installed; add it to your requirements", file=sys.stderr)
                _warned_missing = True
        return False
    except Exception:
        raise RuntimeError(_UNAVAILABLE) from None
    return True


@asynccontextmanager
async def pydantic_trace(traceparent):
    if not initialize_tracing():
        yield
        return
    try:
        provider = _provider
        from opentelemetry.context import Context, attach, detach
        from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator
        # The standard propagator logs malformed input; never pass raw invalid text.
        match = re.fullmatch(r"(?!ff)([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?", traceparent) if isinstance(traceparent, str) else None
        valid = match and int(match[2], 16) and int(match[3], 16) and (match[1] != "00" or match[5] is None)
        parent = TraceContextTextMapPropagator().extract({"traceparent": traceparent} if valid else {}, context=Context())
        token = attach(parent)
    except Exception:
        raise RuntimeError(_UNAVAILABLE) from None
    try:
        yield
    finally:
        detach(token)
        if provider is not None:
            # Batch export and bounded drain stay outside the agent's event loop.
            await asyncio.to_thread(provider.force_flush, timeout_millis=2000)
