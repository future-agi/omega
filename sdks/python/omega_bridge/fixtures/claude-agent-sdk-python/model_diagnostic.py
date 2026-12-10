"""Closed role projection around unchanged model behavior for each proof arm."""
import importlib.util
import json
from pathlib import Path
import sys
import threading

args = sys.argv[1:]
position = args.index("--driver")
driver_path = Path(args[position + 1])
del args[position:position + 2]
out = Path(args[args.index("--out") + 1])
if not driver_path.is_absolute() or not out.is_absolute() or out.with_name("model-diagnostic.json").exists():
    raise SystemExit(2)
spec = importlib.util.spec_from_file_location("p4_actual_driver", driver_path)
driver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(driver)
original_load = driver.load_model
lock = threading.Lock()
records = []
overflow = [False]
guards = {
    "Unsupported request": "unsupported_request",
    "Invalid stream flag": "invalid_stream_flag",
    "Missing messages": "missing_messages",
    "Invalid message": "invalid_message_shape",
    "Only text blocks are supported": "non_text_block",
    "Only text content is supported": "non_text_content",
    "Missing user text": "missing_user_text",
    "Invalid system placement": "invalid_system_placement",
}
roles = ("user", "assistant", "system", "other")
block_names = ("string", "text", "image", "thinking", "redacted_thinking", "tool_use", "tool_result", "server_tool_use", "other")


def load_model():
    model = original_load()
    history_reply = model.history_reply

    def projected(payload):
        row = {"request_is_object": isinstance(payload, dict),
               "model_equals_expected": isinstance(payload, dict) and payload.get("model") == model.MODEL,
               "roles": {name: 0 for name in roles}, "blocks": {name: 0 for name in block_names},
               "guard": "accepted", "count_limit_reached": False}
        messages = payload.get("messages") if isinstance(payload, dict) else None
        if isinstance(messages, list):
            row["count_limit_reached"] = len(messages) > 1000
            for message in messages[:1000]:
                role = message.get("role") if isinstance(message, dict) else None
                row["roles"][role if role in roles else "other"] += 1
                content = message.get("content") if isinstance(message, dict) else None
                if isinstance(content, str):
                    row["blocks"]["string"] += 1
                elif isinstance(content, list):
                    row["count_limit_reached"] |= len(content) > 1000
                    for block in content[:1000]:
                        kind = block.get("type") if isinstance(block, dict) else None
                        row["blocks"][kind if kind in block_names else "other"] += 1
                else:
                    row["blocks"]["other"] += 1
        try:
            return history_reply(payload)
        except ValueError as error:
            message = error.args[0] if len(error.args) == 1 and isinstance(error.args[0], str) else None
            row["guard"] = guards.get(message, "unclassified_guard")
            if row["guard"] == "unsupported_request":
                row["guard"] = "unsupported_model_id" if row["request_is_object"] and not row["model_equals_expected"] else "request_shape"
            raise
        except Exception:
            row["guard"] = "unexpected_exception"
            raise
        finally:
            with lock:
                if len(records) < 32:
                    records.append(row)
                else:
                    overflow[0] = True

    model.history_reply = projected
    return model


driver.load_model = load_model
sys.argv = [str(driver_path), *args]
result = 1
try:
    result = driver.main()
finally:
    report = {"schema": "p4-model-closed-diagnostic/2", "fixture_behavior_unchanged": True,
              "records": records, "overflow": overflow[0], "driver_exit": result,
              "limits": "Roles are closed enums only; no raw identifiers, headers, content, exception strings or session files retained."}
    with out.with_name("model-diagnostic.json").open("x", encoding="utf-8") as handle:
        json.dump(report, handle, sort_keys=True, indent=2, allow_nan=False)
        handle.write("\n")
raise SystemExit(result)
