"""langgraph.json `checkpointer.serde`: the serializer every checkpoint saver of a project uses.

Settings are opt-in per project and absent by default (no serde key means LangGraph's default serializer and the same
stored bytes). Two keys are accepted, `pickle_fallback` (a boolean) and `allowed_json_modules` (null, or explicit
`[module, ..., symbol]` lists). Every refusal names the key and echoes no value, and happens before project code is imported.

The host decides, from its own configuration, whether the project runs where a stored row must not run code. The restricted
rules apply unless the operator sets OMEGA_BRIDGE_SERDE_SINGLE_TENANT=1 in the host configuration, and they still apply under
per-deployment child identities (Layout H) or a platform-provisioned deployment. The host passes its decision as
OMEGA_BRIDGE_SERDE_RESTRICTED, exactly "0" or "1", in every child's start environment; `capture` reads it once and refuses any
other value, an absent one included. Under the restricted rules `pickle_fallback: true` is refused, a stored pickle row is
not decoded, every listed module must live in a top-level package inside the project folder, and no listed name may shadow
a standard-library, built-in or already-imported module.
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

RESTRICTED_VARIABLE = "OMEGA_BRIDGE_SERDE_RESTRICTED"
SERDE_KEYS = frozenset({"allowed_json_modules", "pickle_fallback"})
MAX_MODULES = 256
_SEGMENT = re.compile(r"[A-Za-z_][A-Za-z0-9_]*", re.ASCII)
# Roots whose import or construction runs code or reaches the system, matched on the first segment and every dotted prefix.
FORBIDDEN_ROOTS = frozenset({
    "os", "posix", "nt", "sys", "subprocess", "builtins", "importlib", "pickle", "marshal", "shelve", "ctypes", "runpy", "code",
    "codeop", "pty", "socket", "shutil", "multiprocessing", "concurrent",
    "pdb", "bdb", "timeit", "cProfile", "profile", "pydoc", "_posixsubprocess", "io", "_io", "codecs", "posixpath", "ntpath",
    "tempfile", "glob", "webbrowser", "ensurepip", "venv", "site", "asyncio", "threading",
    "_ctypes", "imp", "zipimport", "pkgutil", "_pickle", "copyreg", "dbm", "operator", "functools", "types", "inspect", "gc",
    "signal", "select", "selectors", "ssl", "http", "urllib", "ftplib", "smtplib", "xmlrpc", "linecache", "sysconfig",
    "distutils", "setuptools", "pip"})
# Module paths refused with everything under them.
FORBIDDEN_PREFIXES = (("langchain_core", "runnables"), ("langchain_experimental",), ("langgraph", "pregel"))

_STATE = {"restricted": None, "serde": None, "imported": frozenset()}
FLAG_REFUSED = "checkpointer.serde restriction flag is missing or invalid"


def capture(environ):
    """Read the host's restriction flag once (the bootstrap removes every OMEGA_* name before project code runs).

    The host always sets it to exactly "0" or "1": anything else, absent included, refuses the start (it fails closed).
    """
    value = environ.pop(RESTRICTED_VARIABLE, None)
    if value not in ("0", "1"):
        raise RuntimeError(FLAG_REFUSED)
    _STATE["restricted"] = value == "1"
    _STATE["imported"] = frozenset(name.casefold() for name in sys.modules)


def restricted():
    # A process that has not captured the flag (it was not started by the host) is restricted.
    return _STATE["restricted"] is not False


def serde():
    """The project's serializer, or None for LangGraph's default."""
    return _STATE["serde"]


def _refuse(message):
    raise ValueError(message)


def _flatten(segments):
    return [part for segment in segments for part in segment.split(".")]


def _check_module(entry, root, is_restricted):
    if not isinstance(entry, list) or not 2 <= len(entry) <= 16 or not all(isinstance(item, str) for item in entry):
        _refuse("checkpointer.serde.allowed_json_modules must be null or a list of [module, ..., symbol] string lists")
    path = tuple(_flatten(entry))
    if path[0] in FORBIDDEN_ROOTS or any(path[:len(prefix)] == prefix for prefix in FORBIDDEN_PREFIXES):
        _refuse("checkpointer.serde.allowed_json_modules names a module that is always refused")
    if not all(_SEGMENT.fullmatch(item) for item in entry):
        _refuse("checkpointer.serde.allowed_json_modules entries must be explicit Python identifiers, with no wildcard or prefix form")
    if is_restricted:
        top = path[0]
        names = {name.casefold() for name in (*sys.stdlib_module_names, *sys.builtin_module_names)} | _STATE["imported"]
        if top.casefold() in names:
            _refuse("checkpointer.serde.allowed_json_modules names a module that shadows a standard-library or imported module")
        package, module = root / top / "__init__.py", root / (top + ".py")
        inside = [item for item in (package, module) if item.is_file() and not item.is_symlink() and item.resolve().is_relative_to(root.resolve())]
        if not inside or (root / top).is_symlink():
            _refuse("checkpointer.serde.allowed_json_modules must name a top-level package inside the project folder here")
    return tuple(entry)


def parse(settings, root, is_restricted=None):
    """The validated serde settings as `{pickle_fallback, allowed_json_modules}`; raises ValueError naming the key only."""
    is_restricted = restricted() if is_restricted is None else is_restricted
    if not isinstance(settings, dict) or not settings or set(settings) - SERDE_KEYS:
        _refuse("checkpointer.serde takes allowed_json_modules and pickle_fallback only")
    pickle = settings.get("pickle_fallback", False)
    if type(pickle) is not bool:
        _refuse("checkpointer.serde.pickle_fallback must be true or false")
    if pickle and is_restricted:
        _refuse("checkpointer.serde.pickle_fallback is refused in a hosted deployment and with per-deployment child identities")
    modules = settings.get("allowed_json_modules")
    if modules is not None:
        if not isinstance(modules, list) or len(modules) > MAX_MODULES:
            _refuse("checkpointer.serde.allowed_json_modules must be null or a list of at most 256 [module, ..., symbol] lists")
        modules = [_check_module(entry, Path(root), is_restricted) for entry in modules]
    return {"pickle_fallback": pickle, "allowed_json_modules": modules}


def configure(settings, root, present=True):
    """Validate `settings` (the checkpointer.serde value; `present=False` when the key is absent) and build the project's serializer.

    A present `null` is refused by name, as Studio refuses it.
    """
    if not present:
        _STATE["serde"] = None
        return None
    parsed = parse(settings, root)
    from langgraph.checkpoint.serde.jsonplus import JsonPlusSerializer

    _STATE["serde"] = JsonPlusSerializer(pickle_fallback=parsed["pickle_fallback"], allowed_json_modules=parsed["allowed_json_modules"])
    return _STATE["serde"]
