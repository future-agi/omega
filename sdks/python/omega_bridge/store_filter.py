"""Nested-object search filters for the native SQL Stores, with the reference's answer.

The reference (`langgraph.store.memory`, `_compare_values`) reads a plain object in a filter as a recursive subset of the
stored value: every filter key is compared with the stored key (a missing key reads as `None`), a list must have the same
length and order with each element compared the same way, and a scalar is compared with `==`. The native SQLite and
Postgres Stores refuse a nested object (`Unsupported operator`), and a dotted key reads as a path on SQLite only.

`native_filter(store, filter)` is the ONE translation, used by every bridge search path. A top-level field whose condition
is a plain object (no `$` key) becomes `{field: {"$omega_nested": _Nested(...)}}`: the native query builder hands that
operator to `store._get_filter_condition`, which this module wraps ONCE per Store instance. The condition is SQL on the
leaf paths, inside the same WHERE as every other filter, so limit and offset apply after it. Nothing is filtered in Python.

What is NOT the reference's answer, by design (each is refused or documented, never silently different):
- A missing key never matches, not even a `null` condition (the serve table's rule). The reference reads it as `None`.
- A boolean never equals a number (the reference has `True == 1`).
- An operator (`$`-prefixed key) below the top-level field is refused: the reference raises on a missing key there.
"""
from __future__ import annotations

import json
import math
import re

MAX_DEPTH = 8  # levels of objects and lists below the field
MAX_LEAVES = 64  # conditions one field may expand to
_KEY = re.compile(r"^[A-Za-z0-9_-]+$")
OPERATOR = "$omega_nested"
_INSTALLED = "_omega_nested_filter_installed"


class NestedFilterError(ValueError):
    """The condition cannot be answered identically on every Store; the message is safe to show a caller."""


class _Nested:
    """Server-built condition list. A client value is JSON and can never be an instance, so it is never honoured."""
    __slots__ = ("conditions",)

    def __init__(self, conditions):
        self.conditions = conditions


def is_nested_object(condition) -> bool:
    return isinstance(condition, dict) and not any(isinstance(key, str) and key.startswith("$") for key in condition)


def _expand(value, path, out, depth):
    if depth > MAX_DEPTH:
        raise NestedFilterError("A nested store filter is at most %d levels deep." % MAX_DEPTH)
    if len(out) >= MAX_LEAVES:
        raise NestedFilterError("A nested store filter has at most %d conditions." % MAX_LEAVES)
    if isinstance(value, dict):
        out.append(("object", tuple(path), None))
        for key, child in value.items():
            if not isinstance(key, str) or key.startswith("$"):
                raise NestedFilterError("A nested store filter compares plain values; an operator is only allowed on a top-level field.")
            if not _KEY.match(key):
                raise NestedFilterError("A nested store filter key is letters, digits, \"_\" or \"-\".")
            _expand(child, (*path, key), out, depth + 1)
    elif isinstance(value, (list, tuple)):
        out.append(("array", tuple(path), len(value)))
        for index, child in enumerate(value):
            _expand(child, (*path, index), out, depth + 1)
    elif value is None or isinstance(value, (bool, str)):
        out.append(("scalar", tuple(path), value))
    elif isinstance(value, (int, float)):
        if isinstance(value, float) and not math.isfinite(value):
            raise NestedFilterError("A nested store filter number must be finite.")
        out.append(("scalar", tuple(path), value))
    else:
        raise NestedFilterError("A nested store filter value is JSON.")


def conditions(value):
    out = []
    _expand(value, (), out, 1)
    return out


def refused(key, value) -> bool:
    """True when one top-level filter entry must be answered 400: an operator map with an unknown or mixed key, or a nested
    object this translation cannot answer identically. The route validators call this for every entry."""
    if not isinstance(value, dict):
        return False
    if any(isinstance(name, str) and name.startswith("$") for name in value):
        return any(name not in ("$eq", "$ne", "$gt", "$gte", "$lt", "$lte") for name in value)
    if _KEY.match(key) is None:  # a dotted field is a JSON path to the native Store: never combined with a nested object
        return True
    try:
        conditions(value)
    except NestedFilterError:
        return True
    return False


