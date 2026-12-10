"""Model-only loopback service for the deployed gateway-routing proof.

The existing P4 Messages boundary is loaded unchanged from an explicit path.
Only model responses are synthetic. No SDK/agent/transport is replaced. Audit
rows contain closed enums and request sequence integers only: never raw paths,
URLs, bodies, headers, keys or exceptions. A separate diagnostic file beside the
audit file records, per request, the sequence and the printable User-Agent, and
the query-free path only for requests outside the closed path classes; never
bodies, keys or any other header.
This service is not an outbound-network sandbox; the cloud runner owns policy.
"""
import argparse
import importlib.util
import json
from pathlib import Path
import re
import threading
from urllib.parse import urlsplit

DUMMY_KEY = "stand-in-not-a-key"
CHAT_MODEL = "gateway-fixture"
CHAT_ANSWER = "gateway-ok"


def printable(value):
    return "".join(char for char in str(value) if " " <= char <= "~")[:200]


def make_server(messages_source, audit_path, port=0):
    spec = importlib.util.spec_from_file_location("gateway_messages_boundary", messages_source)
    boundary = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(boundary)
    audit_path = Path(audit_path)
    detail_path = audit_path.with_name(audit_path.stem + "-detail.jsonl")
    lock = threading.Lock()
    request_seq = 0

    class Handler(boundary.ModelHandler):
        def parse_request(self):
            nonlocal request_seq
            with lock:
                request_seq += 1
                self._audit_seq = request_seq
            return super().parse_request()

        def _send(self, status, body, content_type="application/json"):
            nonlocal request_seq
            path = urlsplit(self.path).path
            route = {"/v1/messages": "messages", "/v1/chat/completions": "chat"}.get(path, "unknown")
            path_class = path if path in (
                "/v1/messages", "/v1/messages/count_tokens", "/v1/models", "/v1/chat/completions") else (
                "/v1/models/{id}" if re.fullmatch(r"/v1/models/[^/]+", path) else "other")
            method_name = self.command if self.command in (
                "GET", "POST", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS") else "other"
            with lock:
                # Also number errors emitted before BaseHTTPRequestHandler parses a request.
                if not hasattr(self, "_audit_seq"):
                    request_seq += 1
                    self._audit_seq = request_seq
                row = {"route": route, "method": "post" if self.command == "POST" else "other",
                       "status": "ok" if status == 200 else "refused", "seq": self._audit_seq,
                       "pathClass": path_class, "methodName": method_name}
                with audit_path.open("a", encoding="utf-8") as output:
                    output.write(json.dumps(row, separators=(",", ":")) + "\n")
                headers = getattr(self, "headers", None)
                detail = {"seq": self._audit_seq, "userAgent": printable(headers.get("User-Agent", "") if headers else "")}
                if path_class == "other":
                    detail["rawPath"] = printable(path)
                with detail_path.open("a", encoding="utf-8") as output:
                    output.write(json.dumps(detail, separators=(",", ":")) + "\n")
            super()._send(status, body, content_type)

        def do_POST(self):
            route = urlsplit(self.path).path
            if route == "/v1/messages":
                if self.headers.get("x-api-key") != DUMMY_KEY:
                    self.send_error(401)
                    return
                # Preserve the existing text-only, system-role-aware Messages API boundary.
                super().do_POST()
                return
            if route != "/v1/chat/completions":
                self.send_error(404)
                return
            if self.headers.get("Authorization") != "Bearer " + DUMMY_KEY:
                self.send_error(401)
                return
            lengths = self.headers.get_all("Content-Length", [])
            if (self.headers.get("Transfer-Encoding") is not None or len(lengths) != 1
                    or not re.fullmatch(r"[0-9]{1,10}", lengths[0])):
                self.send_error(400)
                return
            length = int(lengths[0])
            if length > boundary.MAX_BODY_BYTES:
                self.send_error(413)
                return
            if self.headers.get_content_type() != "application/json":
                self.send_error(415)
                return
            try:
                raw = self.rfile.read(length)
                if len(raw) != length:
                    raise ValueError()
                payload = json.loads(raw)
                messages = payload.get("messages")
                if (payload.get("model") != CHAT_MODEL or not isinstance(messages, list)
                        or not messages or not isinstance(payload.get("stream", False), bool)):
                    raise ValueError()
                if not all(isinstance(item, dict) and item.get("role") in
                           ("system", "developer", "user", "assistant") and
                           isinstance(item.get("content"), str) for item in messages):
                    raise ValueError()
                if not any(item["role"] == "user" and item["content"].strip() for item in messages):
                    raise ValueError()
            except (ValueError, TypeError, AttributeError, UnicodeError, RecursionError):
                self.send_error(400)
                return
            except (OSError, TimeoutError):
                self.send_error(408)
                return
            common = {"id": "chatcmpl-gateway-fixture", "created": 1, "model": CHAT_MODEL}
            usage = {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}
            if payload.get("stream", False):
                chunks = [
                    {**common, "object": "chat.completion.chunk", "choices": [
                        {"index": 0, "delta": {"role": "assistant", "content": CHAT_ANSWER}, "finish_reason": None}]},
                    {**common, "object": "chat.completion.chunk", "choices": [
                        {"index": 0, "delta": {}, "finish_reason": "stop"}]},
                ]
                if payload.get("stream_options", {}).get("include_usage"):
                    chunks.append({**common, "object": "chat.completion.chunk", "choices": [], "usage": usage})
                body = "".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n"
                self._send(200, body.encode(), "text/event-stream")
            else:
                response = {**common, "object": "chat.completion", "choices": [
                    {"index": 0, "message": {"role": "assistant", "content": CHAT_ANSWER}, "finish_reason": "stop"}],
                    "usage": usage}
                self._send(200, json.dumps(response).encode())

    return boundary.ModelServer(("127.0.0.1", port), Handler)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("messages_source")
    parser.add_argument("audit_path")
    parser.add_argument("port_file")
    parser.add_argument("--port", type=int, default=18765)
    args = parser.parse_args()
    with make_server(args.messages_source, args.audit_path, args.port) as server:
        Path(args.port_file).write_text(str(server.server_port), encoding="ascii")
        server.serve_forever()
