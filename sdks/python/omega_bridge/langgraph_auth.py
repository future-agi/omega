"""Runs a langgraph.json `auth.path` (a langgraph_sdk.Auth) for omega serve over stdio.

    python -I -B langgraph_auth.py <module> <export>

The working directory is the project root. omega serve starts this with the same interpreter
rule as the Python LangGraph bridge child (the project's .venv python, else python3) and speaks
omega-auth/1 with it: one UTF-8 JSON object per line, one request at a time. stdout carries
protocol lines only; the project's prints and every traceback go to stderr, never to a caller.

LangGraph Platform semantics, translated to omega serve's auth seam:
- `@auth.authenticate` gets `method`, `path`, `headers` (lowercase bytes names and values) and
  `authorization` by parameter name. It returns a user id string, a dict with `identity`, or an
  object with an `identity` attribute. None, a raise or anything else answers 401.
- `@auth.on...` handlers get `ctx` (an AuthContext) and `value`. The most specific handler for
  the operation's LangGraph resource and action decides: (resource, action), (resource, "*"),
  ("*", action), then the global handler. A projects or annotationQueues delete with no delete
  handler is decided by the resource's write handler before (resource, "*"), and by ("*", "write")
  before the global handler. Prices are decided only by a prices handler. With none, a LangGraph resource (threads, assistants,
  crons, store) goes on, and an Omega-only one (deployment, receipts, datasets, ...) is 403 unless
  it is a server read.
  None or True allows, False is 403, a dict is a metadata filter, and
  Auth.exceptions.HTTPException(404) is 404 (any other status is 403 with its detail).
- A create's metadata additions (and its returned filter) stamp the new thread, assistant (preset) or, for a stateless
  run, the thread its interrupt keeps; a stateless run also keeps its filter as the scope of the preset and project it names.
- Any other raise, an unusable filter, or a `value` change omega serve cannot apply answers
  {"error": true}: serve refuses the request (fail-closed), never allows it.
"""
import asyncio
import copy
import importlib
import inspect
import json
import os
import re
import sys
import traceback
from pathlib import Path

PROTOCOL = "omega-auth/1"
FORBIDDEN = {"allow": False, "status": 403, "reason": "Forbidden"}
IDENTIFIER = re.compile(r"[A-Za-z_][A-Za-z0-9_]*\Z")
AUTHENTICATE_PARAMETERS = ("method", "path", "headers", "authorization")
# The LangGraph resource and action each omega operation is authorized as, where the
# resource/action rule below would say something else.
OPERATIONS = {
    "createCron": ("crons", "create"), "createThreadCron": ("crons", "create"),
    "listCrons": ("crons", "search"), "getCron": ("crons", "read"),
    "updateCron": ("crons", "update"), "deleteCron": ("crons", "delete"),
    "runCron": ("threads", "create_run"),
    "updateThreadState": ("threads", "update"),
    "continueRun": ("threads", "create_run"), "resumeRun": ("threads", "create_run"),
    "rerunRun": ("threads", "create_run"), "forkRun": ("threads", "create_run"),
    "resolveInterrupt": ("threads", "create_run"), "resolveInterrupts": ("threads", "create_run"),
    "listStoreNamespaces": ("store", "list_namespaces"),
}
RUN_ACTIONS = {"create": "create_run", "read": "read", "search": "read", "stream": "read",
               "update": "update", "cancel": "update", "delete": "delete"}
