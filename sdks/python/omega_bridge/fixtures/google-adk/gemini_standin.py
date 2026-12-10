"""Model-only Gemini API stand-in for the ADK fixture. Standard library only; no key is checked.

The project is unchanged: google-genai sends its requests here because GOOGLE_GEMINI_BASE_URL names
this server. The replies are fixed by the conversation it is sent:
- "What time is it in <City>?" asks for ADK's get_current_time tool with that city;
- the tool's result is answered in text, streamed in three chunks;
- "Which city did I ask about?" answers from the earlier user turns the request carries, so a
  second turn shows whether ADK restored the thread's history;
- a request that offers ADK's finish_task tool (an agent in task mode) is answered by calling it.
Every request is logged as one JSON line (path, roles and part kinds, never a header). Any other
path is answered 404 and logged, so a run shows which wire assumption failed.

usage: python3 -I gemini_standin.py <port-file> <log-file>
"""
import json
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

ROUTE = re.compile(r"/v1beta/models/([A-Za-z0-9._-]+):(generateContent|streamGenerateContent)")
CITY = re.compile(r"time is it in ([A-Z][a-z]+)")
PORT_FILE, LOG_FILE = sys.argv[1], sys.argv[2]


def texts(content):
    return " ".join(part.get("text", "") for part in content.get("parts", []) if isinstance(part, dict))


def reply(contents, tools=()):
    """The model turn for this conversation: (parts, chunks to stream the text in)."""
    last = contents[-1] if contents else {}
    offered = {d.get("name") for tool in tools for d in tool.get("functionDeclarations") or []}
    if "finish_task" in offered and last.get("role") == "user" and texts(last):
        return [{"functionCall": {"name": "finish_task", "args": {"result": "Task finished: " + texts(last)}}}]
    for part in last.get("parts", []):
        if "functionResponse" in part:
            result = part["functionResponse"].get("response") or {}
            return [f"The time in {result.get('city')} is ", f"{result.get('time')}", "."]
    said = texts(last)
    city = CITY.search(said)
    if city:
        return [{"functionCall": {"name": "get_current_time", "args": {"city": city.group(1)}}}]
    if "Which city did I ask about" in said:
        asked = [m.group(1) for c in contents[:-1] if c.get("role") == "user" for m in [CITY.search(texts(c))] if m]
        if asked:
            return ["You asked about ", asked[-1], "."]
        return ["You have not asked about ", "a city", " yet."]
    return ["I can tell ", "the time ", "in a city."]


def candidate(parts, finished):
    body = {"candidates": [{"content": {"role": "model", "parts": parts}, "index": 0}],
            "usageMetadata": {"promptTokenCount": 1, "candidatesTokenCount": 1, "totalTokenCount": 2},
            "modelVersion": "gemini-standin"}
    if finished:
        body["candidates"][0]["finishReason"] = "STOP"
    return body


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def record(self, status, body):
        contents = body.get("contents", []) if isinstance(body, dict) else []
        shape = [[c.get("role"), sorted(k for p in c.get("parts", []) for k in p)] for c in contents if isinstance(c, dict)]
        with open(LOG_FILE, "a", encoding="utf-8") as log:
            log.write(json.dumps({"method": self.command, "path": urlparse(self.path).path,
                                  "query": urlparse(self.path).query, "status": status, "contents": shape}) + "\n")

    def send(self, status, payload, kind="application/json"):
        data = payload.encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.record(404, {})
        self.send(404, json.dumps({"error": {"code": 404, "message": "stand-in: unknown path"}}))

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            body = {}
        route = ROUTE.fullmatch(urlparse(self.path).path)
        if not route:
            self.record(404, body)
            return self.send(404, json.dumps({"error": {"code": 404, "message": "stand-in: unknown path"}}))
        self.record(200, body)
        chunks = reply(body.get("contents") or [], body.get("tools") or [])
        if isinstance(chunks[0], dict):
            parts_list = [[chunks[0]]]
        else:
            parts_list = [[{"text": chunk}] for chunk in chunks]
        if route.group(2) == "generateContent":
            merged = parts_list[0] if len(parts_list) == 1 else [{"text": "".join(p[0]["text"] for p in parts_list)}]
            return self.send(200, json.dumps(candidate(merged, True)))
        events = [f"data: {json.dumps(candidate(parts, i == len(parts_list) - 1))}\r\n\r\n" for i, parts in enumerate(parts_list)]
        self.send(200, "".join(events), "text/event-stream")


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
with open(PORT_FILE, "w", encoding="utf-8") as port:
    port.write(str(server.server_address[1]))
server.serve_forever()
