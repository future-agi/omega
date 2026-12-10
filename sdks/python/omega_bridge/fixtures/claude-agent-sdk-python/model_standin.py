"""Stateless text-only Messages API stand-in, not an SDK/agent replacement.

Put [fixture:first=CASE_ID] in the first user turn (1-64 ASCII letters,
letters/digits/underscore/hyphen). Replies contain first_marker (or null) and
user_turns, computed solely from supplied history. System-reminder spans and
reminder-only user messages are excluded; top-level system text is ignored.
No prompt text, headers, or errors are logged. No outbound requests are made.
Documented in-message system instructions are validated but never counted as users:
https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages
Localhost binding alone does not isolate the SDK; the cloud runner owns that.
"""

import json
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit
from uuid import uuid4

MODEL = "claude-opus-5-5"
MAX_BODY_BYTES = 1024 * 1024
_MARKER = re.compile(r"\[fixture:first=([A-Za-z0-9_-]{1,64})\]")
_REMINDER = re.compile(r"<system-reminder>.*?(?:</system-reminder>|\Z)", re.DOTALL)


def history_reply(payload):
    """Return synthetic facts, never recover missing history from server state."""
    if not isinstance(payload, dict) or payload.get("model") != MODEL:
        raise ValueError("Unsupported request")
    if not isinstance(payload.get("stream", False), bool):
        raise ValueError("Invalid stream flag")
    messages = payload.get("messages")
    if not isinstance(messages, list) or not messages:
        raise ValueError("Missing messages")
    users = []
    for message in messages:
        if not isinstance(message, dict) or message.get("role") not in ("user", "assistant", "system"):
            raise ValueError("Invalid message")
        content = message.get("content")
        if isinstance(content, list):
            if any(not isinstance(block, dict) or block.get("type") != "text"
                   or not isinstance(block.get("text"), str) for block in content):
                raise ValueError("Only text blocks are supported")
            content = "\n".join(block["text"] for block in content)
        if not isinstance(content, str):
            raise ValueError("Only text content is supported")
        visible = _REMINDER.sub("", content).strip()
        if message["role"] == "user" and visible:
            users.append(visible)
    if not users:
        raise ValueError("Missing user text")
    # Text-only Messages API system groups follow a user and end the request or
    # precede an assistant. Server-tool-result predecessors are outside this fixture.
    for index, message in enumerate(messages):
        if message["role"] != "system" or (index and messages[index - 1]["role"] == "system"):
            continue
        end = index + 1
        while end < len(messages) and messages[end]["role"] == "system":
            end += 1
        if (index == 0 or messages[index - 1]["role"] != "user"
                or (end < len(messages) and messages[end]["role"] != "assistant")):
            raise ValueError("Invalid system placement")
    marker = _MARKER.search(users[0])
    return json.dumps({"first_marker": marker.group(1) if marker else None,
                       "user_turns": len(users)}, separators=(",", ":"))


def message_response(payload):
    return {"id": "msg_fixture_" + uuid4().hex, "type": "message", "role": "assistant",
            "content": [{"type": "text", "text": history_reply(payload)}],
            "model": MODEL, "stop_reason": "end_turn", "stop_sequence": None,
            "usage": {"input_tokens": 1, "output_tokens": 1}}


def sse_response(message):
    """Emit the documented text-only sequence; token usage is synthetic."""
    start = {**message, "content": [], "stop_reason": None,
             "usage": {"input_tokens": 1, "output_tokens": 0}}
    events = [
        {"type": "message_start", "message": start},
        {"type": "content_block_start", "index": 0,
         "content_block": {"type": "text", "text": ""}},
        {"type": "content_block_delta", "index": 0,
         "delta": {"type": "text_delta", "text": message["content"][0]["text"]}},
        {"type": "content_block_stop", "index": 0},
        {"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": None},
         "usage": {"output_tokens": 1}},
        {"type": "message_stop"},
    ]
    return "".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n"
                   for event in events).encode("utf-8")


class ModelHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def setup(self):
        super().setup()
        self.connection.settimeout(5)

    def log_message(self, format, *args):
        pass

    def _send(self, status, body, content_type="application/json"):
        self.close_connection = True
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_error(self, code, message=None, explain=None):
        # Never echo the stdlib's request-derived error message or exception.
        body = {"type": "error", "error": {"type": "invalid_request_error",
                "message": "Stand-in request refused", "status": code}}
        self._send(code, json.dumps(body).encode("utf-8"))

    def do_GET(self):
        self.send_error(405 if urlsplit(self.path).path == "/v1/messages" else 404)

    do_HEAD = do_GET

    def do_POST(self):
        if urlsplit(self.path).path != "/v1/messages":
            self.send_error(404)
            return
        lengths = self.headers.get_all("Content-Length", [])
        if self.headers.get("Transfer-Encoding") is not None:
            self.send_error(400)
            return
        if not lengths:
            self.send_error(411)
            return
        if len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,10}", lengths[0]):
            self.send_error(400)
            return
        length = int(lengths[0])
        if length > MAX_BODY_BYTES:
            self.send_error(413)
            return
        if self.headers.get_content_type() != "application/json":
            self.send_error(415)
            return
        try:
            raw = self.rfile.read(length)
            if len(raw) != length:
                raise ValueError("Truncated body")
            payload = json.loads(raw.decode("utf-8"))
            message = message_response(payload)
        except (ValueError, UnicodeError, RecursionError):
            self.send_error(400)
            return
        except (TimeoutError, OSError):
            self.send_error(408)
            return
        if payload.get("stream", False):
            self._send(200, sse_response(message), "text/event-stream")
        else:
            self._send(200, json.dumps(message).encode("utf-8"))


class ModelServer(ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        # Even unexpected socket/parser failures must not dump request details.
        pass


def make_server(port=0):
    return ModelServer(("127.0.0.1", port), ModelHandler)


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Local synthetic model; no provider forwarding")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    with make_server(args.port) as server:
        server.serve_forever()