STORE_ACTIONS = {"read": "get", "search": "search", "create": "put", "update": "put", "delete": "delete"}
# A cron operation's own request is asked as crons; the threads asks serve makes for it (a thread
# cron's run, a newThread cron's delegated thread actions) keep their threads action.
CRON_OPERATIONS = {"createCron", "createThreadCron", "listCrons", "getCron", "updateCron", "deleteCron", "runCron"}
# A schedule on a thread is governed by the policy for that thread: the cron operations that read, list, change or delete
# existing crons are asked as threads as well, with the action a run on the thread would take (a read, a search, a create_run).
CRON_THREAD_ACTIONS = {"listCrons": "search", "getCron": "read", "updateCron": "create_run", "deleteCron": "create_run"}
# LangGraph Platform's resources: with no handler for one, the request goes on as it does there.
LANGGRAPH_RESOURCES = {"threads", "assistants", "crons", "store"}
# Omega-only asks that stay open with no handler: reads with nothing user-owned.
OPEN_UNHANDLED = {("server", "read"), ("docs", "read")}
RESERVED_IDENTITY_PREFIXES = ("token:", "service:", "channel:", "dispatch:")
# The resources whose delete is decided by their write handler when no delete handler exists (actions.ts DELETE_DECIDED_BY_WRITE).
DELETE_DECIDED_BY_WRITE = {"projects", "annotationQueues"}
# The resources an any-resource ("*", action) or global handler does not decide (actions.ts serveHandlerOf: prices skips `*`).
NOT_COVERED_BY_ANY = {"prices"}
# Omega applies a stamp where a thread or an assistant (a preset) is created: the new row's metadata.
STAMPS = {"createThread", "copyThread", "createPreset"}
# A stateless run is stamped too (a kept pause becomes a thread that carries the stamp) and keeps its read filter, which
# scopes the preset and tracing project the run names.
STAMPS_AND_FILTERS = {"createRun", "createRunStream"}


class AuthError(Exception):
    """A refusal the handler asked for (403 or 404)."""

    def __init__(self, status, reason):
        super().__init__(reason)
        self.status, self.reason = status, reason


def _encode(message):
    return json.dumps(message, allow_nan=False, separators=(",", ":")) + "\n"


def selector(root, module, name):
    """The import name of `./pkg/mod.py` and its export, checked as the bridge checks graph selectors."""
    if not (isinstance(module, str) and module.startswith("./") and module.endswith(".py") and module != "./__init__.py"):
        raise ValueError("auth.path names ./path/to/module.py:export")
    parts = module[2:-3].split("/")
    if not all(IDENTIFIER.match(part) for part in parts) or not IDENTIFIER.match(name) or name.startswith("_"):
        raise ValueError("auth.path module parts and export must be public Python identifiers")
    file = (root / module[2:]).resolve()
    if file != root.joinpath(*module[2:].split("/")) or not file.is_file():
        raise ValueError("auth.path must name a regular file inside the project without symbolic links")
    return ".".join(parts[:-1] if parts[-1] == "__init__" else parts)


def load(root, module, name):
    from langgraph_sdk import Auth

    dotted = selector(root, module, name)
    sys.path.insert(0, str(root))
    auth = getattr(importlib.import_module(dotted), name, None)
    if not isinstance(auth, Auth) or auth._authenticate_handler is None:
        raise TypeError("the export is not a langgraph_sdk.Auth with an authenticate handler")
    try:
        parameters = inspect.signature(auth._authenticate_handler).parameters.values()
    except (TypeError, ValueError):
        raise TypeError("the authenticate handler has no inspectable signature") from None
    for parameter in parameters:
        if parameter.kind in (parameter.VAR_POSITIONAL, parameter.VAR_KEYWORD) or parameter.default is not parameter.empty:
            continue
        if parameter.name not in AUTHENTICATE_PARAMETERS:
            raise TypeError(f"authenticate asks for {parameter.name!r}; omega serve passes only "
                            + ", ".join(AUTHENTICATE_PARAMETERS))
    return auth


_loop = None


def _call(handler, **kwargs):
    """A coroutine runs on one event loop kept for the worker's life."""
    global _loop
    result = handler(**kwargs)
    if not inspect.isawaitable(result):
        return result
    if _loop is None:
        _loop = asyncio.new_event_loop()
    return _loop.run_until_complete(result)


def _json_safe(value):
    try:
        return json.loads(json.dumps(value, allow_nan=False))
    except (TypeError, ValueError):
        return None


