"""omega-bridge/1 for the Pydantic AI agents named on the command line, standard library only (ANY-HARNESS-r2 P1)."""
import asyncio, importlib, json, os, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # python -I leaves this directory off the path
from pydantic_ai.messages import ModelRequest, ModelResponse, TextPart, UserPromptPart
from pydantic_ai.models.function import FunctionModel

AGENTS, FAILED = {}, {}
for name in sys.argv[1:]:
    try: AGENTS[name] = importlib.import_module(name).agent
    except Exception as error: FAILED[name] = f"{type(error).__name__}: {error}"

def text(value): return value if isinstance(value, str) else value.get("message", json.dumps(value)) if isinstance(value, dict) else json.dumps(value)

def remember(messages, info):  # Pydantic AI's own test model: it answers from the turns it was sent
    prompts = [p.content for m in messages if isinstance(m, ModelRequest) for p in m.parts if isinstance(p, UserPromptPart)]
    if "slowly" in str(prompts[-1]): time.sleep(8)
    return ModelResponse(parts=[TextPart(content=f"turn {len(prompts)}; first: {prompts[0]}")])

MODEL = None if os.environ.get("ANTHROPIC_API_KEY") else FunctionModel(remember)
ENTRIES = [{"id": n, "framework": "pydantic-ai-slim", "state": "replay", "streams": ["message"]} for n in AGENTS] + \
          [{"id": n, "loadError": {"code": "missing_dependency" if m.startswith("ModuleNotFoundError") else "module_failed", "message": m}} for n, m in FAILED.items()]

class Bridge(BaseHTTPRequestHandler):
    def reply(self, status, body):
        self.send_response(status); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(body.encode())
    def ok(self):
        if self.headers.get("authorization") == "Bearer " + os.environ["OMEGA_BRIDGE_TOKEN"]: return True
        self.reply(401, "{}")
    def do_GET(self):
        if not self.ok(): return
        if self.path == "/omega-bridge/v1/health": return self.reply(200, "{}")
        if self.path == "/omega-bridge/v1/describe": return self.reply(200, json.dumps({"protocol": "omega-bridge/1", "agent": {"language": "python", "version": sys.version.split()[0]}, "entries": ENTRIES}))
        self.reply(404, "{}")
    def do_POST(self):
        if not self.ok(): return
        run = json.loads(self.rfile.read(int(self.headers.get("content-length", "0"))) or b"{}")
        if self.path != "/omega-bridge/v1/runs": return self.reply(200, "{}")  # a cancel: the closed stream already ended it
        history = [ModelRequest(parts=[UserPromptPart(content=text(t["content"]))]) if t["role"] == "user" else ModelResponse(parts=[TextPart(content=text(t["content"]))]) for t in run["history"]]
        try:
            result = asyncio.run(AGENTS[run["entryId"]].run(text(run["input"]), message_history=history, model=MODEL))
            frames = [("message", {"text": result.output}), ("final", {"output": result.output})]
        except Exception as error: frames = [("error", {"message": f"{type(error).__name__}: {error}"})]
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.end_headers()
        try:
            for kind, data in frames: self.wfile.write(f"event: {kind}\ndata: {json.dumps(data)}\n\n".encode()); self.wfile.flush()
        except OSError: pass  # the run was cancelled: Studio closed the stream
    def log_message(self, *args): pass

threading.Thread(target=lambda: (sys.stdin.read(), os._exit(0)), daemon=True).start()  # Studio's worker is gone: stop
ThreadingHTTPServer(("127.0.0.1", int(os.environ["OMEGA_BRIDGE_PORT"])), Bridge).serve_forever()
