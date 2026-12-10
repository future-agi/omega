"""Entry scoping for the Postgres Store (one schema, one `store` table per deployment, many entries).

SQLite keeps each entry's Store in its own file. Under Postgres every entry of a deployment shares the deployment's table,
so each entry's namespaces are stored under one extra leading label (`entry_label`, a digest of the entry id: it holds no
caller text and never contains a dot). The project's graph code, the HTTP routes and the harness only ever see the
namespaces without that label; another entry's rows are neither returned nor addressable (get, put, delete, search, list).
The label is a fixed-width digest of the entry id alone (no delimiter join of caller text, no wildcard character), so two
entries never share one; and a row the database returns whose label is not the caller's own is REFUSED (ScopeRefused),
never passed through.
"""
from __future__ import annotations

import hashlib

from langgraph.store.base import GetOp, Item, ListNamespacesOp, MatchCondition, PutOp, SearchOp

from omega_bridge.saver_scope import ScopeRefused


def entry_label(entry_id):
    return "e" + hashlib.sha256(str(entry_id).encode("utf-8")).hexdigest()[:32]


def _translate_in(label, op):
    scope = (label,)
    if isinstance(op, (GetOp, PutOp)):
        return op._replace(namespace=scope + tuple(op.namespace))
    if isinstance(op, SearchOp):
        return op._replace(namespace_prefix=scope + tuple(op.namespace_prefix))
    if isinstance(op, ListNamespacesOp):
        conditions = []
        has_prefix = False
        for condition in op.match_conditions or ():
            if condition.match_type == "prefix":
                has_prefix = True
                conditions.append(MatchCondition(match_type="prefix", path=scope + tuple(condition.path)))
            else:
                conditions.append(condition)
        if not has_prefix:
            conditions.insert(0, MatchCondition(match_type="prefix", path=scope))
        depth = None if op.max_depth is None else op.max_depth + 1
        return op._replace(match_conditions=tuple(conditions), max_depth=depth)
    raise ValueError("Unsupported Store operation")


def _strip(label, namespace):
    namespace = tuple(namespace)
    if not namespace or namespace[0] != label:
        raise ScopeRefused()  # a row outside the caller's scope is never unwrapped
    return namespace[1:]


def _translate_out(label, result):
    if result is None:
        return None
    if isinstance(result, Item):
        result.namespace = _strip(label, result.namespace)
        return result
    if isinstance(result, list):
        out = []
        for entry in result:
            if isinstance(entry, Item):
                entry.namespace = _strip(label, entry.namespace)
                out.append(entry)
            elif isinstance(entry, tuple):
                out.append(_strip(label, entry))
            else:
                out.append(entry)
        return out
    return result


_CLASSES = {}


def _scoped_class(base):
    """A subclass of the store's own class with the SAME name, so project code that inspects `type(store).__name__`
    still sees the native backend; only the batch entry points differ (they rewrite namespaces)."""
    scoped = _CLASSES.get(base)
    if scoped is None:
        def batch(self, ops):
            ops = list(ops)
            return [_translate_out(self.scope_label, r) for r in base.batch(self, [_translate_in(self.scope_label, op) for op in ops])]

        async def abatch(self, ops):
            ops = list(ops)
            return [_translate_out(self.scope_label, r) for r in await base.abatch(self, [_translate_in(self.scope_label, op) for op in ops])]

        scoped = type(base.__name__, (base,), {"batch": batch, "abatch": abatch, "__module__": base.__module__,
                                               "__qualname__": base.__qualname__})
        _CLASSES[base] = scoped
    return scoped


def EntryScopedStore(store, entry_id):
    """Restrict the opened `store` (an instance this call owns) to one entry; returns the same object."""
    if not isinstance(entry_id, str) or not entry_id:
        raise ScopeRefused()  # no entry, no scope: never the whole deployment's table
    store.scope_label = entry_label(entry_id)
    store.__class__ = _scoped_class(type(store))
    return store
