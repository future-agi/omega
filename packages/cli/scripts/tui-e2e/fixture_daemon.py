#!/usr/bin/env python3
"""Managed-workspace loopback fixture exercised only through the TUI and SDK."""
from __future__ import annotations

import json
import threading
import time
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlparse

DUMMY_BEARER = "tui-e2e-dummy-bearer"
CONVERSATION_ID = "fixture-managed-conversation"


def now() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def conversation(status: str = "active", created_at: str | None = None) -> dict[str, str]:
    return {
        "id": CONVERSATION_ID,
        "status": status,
        "phase": "planning",
        "currentTool": "society",
        "title": "Managed fixture task",
        **({"createdAt": created_at} if created_at is not None else {}),
    }


def message(message_id: str, role: str, text: str) -> dict[str, str]:
    return {"id": message_id, "conversationId": CONVERSATION_ID, "role": role, "text": text, "at": now()}


def event(event_type: str, sequence: int, **payload: Any) -> dict[str, Any]:
    return {
        "schemaVersion": "omega-workspace/v1",
        "seq": sequence,
        "conversationId": CONVERSATION_ID,
        "at": now(),
        "type": event_type,
        **payload,
    }


def managed_events() -> tuple[tuple[bool, dict[str, Any]], ...]:
    """Return (durable, event) frames. Durable IDs are the managed resume cursor."""
    return (
        (True, event("status", 1, status="active")),
        (False, event("message_delta", 1, messageId="fixture-agent-1", role="agent", delta="managed streamed response ")),
        (True, event("activity", 2, step={"id": "society-1", "kind": "society", "title": "fixture Society progress", "status": "ok"})),
        (True, event("memory_write", 3, memoryWrite={"id": "memory-1", "kind": "fixture-memory", "tier": "project", "producer": "fixture", "at": now()})),
        (True, event("artifact", 4, artifact={"id": "artifact-1", "name": "fixture-report.txt", "sha256": "fixture-sha256", "bytes": 12, "mime": "text/plain", "at": now(), "downloadUrl": "/workspace/artifacts/artifact-1"})),
        (True, event("message_complete", 5, message=message("fixture-agent-1", "agent", "managed streamed response complete"))),
        (True, event("cost", 6, costUsd=0.001, tokens=12)),
    )


@dataclass(frozen=True)
class FixtureReceipt:
    healthz: int
    creates: int
    lists: int
    details: int
    event_cursors: tuple[int, ...]
    durable_ids: tuple[int, ...]
    cancels: int
    control_statuses: int
    trees: int
    evidence: int
    browser: int
    authenticated: bool

    def milestones(self) -> dict[str, bool]:
        return {
            "connection-loss": self.event_cursors == (0, 3),
            "cursor-resume": self.durable_ids == (1, 2, 3, 4, 5, 6),
            "no-duplicates": len(self.durable_ids) == len(set(self.durable_ids)),
            "managed-wire": self.healthz >= 1 and self.creates == 1 and self.details >= 1,
            "session-resume": self.lists >= 1 and self.details >= 3,
            "managed-control": self.cancels >= 1 and self.control_statuses >= 1,
            "references": self.trees >= 1 and self.evidence >= 1 and self.browser >= 1,
            "authenticated": self.authenticated,
        }