def authenticate(auth, request):
    from langgraph_sdk.auth.exceptions import HTTPException

    headers = {}
    for key, item in (request.get("headers") or {}).items():
        if isinstance(item, list):
            item = ", ".join(str(part) for part in item)
        if isinstance(key, str) and isinstance(item, str):
            headers[key.lower().encode("latin-1", "replace")] = item.encode("latin-1", "replace")
        else:
            raise ValueError("malformed headers")
    supplied = {"method": request.get("method"), "path": request.get("pathname"), "headers": headers,
                "authorization": headers.get(b"authorization", b"").decode("latin-1") or None}
    parameters = inspect.signature(auth._authenticate_handler).parameters
    try:
        result = _call(auth._authenticate_handler, **{key: value for key, value in supplied.items() if key in parameters})
    except HTTPException:
        return None
    if result is None:
        return None
    if isinstance(result, str):
        user = {"identity": result}
    elif isinstance(result, dict):
        user = dict(result)
    elif hasattr(result, "identity"):
        user = {key: getattr(result, key) for key in ("identity", "display_name", "permissions", "is_authenticated")
                if hasattr(result, key)}
    else:
        raise ValueError("authenticate returned no identity")
    identity = user.get("identity")
    if not (isinstance(identity, str) and identity.strip()) or user.get("is_authenticated", True) is False:
        return None
    if identity.startswith(RESERVED_IDENTITY_PREFIXES) or identity.strip().lower().startswith("service:"):
        # Non-user principals (principal_user) own these spellings (service: in any case); a user never shares their filters.
        return None
    permissions = user.get("permissions", [])
    if isinstance(permissions, (tuple, set, frozenset)):
        permissions = list(permissions)
    if not (isinstance(permissions, list) and all(isinstance(item, str) for item in permissions)):
        raise ValueError("permissions must be a list of strings")
    user["permissions"] = permissions
    safe = {key: item for key, item in user.items() if isinstance(key, str) and (item is None or _json_safe(item) is not None)}
    return {"id": identity, "attributes": {"langgraph": {"user": safe}}}


class User:
    """ctx.user: a BaseUser rebuilt from the identity authenticate returned."""

    def __init__(self, fields):
        self._fields = dict(fields)

    @property
    def identity(self):
        return self._fields["identity"]

    @property
    def display_name(self):
        return self._fields.get("display_name") or self.identity

    @property
    def is_authenticated(self):
        return self._fields.get("is_authenticated", True)

    @property
    def permissions(self):
        return tuple(self._fields.get("permissions") or ())

    def __getitem__(self, key):
        return self._fields[key]

    def __contains__(self, key):
        return key in self._fields

    def __iter__(self):
        return iter(self._fields)

    def __getattr__(self, name):
        try:
            return self._fields[name]
        except KeyError:
            raise AttributeError(name) from None


def principal_user(principal):
    """The LangGraph user for omega's request principal; a non-user principal keeps its own id."""
    if not isinstance(principal, dict):
        raise ValueError("malformed principal")
    if principal.get("kind") == "user":
        attributes = principal.get("attributes") or {}
        fields = ((attributes.get("langgraph") or {}).get("user") if isinstance(attributes, dict) else None) or {}
        if not isinstance(fields, dict):
            raise ValueError("malformed principal")
        fields = dict(fields, identity=principal.get("id"))
    else:
        fields = {"identity": f"{principal.get('kind')}:{principal.get('id', '')}", "permissions": [], "kind": principal.get("kind")}
    if not (isinstance(fields.get("identity"), str) and fields["identity"].strip()):
        raise ValueError("malformed principal")
    return User(fields)


def target(request):
    """The LangGraph (resource, action) an omega operation is authorized as."""
    operation, resource, action = request.get("operationId"), request.get("resource"), request.get("action")
    if operation in OPERATIONS and not (operation in CRON_OPERATIONS and resource == "threads"):
        return OPERATIONS[operation]
    if resource == "threads":
        return "threads", "read" if action == "stream" else action
    if resource == "runs":
        return "threads", RUN_ACTIONS.get(action, action)
    if resource == "entries":
        return "assistants", action
    if resource == "store":
        return "store", STORE_ACTIONS.get(action, action)
    return resource, action


def handler_for(auth, resource, action):
    """The handler that decides (resource, action), in omega serve's order (actions.ts serveHandlerOf): (resource, action),
    then (resource, "*"), then ("*", action), then the global handler. A DELETE_DECIDED_BY_WRITE delete with no delete
    handler asks (resource, "write") right after (resource, "delete"), and ("*", "write") right after ("*", "delete"), so it
    never needs less than a write (authorize also asks ("*", "write") when ("*", "delete") decides). Prices are not covered by
    an any-resource or global handler; a served price write is not sent here, as omega serve's table for this worker is `*` only."""
    keys = [(resource, action), (resource, "*")]
    if resource not in NOT_COVERED_BY_ANY:
        keys.append(("*", action))
    if action == "delete" and resource in DELETE_DECIDED_BY_WRITE:
        keys.insert(1, (resource, "write"))
        keys.append(("*", "write"))
    for key in keys:
        if key in auth._handlers:
            return auth._handlers[key][-1]
    if resource in NOT_COVERED_BY_ANY:
        return None
    return auth._global_handlers[-1] if auth._global_handlers else None


