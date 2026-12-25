"""``import orjson`` for a project whose Python environment lacks the package.

LangGraph's SQLite Store (langgraph-checkpoint-sqlite 3.1.3) imports ``orjson`` without declaring it. It used to come
with langgraph-sdk; newer releases of langgraph-sdk and langsmith bring ``meteorjson`` instead, which is the same code
under another name. So ``import orjson`` finds, in this order: the project's own orjson, as if this module were not
there; meteorjson; and else a stand-in written with the standard library, which follows orjson's rules for what it
takes and refuses. What the stand-in lacks, it says by name.
"""
from __future__ import annotations

import datetime as _datetime
import enum as _enum
import importlib.abc as _abc
import importlib.machinery as _machinery
import importlib.util as _util
import json as _json
import re as _re
import sys as _sys
import uuid as _uuid

# As in orjson 3: a caller may combine or store the numbers.
_OPTIONS = {
    "OPT_INDENT_2": 1, "OPT_NAIVE_UTC": 2, "OPT_NON_STR_KEYS": 4, "OPT_OMIT_MICROSECONDS": 8, "OPT_SERIALIZE_NUMPY": 16,
    "OPT_SORT_KEYS": 32, "OPT_STRICT_INTEGER": 64, "OPT_UTC_Z": 128, "OPT_PASSTHROUGH_SUBCLASS": 256,
    "OPT_PASSTHROUGH_DATETIME": 512, "OPT_APPEND_NEWLINE": 1024, "OPT_PASSTHROUGH_DATACLASS": 2048,
    "OPT_SERIALIZE_DATACLASS": 0, "OPT_SERIALIZE_UUID": 0,  # On by default in orjson 3.
}
_DEPTH = 254  # Containers in containers, and calls of `default` for one value.


class Fragment:
    """JSON that is serialized already: ``dumps`` writes it as it is."""

    __slots__ = ("contents",)

    def __init__(self, contents):
        self.contents = contents


class _Writer:
    """Turns a value into what the standard library writes the way orjson does, or refuses it as orjson does."""

    def __init__(self, default, option):
        self.default = default
        self.on = {name for name, bit in _OPTIONS.items() if option & bit}
        self.fragments = []
        self.marker = _uuid.uuid4().hex

    def time(self, value):
        """A date, time, datetime or UUID as text; None for any other value."""
        kind = type(value)
        if kind is _uuid.UUID:
            return str(value)
        if kind not in (_datetime.datetime, _datetime.date, _datetime.time):
            return None
        if kind is _datetime.date:
            return value.isoformat()
        if "OPT_OMIT_MICROSECONDS" in self.on:
            value = value.replace(microsecond=0)
        if kind is _datetime.time:
            if value.tzinfo is not None:
                raise TypeError("datetime.time must not have tzinfo set")
            return value.isoformat()
        if value.tzinfo is None and "OPT_NAIVE_UTC" in self.on:
            value = value.replace(tzinfo=_datetime.timezone.utc)
        text = value.isoformat()
        return text[:-6] + "Z" if "OPT_UTC_Z" in self.on and text.endswith("+00:00") else text

    def key(self, key):
        if type(key) is str:
            return key
        if "OPT_NON_STR_KEYS" not in self.on:
            raise TypeError("Dict key must be str")
        if isinstance(type(key), _enum.EnumMeta):
            return self.key(key.value)
        if isinstance(key, str):
            return str.__str__(key)
        if key is None or type(key) in (bool, int, float):
            return _json.dumps(self.value(key, 0, 0))
        text = self.time(key)
        if text is None:
            raise TypeError("Dict key must a type serializable with OPT_NON_STR_KEYS")
        return text

    def items(self, pairs, depth):
        return {self.key(key): self.value(item, depth, 0) for key, item in pairs}

    def value(self, value, depth, calls):
        kind = type(value)
        if value is None or kind is bool or kind is str:
            return value
        if kind is int:
            bits = 53 if "OPT_STRICT_INTEGER" in self.on else 64
            low, high = (-(2 ** 53) + 1, 2 ** 53 - 1) if bits == 53 else (-(2 ** 63), 2 ** 64 - 1)
            if not low <= value <= high:
                raise TypeError(f"Integer exceeds {bits}-bit range")
            return value
        if kind is float:
            return value if value - value == 0 else None  # NaN and the infinities are null.
        dataclass = "OPT_PASSTHROUGH_DATACLASS" not in self.on and hasattr(kind, "__dataclass_fields__")
        if depth >= _DEPTH and (kind in (dict, list, tuple) or dataclass):
            raise TypeError("Recursion limit reached")
        if kind is dict:
            return self.items(value.items(), depth + 1)
        if kind is list or kind is tuple:
            return [self.value(item, depth + 1, 0) for item in value]
        text = None if "OPT_PASSTHROUGH_DATETIME" in self.on and kind is not _uuid.UUID else self.time(value)
        if text is not None:
            return text
        if isinstance(kind, _enum.EnumMeta):
            return self.value(value.value, depth, calls)
        if "OPT_PASSTHROUGH_SUBCLASS" not in self.on:
            for base, plain in ((str, str.__str__), (int, int.__int__), (list, list), (dict, dict)):
                if isinstance(value, base):
                    return self.value(plain(value), depth, calls)
        if dataclass:
            names = value.__dict__ if hasattr(value, "__dict__") else [
                name for name, field in kind.__dataclass_fields__.items() if field._field_type.name == "_FIELD"]
            return self.items([(name, getattr(value, name)) for name in names if not name.startswith("_")], depth + 1)
        if kind is Fragment:
            contents = value.contents
            if not isinstance(contents, (bytes, str)):
                raise TypeError("orjson.Fragment's content is not of type bytes or str")
            self.fragments.append(contents.decode("utf-8") if isinstance(contents, bytes) else contents)
            return f"{self.marker}-{len(self.fragments) - 1}"
        if "OPT_SERIALIZE_NUMPY" in self.on and kind.__module__ == "numpy" and hasattr(value, "tolist"):
            if value.dtype.kind in "biuf":
                return self.value(value.tolist(), depth, calls)
            if self.default is None:
                raise TypeError(f"Omega's stand-in for orjson cannot serialize numpy {value.dtype}: install the orjson package")
        refusal = f"Type is not JSON serializable: {kind.__name__}"
        if self.default is None:
            raise TypeError(refusal)
        if calls >= _DEPTH:
            raise TypeError("default serializer exceeds recursion limit")
        try:
            made = self.default(value)
        except Exception as error:
            raise TypeError(refusal) from error
        return self.value(made, depth, calls + 1)