class FixtureDaemon:
    """A minimal managed daemon that stores no bearer or prompt content in its request log."""

    def __init__(self, bearer: str = DUMMY_BEARER) -> None:
        self._bearer = bearer
        self._lock = threading.Lock()
        self._created = False
        self._created_at = now()
        self._canceled = False
        self._requests: list[dict[str, object]] = []
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def handle(self) -> None:
                try:
                    super().handle()
                except (BrokenPipeError, ConnectionResetError):
                    # The TUI deliberately tears down keep-alive/SSE sockets during cancellation.
                    # A reset while BaseHTTPRequestHandler is reading the next request is normal.
                    self.close_connection = True

            def record(self, method: str, path: str) -> bool:
                authenticated = self.headers.get("authorization") == f"Bearer {owner._bearer}"
                with owner._lock:
                    owner._requests.append({
                        "method": method,
                        "path": path,
                        "lastEventId": self.headers.get("last-event-id"),
                        "authenticated": authenticated,
                    })
                return authenticated

            def respond(self, status: int, body: object) -> None:
                payload = json.dumps(body).encode("utf-8")
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def sse(self, durable: bool, payload: dict[str, Any]) -> None:
                if durable:
                    self.wfile.write(f"id: {payload['seq']}\n".encode("utf-8"))
                self.wfile.write(f"event: {payload['type']}\n".encode("utf-8"))
                self.wfile.write(b"data: ")
                self.wfile.write(json.dumps(payload).encode("utf-8"))
                self.wfile.write(b"\n\n")
                self.wfile.flush()

            def do_GET(self) -> None:  # noqa: N802
                path = urlparse(self.path).path
                authenticated = self.record("GET", path)
                if path == "/healthz":
                    self.respond(200, {"ok": True})
                    return
                if not authenticated:
                    self.respond(401, {"message": "fixture authentication required"})
                    return
                if path == "/workspace/conversations":
                    with owner._lock:
                        conversations = [
                            conversation("canceled" if owner._canceled else "active", owner._created_at)
                        ] if owner._created else []
                    self.respond(200, {
                        "schemaVersion": "omega-workspace/v1",
                        "generatedAt": now(),
                        "conversations": conversations,
                    })
                    return
                if path == f"/workspace/conversations/{CONVERSATION_ID}":
                    with owner._lock:
                        canceled = owner._canceled
                    messages = [message("fixture-user-1", "user", "managed fixture task")]
                    if canceled:
                        messages.append(message("fixture-agent-1", "agent", "managed streamed response complete"))
                    self.respond(200, {
                        "schemaVersion": "omega-workspace/v1", "generatedAt": now(),
                        "conversation": conversation("canceled" if canceled else "active", owner._created_at),
                        "messages": messages, "receipts": [], "artifacts": [], "memoryWrites": [],
                    })
                    return
                if path == f"/workspace/conversations/{CONVERSATION_ID}/events":
                    self.stream_events()
                    return
                if path == f"/workspace/conversations/{CONVERSATION_ID}/control-status":
                    self.respond(200, {"runStatus": "canceled" if owner.canceled else "active", "phase": "planning", "currentTool": "society"})
                    return
                if path == f"/workspace/conversations/{CONVERSATION_ID}/tree":
                    self.respond(200, {"integrity": "fixture-tree-integrity"})
                    return
                if path == f"/workspace/conversations/{CONVERSATION_ID}/evidence":
                    self.respond(200, {"verified": True, "integrity": {"hash": "fixture-evidence-hash"}})
                    return
                if path == f"/workspace/conversations/{CONVERSATION_ID}/browser/session":
                    self.respond(200, {"sessionId": "fixture-browser-session"})
                    return
                if path == "/workspace/artifacts/artifact-1":
                    self.respond(200, {"id": "artifact-1"})
                    return
                self.respond(404, {"message": "fixture route not found"})

            def do_POST(self) -> None:  # noqa: N802
                path = urlparse(self.path).path
                authenticated = self.record("POST", path)
                if not authenticated:
                    self.respond(401, {"message": "fixture authentication required"})
                    return
                if path == "/workspace/conversations":
                    with owner._lock:
                        owner._created = True
                        owner._canceled = False
                    self.respond(200, {
                        "schemaVersion": "omega-workspace/v1", "generatedAt": now(),
                        "conversation": conversation("active", owner._created_at),
                        "firstMessage": message("fixture-user-1", "user", "managed fixture task"),
                    })
                    return
                if path == f"/workspace/conversations/{CONVERSATION_ID}/cancel":
                    with owner._lock:
                        owner._canceled = True
                    self.respond(200, {"ok": True})
                    return
                self.respond(404, {"message": "fixture route not found"})

            def stream_events(self) -> None:
                try:
                    after = int(self.headers.get("last-event-id", "0"))
                except ValueError:
                    self.respond(400, {"message": "invalid Last-Event-ID"})
                    return
                try:
                    self.send_response(200)
                    self.send_header("content-type", "text/event-stream")
                    self.send_header("cache-control", "no-cache")
                    self.end_headers()
                    for durable, payload in managed_events():
                        sequence = payload["seq"]
                        if durable and sequence <= after:
                            continue
                        if not durable and after > 0:
                            continue
                        self.sse(durable, payload)
                        # Deliberately end the first connection after durable cursor 3. The managed
                        # stream must reconnect with Last-Event-ID: 3 before it can see the rest.
                        if after == 0 and durable and sequence == 3:
                            self.close_connection = True
                            return
                    # Keep the managed task active briefly so Ctrl-C exercises SDK cancel/control-status.
                    time.sleep(1.2)
                    self.sse(True, event("status", 7, status="canceled" if owner.canceled else "done"))
                    self.sse(True, event("done", 8))
                except (BrokenPipeError, ConnectionResetError):
                    # Ctrl-C cancellation and TUI exit may close the SSE socket before the fixture's
                    # delayed terminal frames. That is a normal client lifecycle, not a daemon fault.
                    self.close_connection = True

            def log_message(self, _format: str, *_args: object) -> None:
                return

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @property
    def url(self) -> str:
        host, port = self.server.server_address[:2]
        return f"http://{host}:{port}"

    @property
    def canceled(self) -> bool:
        with self._lock:
            return self._canceled

    def receipt(self) -> FixtureReceipt:
        with self._lock:
            requests = tuple(self._requests)
        def count(method: str, path: str) -> int:
            return sum(item["method"] == method and item["path"] == path for item in requests)
        event_path = f"/workspace/conversations/{CONVERSATION_ID}/events"
        cursors = tuple(int(item["lastEventId"] or "0") for item in requests if item["path"] == event_path)
        durable_ids: list[int] = []
        for cursor in cursors:
            if cursor == 0:
                durable_ids.extend((1, 2, 3))
            elif cursor == 3:
                durable_ids.extend((4, 5, 6))
        authenticated = all(item["authenticated"] is True for item in requests if item["path"] != "/healthz")
        return FixtureReceipt(
            healthz=count("GET", "/healthz"),
            creates=count("POST", "/workspace/conversations"),
            lists=count("GET", "/workspace/conversations"),
            details=count("GET", f"/workspace/conversations/{CONVERSATION_ID}"),
            event_cursors=cursors,
            durable_ids=tuple(durable_ids),
            cancels=count("POST", f"/workspace/conversations/{CONVERSATION_ID}/cancel"),
            control_statuses=count("GET", f"/workspace/conversations/{CONVERSATION_ID}/control-status"),
            trees=count("GET", f"/workspace/conversations/{CONVERSATION_ID}/tree"),
            evidence=count("GET", f"/workspace/conversations/{CONVERSATION_ID}/evidence"),
            browser=count("GET", f"/workspace/conversations/{CONVERSATION_ID}/browser/session"),
            authenticated=authenticated,
        )

    def __enter__(self) -> "FixtureDaemon":
        self.thread.start()
        return self

    def __exit__(self, *_: object) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)


def receipt_json(receipt: FixtureReceipt) -> dict[str, object]:
    """A safe diagnostic form: it intentionally contains neither bearer nor task text."""
    return asdict(receipt)
