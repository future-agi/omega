"""Project auth for omega serve, written in Python: one `@auth.authenticate` handler and `@auth.on` handlers
by "*", "<resource>" or "<resource>:<action>" (also `@auth.on.runs.create`). Handlers may be async.
omega serve runs them with `python -m omega_client.auth_serve`; the package README has an example.
"""

__all__ = ["Auth", "RESOURCES", "ACTIONS"]

RESOURCES = ("server", "entries", "assistants", "threads", "runs", "receipts", "datasets", "experiments",
             "dev", "docs", "store", "metrics", "crons", "prompts", "projects", "annotationQueues", "prices")
ACTIONS = ("read", "search", "create", "update", "delete", "create_run", "cancel", "stream")
# Resources whose routes are decided as read or write, so a handler may also be keyed "<resource>:write"
# ("prices:write" allows custom price edits). The same set as omega serve's Python policy check.
READ_WRITE_RESOURCES = ("projects", "prices")
# The one resource whose operations are asked as read, write and (deleting a queue) delete only.
READ_WRITE_ONLY_RESOURCE = "annotationQueues"
READ_WRITE_ONLY_ACTIONS = ("read", "write", "delete")


def _action_ok(resource, action):
    if resource == READ_WRITE_ONLY_RESOURCE:
        return action in READ_WRITE_ONLY_ACTIONS
    return action in ACTIONS or (action == "write" and resource in READ_WRITE_RESOURCES)


def _checked(key):
    parts = key.split(":") if isinstance(key, str) else []
    if key == "*" or (len(parts) in (1, 2) and parts[0] in RESOURCES and (len(parts) == 1 or _action_ok(parts[0], parts[1]))):
        return key
    raise ValueError(f"unknown auth key {key!r}: use '*', a resource, or 'resource:action'")


def _handler(handler):
    if not callable(handler):
        raise TypeError("an auth handler must be callable")
    return handler


class _On:
    """auth.on(key) names a key; auth.on.runs is the key "runs" and auth.on.runs.create is "runs:create"."""

    def __init__(self, auth, key=None):
        self._auth, self._key = auth, key

    def __call__(self, target):
        if self._key is None:
            return _On(self._auth, _checked(target))
        return self._auth._register(self._key, target)

    def __getattr__(self, name):
        if name.startswith("_"):
            raise AttributeError(name)
        return _On(self._auth, _checked(name if self._key is None else f"{self._key}:{name}"))


class Auth:
    """A project's authentication and authorization handlers for omega serve."""

    def __init__(self):
        self._authenticate = None
        self._handlers = {}
        self.on = _On(self)

    def authenticate(self, handler):
        """Register the one authentication handler; it returns {"id", "attributes"?} or None."""
        if self._authenticate is not None:
            raise ValueError("Auth already has an authenticate handler")
        self._authenticate = _handler(handler)
        return handler

    def _register(self, key, handler):
        if key in self._handlers:
            raise ValueError(f"auth key {key!r} already has a handler")
        self._handlers[_checked(key)] = _handler(handler)
        return handler
