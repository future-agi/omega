"""Cloud-only real SDK proof child; stdout and proof.json contain booleans only.

Uses the public SDK/exporter APIs and requests.Session.send's normal transport.
The recording session observes the SDK's prepared protobuf bytes, decodes them,
and saves the exact bytes for equality with the independent loopback collector.
It does not fabricate protobuf, replace HTTP transport, or implement an exporter.
"""

from __future__ import annotations

import argparse
import importlib.metadata
import json
import logging
import os
from pathlib import Path
import re
import sys
import time
from urllib.parse import urlsplit


CONTROL_NAMES = {
    "OMEGA_BRIDGE_PORT",
    "OMEGA_BRIDGE_TOKEN",
    "OMEGA_BRIDGE_DATA",
    "OMEGA_BRIDGE_PROTOCOL",
    "OMEGA_BRIDGE_SERDE_RESTRICTED",
}
KNOWN_TRACE_ID = 0x0123456789ABCDEF0123456789ABCDEF
KNOWN_PARENT_SPAN_ID = 0x0123456789ABCDEF
SPAN_NAME = "bridge-relay-sdk-proof"
# Public synthetic sentinels, never real credentials. These must not reach the child.
PARENT_ONLY_SENTINELS = (
    "synthetic-relay-api",
    "synthetic-relay-secret",
    "synthetic-platform-secret",
)


