"""Compatibility fallback when langgraph-checkpoint-sqlite imports orjson without declaring it.

langgraph-checkpoint-sqlite==3.1.3 executes ``import orjson`` in
``langgraph.store.sqlite.aio`` even though its wheel metadata does not declare
``orjson`` and newer ``langgraph-sdk`` releases depend on ``meteorjson`` instead.
When ``orjson`` is already installed this module is a no-op; otherwise it installs
a minimal stdlib-json compatible module in ``sys.modules['orjson']`` so native
LangGraph SQLite stores remain runnable in fresh environments.
"""
from __future__ import annotations

import datetime as _datetime
import json as _json
import sys as _sys
import types as _types
import uuid as _uuid


def _default_encode(value):
    if isinstance(value, (_datetime.datetime, _datetime.date, _datetime.time)):
        return value.isoformat()
    if isinstance(value, _uuid.UUID):
        return str(value)
    raise TypeError(f"Type is not JSON serializable: {type(value).__name__}")


def _build_orjson_module() -> _types.ModuleType:
    mod = _types.ModuleType("orjson")
    mod.__doc__ = "Stdlib JSON compatibility fallback for omega_bridge when orjson is absent."
    mod.JSONDecodeError = _json.JSONDecodeError
    mod.JSONEncodeError = TypeError

    # Standard orjson option bitmasks (values match upstream orjson constants).
    mod.OPT_APPEND_NEWLINE = 1 << 0
    mod.OPT_INDENT_2 = 1 << 1
    mod.OPT_NAIVE_UTC = 1 << 2
    mod.OPT_NON_STR_KEYS = 1 << 3
    mod.OPT_OMIT_MICROSECONDS = 1 << 4
    mod.OPT_PASSTHROUGH_DATACLASS = 1 << 5
    mod.OPT_PASSTHROUGH_DATETIME = 1 << 6
    mod.OPT_PASSTHROUGH_SUBCLASS = 1 << 7
    mod.OPT_SERIALIZE_DATACLASS = 1 << 8
    mod.OPT_SERIALIZE_NUMPY = 1 << 9
    mod.OPT_SERIALIZE_UUID = 1 << 10
    mod.OPT_SORT_KEYS = 1 << 11
    mod.OPT_STRICT_INTEGER = 1 << 12
    mod.OPT_UTC_Z = 1 << 13

    def dumps(obj, default=None, option=None) -> bytes:
        opts = int(option or 0)
        indent = 2 if (opts & mod.OPT_INDENT_2) else None
        sort_keys = bool(opts & mod.OPT_SORT_KEYS)
        separators = (",", ": ") if indent else (",", ":")

        def _fallback(item):
            if default is not None:
                try:
                    return default(item)
                except TypeError:
                    pass
            return _default_encode(item)

        text = _json.dumps(
            obj,
            default=_fallback,
            ensure_ascii=False,
            allow_nan=False,
            indent=indent,
            sort_keys=sort_keys,
            separators=separators,
        )
        if opts & mod.OPT_APPEND_NEWLINE:
            text += "\n"
        return text.encode("utf-8")

    def loads(data):
        if isinstance(data, memoryview):
            data = data.tobytes()
        if isinstance(data, (bytes, bytearray)):
            data = data.decode("utf-8")
        return _json.loads(data)

    mod.dumps = dumps
    mod.loads = loads
    return mod


def ensure_orjson() -> bool:
    """Ensure ``import orjson`` succeeds. Returns True if real orjson was already importable."""
    try:
        import orjson  # noqa: F401
        return True
    except ModuleNotFoundError:
        _sys.modules.setdefault("orjson", _build_orjson_module())
        return False