def dumps(obj, /, default=None, option=None) -> bytes:
    if option is not None and (type(option) is not int or not 0 <= option < 4096):
        raise TypeError("Invalid opts")
    writer = _Writer(default, option or 0)
    indent = 2 if "OPT_INDENT_2" in writer.on else None
    text = _json.dumps(writer.value(obj, 0, 0), ensure_ascii=False, indent=indent, sort_keys="OPT_SORT_KEYS" in writer.on,
                       separators=(",", ": " if indent else ":"))
    if writer.fragments:
        text = _re.sub(f'"{writer.marker}-([0-9]+)"', lambda found: writer.fragments[int(found[1])], text)
    if "OPT_APPEND_NEWLINE" in writer.on:
        text += "\n"
    try:
        return text.encode("utf-8")
    except UnicodeEncodeError as error:
        raise TypeError("str is not valid UTF-8: surrogates not allowed") from error


def loads(data, /):
    def refuse(reason):
        raise _json.JSONDecodeError(reason, "", 0)
    if isinstance(data, (bytes, bytearray, memoryview)):
        try:
            data = bytes(data).decode("utf-8")
        except UnicodeDecodeError:
            refuse("str is not valid UTF-8: surrogates not allowed")
    elif not isinstance(data, str):
        refuse("Input must be bytes, bytearray, memoryview, or str")
    def number(digits):
        value = float(digits)
        return value if value - value == 0 else refuse("number is infinity when parsed as double")
    def integer(digits):  # Beyond 64 bits it is a double, as in orjson. Python itself refuses to read thousands of digits.
        value = int(digits) if len(digits) < 22 else 2 ** 64
        return value if -(2 ** 63) <= value < 2 ** 64 else number(digits)
    try:
        value = _json.loads(data, parse_int=integer, parse_float=number, parse_constant=lambda name: refuse(f"unexpected {name}"))
    except RecursionError:
        refuse("depth limit exceeded")
    if "\\ud" in data.lower() or not data.isascii():
        try:  # Half of a surrogate pair, spelled out or not, is no text.
            _json.dumps(value, ensure_ascii=False).encode("utf-8")
        except UnicodeEncodeError:
            refuse("lone surrogate in a string")
    return value


def _missing(name):
    raise AttributeError(f"Omega's stand-in for orjson has no {name!r}: install the orjson package in the project's Python environment")


class _StandIn(_abc.MetaPathFinder, _abc.Loader):
    """Asked last, at the moment of the import: an orjson that a finder before it knows is never hidden."""

    def find_spec(self, fullname, path=None, target=None):
        return _machinery.ModuleSpec(fullname, self, origin="omega_bridge") if fullname == "orjson" else None

    def create_module(self, spec):
        return None

    def exec_module(self, module):
        try:
            import meteorjson
        except ImportError:
            module.__doc__ = "Omega's stand-in for orjson, written with the standard library."
            module.__dict__.update(_OPTIONS, dumps=dumps, loads=loads, Fragment=Fragment,
                                   JSONDecodeError=_json.JSONDecodeError, JSONEncodeError=TypeError, __getattr__=_missing)
            return
        for name in (*meteorjson.__all__, "__version__"):
            setattr(module, name, getattr(meteorjson, name))


def ensure_orjson() -> bool:
    """Let ``import orjson`` succeed. Returns True when the environment has the package itself."""
    if not any(isinstance(finder, _StandIn) for finder in _sys.meta_path):
        _sys.meta_path.append(_StandIn())
    loaded = _sys.modules.get("orjson")
    spec = getattr(loaded, "__spec__", None) if loaded is not None else _util.find_spec("orjson")
    return not isinstance(getattr(spec, "loader", None), _StandIn)
