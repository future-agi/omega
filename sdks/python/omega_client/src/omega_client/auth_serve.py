"""Runs a project's omega_client.auth.Auth for omega serve over stdio.

    python -m omega_client.auth_serve <module file> <export name>

stdin and stdout carry one UTF-8 JSON object per line; stdout carries protocol lines only and
everything else, including the project's own prints, goes to stderr. Handlers run one at a time.
"""
import asyncio
import importlib.util
import json
import os
import sys
import traceback

from .auth import Auth

PROTOCOL = "omega-auth/1"
DENIED = {"allow": False, "status": 403, "reason": "Access denied"}
DECISION_KEYS = {"allow", "status", "reason", "metadata", "filter"}


def _encode(message):
    return json.dumps(message, allow_nan=False, separators=(",", ":")) + "\n"


def _strings(value):
    return isinstance(value, dict) and all(isinstance(k, str) and isinstance(v, str) for k, v in value.items())


def _user(value):
    if value is None:
        return None
    if not (isinstance(value, dict) and isinstance(value.get("id"), str) and value["id"].strip()):
        raise ValueError("authenticate must return None or a dict with a nonblank str id")
    if "attributes" in value and not isinstance(value["attributes"], dict):
        raise ValueError("user attributes must be a dict")
    if value.get("kind", "user") != "user":
        raise ValueError("a user's kind must be \"user\"")
    return {key: value[key] for key in ("id", "attributes") if key in value}


def _decision(value):
    if type(value) is bool:
        return {"allow": True} if value else dict(DENIED)
    if not (isinstance(value, dict) and type(value.get("allow")) is bool):
        raise ValueError("a decision must be a bool or a dict with a bool allow")
    if not set(value) <= DECISION_KEYS:
        raise ValueError("a decision has an unknown key")
    if value["allow"]:
        if not all(_strings(value[key]) for key in ("metadata", "filter") if key in value):
            raise ValueError("metadata and filter must map str to str")
        return {key: value[key] for key in ("allow", "metadata", "filter") if key in value}
    if not (type(value.get("status")) is int and value["status"] in (403, 404) and isinstance(value.get("reason"), str)):
        raise ValueError("a refusal needs status 403 or 404 and a str reason")
    return {"allow": False, "status": value["status"], "reason": value["reason"]}


_loop = None


def _call(handler, request):
    """Runs a handler; a coroutine runs on one event loop kept for the worker's life, so resources
    an async handler caches (a client session, a lock) stay usable on its next call."""
    global _loop
    result = handler(request)
    if not asyncio.iscoroutine(result):
        return result
    if _loop is None:
        _loop = asyncio.new_event_loop()
    return _loop.run_until_complete(result)


def _load(file, name):
    spec = importlib.util.spec_from_file_location("omega_project_auth", file)
    if spec is None or spec.loader is None:
        raise ImportError("the auth module cannot be loaded")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    auth = getattr(module, name, None)
    if not isinstance(auth, Auth) or auth._authenticate is None:
        raise TypeError("the export is not an omega_client.auth.Auth with an authenticate handler")
    return auth


def _answer(auth, raw):
    """One reply line for one request line; any failure is {"id", "error": true} with no detail."""
    request_id = None
    try:
        message = json.loads(raw.decode("utf-8"))
        if isinstance(message, dict) and type(message.get("id")) is int:
            request_id = message["id"]
        request = message.get("request") if request_id is not None else None
        if not isinstance(request, dict):
            raise ValueError("malformed request line")
        if message.get("op") == "authenticate":
            return _encode({"id": request_id, "user": _user(_call(auth._authenticate, request))})
        key = message.get("key")
        if message.get("op") == "authorize" and isinstance(key, str) and key in auth._handlers:
            return _encode({"id": request_id, "decision": _decision(_call(auth._handlers[key], request))})
        raise ValueError("unknown op or handler key")
    except Exception:
        traceback.print_exc(file=sys.stderr)
        return _encode({"id": request_id, "error": True})


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    # Keep private copies of the protocol streams, then point fd 0 at /dev/null and fd 1 at stderr so
    # nothing the project prints or reads (including child processes) touches the protocol.
    out = os.fdopen(os.dup(1), "w", encoding="utf-8", newline="\n")
    lines = os.fdopen(os.dup(0), "rb")
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    null = os.open(os.devnull, os.O_RDONLY)
    os.dup2(null, 0)
    os.close(null)
    sys.stdin = open(os.devnull, encoding="utf-8")

    def send(line):
        out.write(line)
        out.flush()

    try:
        if len(argv) != 2:
            raise ValueError("usage: python -m omega_client.auth_serve <module file> <export name>")
        auth = _load(*argv)
    except BaseException:
        traceback.print_exc(file=sys.stderr)
        send(_encode({"protocol": PROTOCOL, "ready": False}))
        return 2
    send(_encode({"protocol": PROTOCOL, "ready": True, "handlers": list(auth._handlers)}))
    for raw in lines:
        send(_answer(auth, raw))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