def value_for(request, resource, stamping):
    context = request.get("resourceContext") or {}
    value = {}
    if isinstance(context, dict):
        for source, name in (("threadId", "thread_id"), ("runId", "run_id")):
            if isinstance(context.get(source), str):
                value[name] = context[source]
    if stamping:
        value["metadata"] = {}
    # Set by the server only (the request is built by the host, never from client input): this ask checks the caller's stamp for a
    # run that names a filtered entry, and nothing is created. A top-level key, never inside `metadata` (there it would be a stamp).
    # AuthContext is a slots dataclass, so the marker rides in `value`; a handler that deletes it trips the value-change guard (500).
    if request.get("stampCheck") is True:
        value["omega_stamp_check"] = True
    if resource == "store":
        value["namespace"] = ()
        named = store_target(request)
        if named is not None:
            value["namespace"], key = named
            if key is not None:
                value["key"] = key
    return value


def store_target(request):
    """The namespace (a prefix, for a search or a listing) and the key of a Store operation as the host read them from the request;
    None when it could not: then a handler's allow has nothing it was checked against."""
    named = request.get("storeTarget")
    if not isinstance(named, dict):
        return None
    namespace, key = named.get("namespace"), named.get("key")
    if not isinstance(namespace, list) or not all(isinstance(part, str) for part in namespace) or not (key is None or isinstance(key, str)):
        return None
    return tuple(namespace), key


def store_handler(auth, action):
    """The handler that the project wrote for the Store itself (@auth.on.store, or one of its actions), or None."""
    return next((auth._handlers[key][-1] for key in (("store", action), ("store", "*")) if key in auth._handlers), None)


def _filter(value):
    """A LangGraph filter as omega's exact string matches; anything else cannot be applied."""
    out = {}
    for key, item in value.items():
        if isinstance(item, dict) and set(item) == {"$eq"}:
            item = item["$eq"]
        if not (isinstance(key, str) and isinstance(item, str)):
            raise ValueError("omega serve applies only exact string metadata filters")
        out[key] = item
    return out


def _decide(auth, request, user, resource, action, stamping):
    """One LangGraph handler's answer: a refusal dict, or ("allow", filter, stamp)."""
    from langgraph_sdk.auth.exceptions import HTTPException
    from langgraph_sdk.auth.types import AuthContext

    handler = handler_for(auth, resource, action)
    if handler is None:
        return ("allow", {}, {}) if covered_without_handler(resource, action) else dict(FORBIDDEN)
    value = value_for(request, resource, stamping)
    before = copy.deepcopy(value)
    context = AuthContext(permissions=list(user.permissions), user=user, resource=resource, action=action)
    try:
        result = _call(handler, ctx=context, value=value)
    except HTTPException as error:
        status = 404 if error.status_code == 404 else 403
        return {"allow": False, "status": status, "reason": str(error.detail)}
    except AssertionError:
        # LangGraph's own example of a Store handler: assert namespace[0] == ctx.user.identity.
        if resource != "store":
            raise
        return dict(FORBIDDEN)
    if result is False:
        return dict(FORBIDDEN)
    if result is not None and result is not True and not isinstance(result, dict):
        raise ValueError("a handler returns None, a bool or a filter dict")
    found = _filter(result) if isinstance(result, dict) else {}
    if resource == "store":
        # Fail-closed: an allow counts only from a handler of the Store that was shown the namespace. A filter has no metadata to match,
        # a namespace that the handler wrote anew is not used by the operation, and an any-resource or global handler that allows has
        # not said that it looks at namespaces.
        if store_target(request) is None or store_handler(auth, action) is not handler:
            raise ValueError("a store operation is allowed only by a store handler that sees its namespace")
        if isinstance(value.get("namespace"), list):
            value["namespace"] = tuple(value["namespace"])
        if isinstance(result, dict) or value != before:
            raise ValueError("omega serve applies neither a filter nor a changed value to a store operation")
        return "allow", {}, {}
    if value != before:
        changed = {key for key in set(value) | set(before) if value.get(key) != before.get(key)}
        metadata = value.get("metadata")
        if changed != {"metadata"} or not isinstance(metadata, dict):
            raise ValueError("omega serve cannot apply this change to value")
        added = _filter(metadata)
        # A create's metadata additions become its stamp. Elsewhere only LangGraph's add-owner idiom (the
        # metadata repeats the returned filter, which is applied) is harmless; any other change cannot apply.
        if not stamping and any(found.get(key) != item for key, item in added.items()):
            raise ValueError("omega serve cannot apply this change to value")
        return "allow", found, (added if stamping else {})
    return "allow", found, {}


