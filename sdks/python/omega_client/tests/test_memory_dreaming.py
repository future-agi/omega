"""Unit tests for omega_client Memory Dreaming resource (sync + async)."""
from __future__ import annotations

import asyncio
import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any, Dict, List, Tuple

import pytest

from omega_client import RemoteAgentError, connect
from omega_client.aio import async_connect

SAMPLE_RECEIPT: Dict[str, Any] = {
    "protocol": "omega-memory-dreaming/v1",
    "dreamId": "dream_py_42",
    "status": "applied",
    "dryRun": False,
    "applied": True,
    "reversible": True,
    "trigger": "api",
    "startedAt": "2026-12-03T03:00:00.000Z",
    "finishedAt": "2026-12-03T03:00:01.000Z",
    "durationMs": 1000,
    "budget": {"maxCostUsd": 0.25, "maxTokens": 64000, "exhausted": False},
    "metrics": {
        "beforeRecordCount": 10,
        "afterRecordCount": 7,
        "beforeTokenEstimate": 900,
        "afterTokenEstimate": 550,
        "episodesMerged": 4,
        "abstractionsCreated": 1,
        "conflictsDetected": 1,
        "conflictsResolved": 1,
        "conflictsFlagged": 0,
        "echoesDemoted": 1,
        "reweightedRecords": 1,
        "lessonsSynthesized": 1,
        "recordsPruned": 3,
        "decayedEvicted": 2,
        "expiredPurged": 1,
        "eventLogCompacted": 0,
        "tokensReclaimed": 350,
        "tokensUsed": 210,
        "costUsd": 0.000105,
    },
    "phases": [],
    "diff": [],
}


def _start_dream_stub() -> Tuple[HTTPServer, str, List[Tuple[str, str, Any]]]:
    recorded: List[Tuple[str, str, Any]] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def _send(self, code: int, payload: Dict[str, Any]) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            recorded.append(("GET", self.path, None))
            if self.path.startswith("/os/memory/dream/history"):
                self._send(200, {"items": [SAMPLE_RECEIPT], "total": 1, "latestReceipt": SAMPLE_RECEIPT})
                return
            if self.path == "/os/memory/dream/schedule":
                self._send(
                    200,
                    {
                        "running": False,
                        "schedule": {
                            "protocol": "omega-memory-dreaming/v1",
                            "enabled": True,
                            "cron": "0 3 * * *",
                            "idleAfterMs": 1800000,
                            "maxCostUsd": 0.25,
                            "maxTokens": 64000,
                            "updatedAt": "2026-12-03T03:00:00.000Z",
                        },
                    },
                )
                return
            self._send(404, {"error": {"code": "not_found", "message": "not found"}})

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8")) if length > 0 else {}
            recorded.append(("POST", self.path, body))
            if self.path == "/os/memory/dream/run":
                receipt = dict(SAMPLE_RECEIPT)
                if body.get("dryRun"):
                    receipt["dryRun"] = True
                    receipt["status"] = "dry_run"
                    receipt["applied"] = False
                    receipt["reversible"] = False
                self._send(200, {"receipt": receipt})
                return
            if self.path == "/os/memory/dream/schedule":
                self._send(
                    200,
                    {
                        "running": False,
                        "nextCronRunAt": "2026-12-04T03:00:00.000Z",
                        "schedule": {
                            "protocol": "omega-memory-dreaming/v1",
                            "enabled": body.get("enabled", True),
                            "cron": body.get("cron", "0 3 * * *"),
                            "idleAfterMs": body.get("idleAfterMs", 1800000),
                            "maxCostUsd": body.get("maxCostUsd", 0.25),
                            "maxTokens": body.get("maxTokens", 64000),
                            "updatedAt": "2026-12-03T03:00:00.000Z",
                        },
                    },
                )
                return
            if self.path == "/os/memory/dream/dream_py_42/rollback":
                self._send(
                    200,
                    {
                        "rollback": {
                            "protocol": "omega-memory-dreaming/v1",
                            "dreamId": "dream_py_42",
                            "restored": True,
                            "byteExact": True,
                            "restoredAt": "2026-12-03T03:05:00.000Z",
                            "restoredRecordCount": 10,
                            "expectedStateSha256": "deadbeef",
                            "actualStateSha256": "deadbeef",
                        }
                    },
                )
                return
            self._send(404, {"error": {"code": "not_found", "message": "not found"}})

    server = HTTPServer(("127.0.0.1", 0), Handler)
    host, port = server.server_address
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://{host}:{port}", recorded


def test_sync_memory_dreaming_lifecycle() -> None:
    server, url, recorded = _start_dream_stub()
    try:
        client = connect(url, token="tok_py_test")

        preview = client.memory.dream(dry_run=True, max_cost_usd=0.1)
        assert preview["status"] == "dry_run"
        assert preview["dryRun"] is True

        live = client.memory.dream(max_cost_usd=0.25, max_tokens=64000)
        assert live["dreamId"] == "dream_py_42"
        assert live["metrics"]["episodesMerged"] == 4

        sched = client.memory.schedule_dream(enabled=True, cron="0 3 * * *", idle_after_ms=1800000, max_cost_usd=0.25)
        assert sched["schedule"]["enabled"] is True
        assert sched["schedule"]["cron"] == "0 3 * * *"

        # camelCase aliases work identically
        sched_get = client.memory.scheduleDream()
        assert sched_get["schedule"]["cron"] == "0 3 * * *"

        hist = client.memory.dreamHistory(limit=5)
        assert hist["total"] == 1
        assert hist["items"][0]["dreamId"] == "dream_py_42"

        rb = client.memory.rollbackDream("dream_py_42")
        assert rb["restored"] is True
        assert rb["byteExact"] is True

        paths = [(m, p) for m, p, _ in recorded]
        assert paths == [
            ("POST", "/os/memory/dream/run"),
            ("POST", "/os/memory/dream/run"),
            ("POST", "/os/memory/dream/schedule"),
            ("GET", "/os/memory/dream/schedule"),
            ("GET", "/os/memory/dream/history?limit=5"),
            ("POST", "/os/memory/dream/dream_py_42/rollback"),
        ]
    finally:
        server.shutdown()
        server.server_close()


def test_async_memory_dreaming_and_validation() -> None:
    server, url, _ = _start_dream_stub()
    try:
        async def run_async() -> None:
            client = async_connect(url, token="tok_py_async")
            receipt = await client.memory.dream(dry_run=False)
            assert receipt["dreamId"] == "dream_py_42"
            hist = await client.memory.dream_history(limit=10)
            assert hist["total"] == 1
            rb = await client.memory.rollback_dream("dream_py_42")
            assert rb["restored"] is True

            with pytest.raises(RemoteAgentError):
                await client.memory.dream(max_cost_usd=-0.5)
            with pytest.raises(RemoteAgentError):
                await client.memory.rollback_dream("   ")

        asyncio.run(run_async())
    finally:
        server.shutdown()
        server.server_close()
