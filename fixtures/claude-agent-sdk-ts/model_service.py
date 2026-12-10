"""Cloud-only stateless model service. The SDK, Query and CLI are never replaced.

The unchanged Python HTTP guard is exercised by actual TypeScript CLI requests.
Only closed counters cross stdout. No request bodies, headers or transcripts do.
"""
import importlib.util
import json
from pathlib import Path
import sys
import threading

spec = importlib.util.spec_from_file_location("ts_fixture_model", Path(__file__).with_name("model_standin.py"))
model = importlib.util.module_from_spec(spec)
spec.loader.exec_module(model)
original = model.history_reply
lock = threading.Lock()
guards = {"Unsupported request": "unsupported_request", "Invalid stream flag": "invalid_stream_flag",
          "Missing messages": "missing_messages", "Invalid message": "invalid_message",
          "Only text blocks are supported": "non_text_block", "Only text content is supported": "non_text_content",
          "Missing user text": "missing_user_text", "Invalid system placement": "invalid_system_placement"}
metrics = {"requests": 0, "accepted": 0, "refused": 0, "forced_errors": 0,
           "system_prompt_separate": 0, "other_routes": 0,
           "guards": {key: 0 for key in (*guards.values(), "unclassified")},
           "statuses": {key: 0 for key in ("200", "400", "404", "405", "408", "411", "413", "415", "501", "other")},
           "roles": {key: 0 for key in ("user", "assistant", "system", "other")},
           "blocks": {key: 0 for key in ("string", "text", "other")}}


def projected(payload):
    with lock:
        metrics["requests"] += 1
        messages = payload.get("messages", []) if isinstance(payload, dict) else []
        if isinstance(messages, list):
            for message in messages[:1000]:
                role = message.get("role") if isinstance(message, dict) else None
                metrics["roles"][role if role in metrics["roles"] else "other"] += 1
                content = message.get("content") if isinstance(message, dict) else None
                if isinstance(content, str):
                    metrics["blocks"]["string"] += 1
                elif isinstance(content, list):
                    for block in content[:1000]:
                        kind = block.get("type") if isinstance(block, dict) else None
                        metrics["blocks"]["text" if kind == "text" else "other"] += 1
                else:
                    metrics["blocks"]["other"] += 1
        try:
            reply = original(payload)  # Exact guard/response semantics, not Python acceptance.
        except Exception as error:
            metrics["refused"] += 1
            message = error.args[0] if len(error.args) == 1 and isinstance(error.args[0], str) else None
            metrics["guards"][guards.get(message, "unclassified")] += 1
            raise
        users = [message.get("content") for message in messages if message.get("role") == "user"]
        if "TS_CONFIGURED_SYSTEM_ONLY" in json.dumps(payload.get("system")) and "TS_CONFIGURED_SYSTEM_ONLY" not in json.dumps(users):
            metrics["system_prompt_separate"] += 1
        # An explicit model-boundary error scenario, not an SDK result fabrication.
        if users and "[fixture:error]" in json.dumps(users[-1]):
            metrics["forced_errors"] += 1
            raise ValueError("Synthetic model refusal")
        metrics["accepted"] += 1
        return reply


class CountHandler(model.ModelHandler):
    def send_response(self, code, message=None):
        with lock:
            metrics["statuses"][str(code) if str(code) in metrics["statuses"] else "other"] += 1
            if self.path.split("?", 1)[0] != "/v1/messages":
                metrics["other_routes"] += 1
        super().send_response(code, message)


model.history_reply = projected
with model.ModelServer(("127.0.0.1", 0), CountHandler) as server:
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    print(json.dumps({"kind": "ready", "port": server.server_address[1]}), flush=True)
    try:
        for line in sys.stdin:
            if line != "metrics\n":
                raise ValueError("Invalid service command")
            with lock:
                print(json.dumps(metrics, sort_keys=True), flush=True)
    finally:
        server.shutdown()
        thread.join(timeout=3)