def _sqlite_path(path):
    return "$" + "".join("[%d]" % part if isinstance(part, int) else '."%s"' % part for part in path)


def _sqlite(field, leaves):
    # CAST: the Store keeps value as a BLOB, and SQLite 3.45 reads an 8-byte text blob such as {"n":{}} as malformed JSONB.
    sql, params = [], []
    for kind, path, arg in leaves:
        p = _sqlite_path((field, *path))
        if kind == "object":
            sql.append("json_type(CAST(value AS TEXT), ?) = 'object'"); params.append(p)
        elif kind == "array":
            sql.append("(json_type(CAST(value AS TEXT), ?) = 'array' AND json_array_length(CAST(value AS TEXT), ?) = ?)"); params += [p, p, arg]
        elif arg is None:
            sql.append("json_type(CAST(value AS TEXT), ?) = 'null'"); params.append(p)
        elif isinstance(arg, bool):
            sql.append("json_type(CAST(value AS TEXT), ?) = '%s'" % ("true" if arg else "false")); params.append(p)
        elif isinstance(arg, str):
            sql.append("(json_type(CAST(value AS TEXT), ?) = 'text' AND json_extract(CAST(value AS TEXT), ?) = ?)"); params += [p, p, arg]
        else:
            sql.append("(json_type(CAST(value AS TEXT), ?) IN ('integer', 'real') AND json_extract(CAST(value AS TEXT), ?) = ?)"); params += [p, p, float(arg)]
    return "(" + " AND ".join(sql) + ")", params


def _postgres(field, leaves):
    sql, params = [], []
    for kind, path, arg in leaves:
        p = [field, *(str(part) for part in path)]
        if kind == "object":
            sql.append("jsonb_typeof(value #> %s::text[]) = 'object'"); params.append(p)
        elif kind == "array":
            sql.append("(CASE WHEN jsonb_typeof(value #> %s::text[]) = 'array' THEN jsonb_array_length(value #> %s::text[]) END) = %s")
            params += [p, p, arg]
        else:
            sql.append("value #> %s::text[] = %s::jsonb"); params += [p, json.dumps(arg)]
    return "(" + " AND ".join(sql) + ")", params


def install(store):
    """Teach this Store instance's native query builder the nested operator. Idempotent; other operators are untouched."""
    if getattr(store, _INSTALLED, False):
        return
    from omega_bridge._orjson_compat import ensure_orjson
    ensure_orjson()
    from langgraph.store.sqlite.aio import AsyncSqliteStore
    build = _sqlite if isinstance(store, AsyncSqliteStore) else _postgres
    native = store._get_filter_condition

    def condition(key, op, value):
        if op == OPERATOR and isinstance(value, _Nested):
            return build(key, value.conditions)
        return native(key, op, value)

    store._get_filter_condition = condition
    setattr(store, _INSTALLED, True)


def native_filter(store, filter):
    """The filter to hand the native Store: nested-object fields rewritten, everything else as given.

    Raises NestedFilterError for a shape that cannot be answered identically (the caller answers 400)."""
    if not filter:
        return filter
    out, nested = {}, False
    for field, condition in filter.items():
        if isinstance(condition, dict) and any(isinstance(key, str) and key.startswith("$") for key in condition):
            if any(not (isinstance(key, str) and key.startswith("$")) for key in condition):
                raise NestedFilterError("A store filter cannot mix an operator with a plain key.")
            out[field] = condition  # operator object: the native comparison, as before
        elif isinstance(condition, dict):
            if not _KEY.match(str(field)):
                raise NestedFilterError("A store filter field is letters, digits, \"_\" or \"-\".")
            out[field] = {OPERATOR: _Nested(conditions(condition))}
            nested = True
        else:
            out[field] = condition
    if nested:
        install(store)
    return out