def covered_without_handler(resource, action):
    """With no handler, LangGraph resources go on (parity); Omega-only ones are refused but server reads."""
    return resource in LANGGRAPH_RESOURCES or (resource, action) in OPEN_UNHANDLED


def asks(request):
    """The (resource, action, stamping) asks an operation must pass, in order."""
    resource, action = target(request)
    operation = request.get("operationId")
    if operation == "copyThread":
        # LangGraph reads the source thread before copying it: its read filter must match the source.
        return [("threads", "read", False), (resource, action, True)]
    if operation == "createThreadCron":
        # Scheduling runs on a thread is a crons create and a threads create_run on that thread.
        return [("crons", "create", False), (resource, action, False)]
    if operation in CRON_THREAD_ACTIONS and request.get("resource") != "threads" and (request.get("principal") or {}).get("kind") != "dispatch":
        # The cron's own ask is crons; the schedule's thread is asked too, so a threads-only policy scopes crons as it scopes the thread.
        # (A dispatch credential's schedules are scoped by their creator and tenant, never by a thread owner.)
        return [(resource, action, False), ("threads", CRON_THREAD_ACTIONS[operation], False)]
    return [(resource, action, operation in STAMPS or operation in STAMPS_AND_FILTERS)]


def write_asks(auth, wanted):
    """A DELETE_DECIDED_BY_WRITE delete that the ("*", "delete") handler decides also asks ("*", "write") when one exists: both
    must allow, so the delete never needs less than a write."""
    extra = []
    for resource, action, _ in wanted:
        if (action == "delete" and resource in DELETE_DECIDED_BY_WRITE and ("*", "write") in auth._handlers
                and ("*", "delete") in auth._handlers and handler_for(auth, resource, action) is auth._handlers[("*", "delete")][-1]):
            extra.append((resource, "write", False))
    return wanted + extra


def authorize(auth, request):
    wanted = write_asks(auth, asks(request))
    if all(handler_for(auth, r, a) is None and covered_without_handler(r, a) for r, a, _ in wanted):
        return {"allow": True, "implicit": True}  # No handler decided: serve's implicit allow, never a creator grant.
    user = principal_user(request.get("principal"))
    read_filter, stamp = {}, None
    for resource, action, stamping in wanted:
        answer = _decide(auth, request, user, resource, action, stamping)
        if isinstance(answer, dict):
            return answer
        _, found, added = answer
        if stamping:
            stamp = dict(added, **found)
            if request.get("operationId") not in STAMPS_AND_FILTERS:
                continue
        for key, item in found.items():
            if read_filter.get(key, item) != item:
                # Two filters no metadata can match at once hide the thread.
                return {"allow": False, "status": 404, "reason": "Not found"}
            read_filter[key] = item
    decision = {"allow": True, "metadata": stamp} if stamp else {"allow": True}
    return dict(decision, filter=read_filter) if read_filter else decision


def answer(auth, raw):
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
            return _encode({"id": request_id, "user": authenticate(auth, request)})
        if message.get("op") == "authorize" and message.get("key") == "*":
            return _encode({"id": request_id, "decision": authorize(auth, request)})
        raise ValueError("unknown op or handler key")
    except Exception:
        traceback.print_exc(file=sys.stderr)
        return _encode({"id": request_id, "error": True})


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    # Private copies of the protocol streams; fd 0 is /dev/null and fd 1 is stderr for the project.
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
            raise ValueError("usage: langgraph_auth.py <module> <export>")
        auth = load(Path.cwd().resolve(), *argv)
    except BaseException:
        traceback.print_exc(file=sys.stderr)
        send(_encode({"protocol": PROTOCOL, "ready": False}))
        return 2
    # Always asked, even with no @auth.on handler: Omega-only resources are refused unless a handler allows them.
    send(_encode({"protocol": PROTOCOL, "ready": True, "handlers": ["*"]}))
    for raw in lines:
        send(answer(auth, raw))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