def run(proof_dir: Path, hold_for_proof: bool) -> bool:
    # SDK failures must not print URLs, raw server responses, capability or exceptions.
    logging.disable(logging.CRITICAL)
    env = os.environ
    base = env.get("OTEL_EXPORTER_OTLP_ENDPOINT", "")
    endpoint = env.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "")
    headers = env.get("OTEL_EXPORTER_OTLP_TRACES_HEADERS", "")
    parsed = urlsplit(base)
    omega_names = {name for name in env if name.upper().startswith("OMEGA_")}
    proof = {
        "isolated": sys.flags.isolated == 1,
        "fi_absent": not any(name.upper().startswith("FI_") for name in env),
        "omega_platform_absent": omega_names.issubset(CONTROL_NAMES),
        "bootstrap_controls_only": omega_names == CONTROL_NAMES,
        "loopback_config": (
            parsed.scheme == "http"
            and parsed.hostname == "127.0.0.1"
            and parsed.port is not None
            and parsed.port > 0
            and parsed.path == ""
            and parsed.username is None
            and parsed.password is None
            and not parsed.query
            and not parsed.fragment
            and endpoint == base + "/v1/traces"
            and env.get("OTEL_EXPORTER_OTLP_PROTOCOL") == "http/protobuf"
            and env.get("OTEL_EXPORTER_OTLP_TRACES_PROTOCOL") == "http/protobuf"
        ),
        "capability_only": (
            re.fullmatch(r"x-bridge-trace-token=[a-f0-9]{64}", headers) is not None
            and env.get("OTEL_EXPORTER_OTLP_HEADERS") == headers
            and not any(sentinel in value for value in env.values() for sentinel in PARENT_ONLY_SENTINELS)
        ),
        "sdk_versions_pinned": (
            importlib.metadata.version("opentelemetry-sdk") == "1.45.2"
            and importlib.metadata.version("opentelemetry-exporter-otlp-proto-http") == "1.45.2"
        ),
        "actual_sdk_export": False,
        "protobuf_known_span": False,
        "agent_work_done": False,
        "flush_ok": False,
    }
    if not all(proof[name] for name in (
        "isolated", "fi_absent", "omega_platform_absent", "bootstrap_controls_only",
        "loopback_config", "capability_only", "sdk_versions_pinned",
    )):
        proof_dir.joinpath("proof.json").write_text(json.dumps(proof), encoding="utf-8")
        return False

    import requests
    from opentelemetry import trace
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import SimpleSpanProcessor

    expected_span_id = 0
    send_count = 0

    class RecordingSession(requests.Session):
        def send(self, prepared, **kwargs):
            nonlocal send_count
            send_count += 1
            body = prepared.body
            if not isinstance(body, bytes):
                raise RuntimeError("fixture requires SDK protobuf bytes")
            decoded = ExportTraceServiceRequest()
            decoded.ParseFromString(body)
            spans = [
                span
                for resource_spans in decoded.resource_spans
                for scope_spans in resource_spans.scope_spans
                for span in scope_spans.spans
            ]
            proof["protobuf_known_span"] = (
                len(spans) == 1
                and spans[0].name == SPAN_NAME
                and spans[0].trace_id == KNOWN_TRACE_ID.to_bytes(16, "big")
                and spans[0].span_id == expected_span_id.to_bytes(8, "big")
                and spans[0].parent_span_id == KNOWN_PARENT_SPAN_ID.to_bytes(8, "big")
                and spans[0].end_time_unix_nano >= spans[0].start_time_unix_nano > 0
                and any(
                    attr.key == "relay.proof.synthetic" and attr.value.bool_value
                    for attr in spans[0].attributes
                )
            )
            proof["actual_sdk_export"] = (
                send_count == 1
                and prepared.method == "POST"
                and prepared.url == endpoint
                and prepared.headers.get("Content-Type") == "application/x-protobuf"
                and prepared.headers.get("x-bridge-trace-token") == headers.split("=", 1)[1]
                and "X-Api-Key" not in prepared.headers
                and "X-Secret-Key" not in prepared.headers
                and "Authorization" not in prepared.headers
                and "Cookie" not in prepared.headers
            )
            proof_dir.joinpath("sdk-export.bin").write_bytes(body)
            # The real requests transport performs the actual local HTTP exchange.
            return super().send(prepared, **kwargs)

    provider = TracerProvider(resource=Resource.create({"service.name": "bridge-relay-synthetic-proof"}))
    session = RecordingSession()
    # Prevent ambient .netrc/proxy configuration from affecting the synthetic loopback proof.
    session.trust_env = False
    # Endpoint and headers deliberately come from the standard OTEL environment, not arguments.
    exporter = OTLPSpanExporter(session=session, timeout=4)
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    parent = trace.NonRecordingSpan(trace.SpanContext(
        trace_id=KNOWN_TRACE_ID,
        span_id=KNOWN_PARENT_SPAN_ID,
        is_remote=True,
        trace_flags=trace.TraceFlags(trace.TraceFlags.SAMPLED),
    ))
    context = trace.set_span_in_context(parent)
    try:
        with provider.get_tracer("bridge-relay-sdk-proof").start_as_current_span(SPAN_NAME, context=context) as span:
            expected_span_id = span.get_span_context().span_id
            span.set_attribute("relay.proof.synthetic", True)
            # Agent work precedes SimpleSpanProcessor's synchronous span-end export.
            proof["agent_work_done"] = sum((1, 2, 3)) == 6
        # Relay's local 202 must allow this to finish while upstream is still hanging.
        proof["flush_ok"] = provider.force_flush(timeout_millis=1_000)
    finally:
        provider.shutdown()
    proof_dir.joinpath("proof.json").write_text(json.dumps(proof), encoding="utf-8")
    if hold_for_proof:
        # Success case only: allow the parent to observe forwarding before child-exit cleanup.
        # Failure/hang cases do not use this barrier and must finish independently of upstream.
        deadline = time.monotonic() + 5
        while not proof_dir.joinpath("release-proof").exists():
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.01)
    return all(value is True for value in proof.values())


def main() -> int:
    parser = argparse.ArgumentParser(description="Synthetic real OTLP SDK proof child")
    parser.add_argument("--proof-dir", required=True, type=Path)
    parser.add_argument("--hold-for-proof", action="store_true")
    args = parser.parse_args()
    try:
        ok = run(args.proof_dir, args.hold_for_proof)
    except Exception:
        # Intentionally no exception text, environment values, headers or payload on stdout/stderr.
        ok = False
    print(json.dumps({"fixture_ok": ok}, separators=(",", ":")), flush=True)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
