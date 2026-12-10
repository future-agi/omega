"""Optional LangGraph BaseStore over the agent server's authenticated store.

Install omega-client[langgraph], then use OmegaStore(omega_client.connect(...)).
Neither importing omega_client nor importing this module loads LangGraph until
OmegaStore is requested. Namespaces are absolute tuples, not authorization grants.
Server policy, ranking, filters, and pagination remain server-owned and unchanged.

Batches execute sequentially, in input order, without transactions or retries.
Earlier writes remain committed if a later operation fails. Async methods use a
worker thread; cancelling an await does not cancel an in-flight HTTP batch.
The server caps pages at 100, namespaces at 8 segments, and index paths at literal
top-level fields (or "$"), not arbitrary LangGraph JSON paths. Unsupported server
options propagate RemoteAgentError. TTL minutes must map to whole seconds within
one year. Legacy null timestamps stay unknown rather than being synthesized.
"""
import asyncio
from datetime import datetime

from . import Client, RemoteAgentError, _query

__all__ = ["OmegaStore"]
_ITEMS = "/studio/v1/store/items"
_NAMESPACES = "/studio/v1/store/namespaces"


def _missing(error):
    # Route absence and authorization refusals also use 404/not_found. Only this
    # item-specific response (including policy-hidden items) denotes no live key.
    return (error.status == 404 and error.code == "not_found"
            and str(error) == "No live item has this namespace and key.")


def _stamp(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")) if value is not None else None


def _namespace_body(op):
    body = {"limit": op.limit, "offset": op.offset}
    if op.max_depth is not None:
        body["max_depth"] = op.max_depth
    # ListNamespacesOp permits several ANDed conditions of either kind. Merge
    # overlapping wildcard paths instead of silently discarding a condition.
    for condition in op.match_conditions or ():
        kind = condition.match_type
        if kind not in ("prefix", "suffix"):
            raise ValueError("Namespace match type must be prefix or suffix.")
        previous = body.get(kind, [])
        parts = list(condition.path)
        if kind == "suffix":
            previous, parts = previous[::-1], parts[::-1]
        else:
            previous = previous[:]
        for index, part in enumerate(parts):
            if index == len(previous):
                previous.append(part)
            elif previous[index] == "*":
                previous[index] = part
            elif part != "*" and previous[index] != part:
                return None
        body[kind] = previous[::-1] if kind == "suffix" else previous
    return body


def __getattr__(name):
    if name != "OmegaStore":
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    try:
        from langgraph.store.base import (BaseStore, GetOp, Item, ListNamespacesOp,
                                         PutOp, SearchItem, SearchOp)
    except ImportError as error:
        raise ImportError("OmegaStore requires the optional LangGraph dependency; "
                          "install it with pip install 'omega-client[langgraph]'.") from error

    class OmegaStore(BaseStore):
        """BaseStore backed by a connected Client; no network during construction."""
        supports_ttl = True

        def __init__(self, client):
            if not isinstance(client, Client):
                raise TypeError("OmegaStore requires an omega_client.Client.")
            self._client = client

        def batch(self, ops):
            """Execute once per operation, preserving iterable and result order."""
            return [self._dispatch(op) for op in ops]

        async def abatch(self, ops):
            """Run the synchronous transport off the event-loop thread."""
            return await asyncio.to_thread(self.batch, ops)

        def _item(self, row, *, search=False):
            fields = {"namespace": tuple(row["namespace"]), "key": row["key"],
                      "value": row["value"], "created_at": _stamp(row["created_at"]),
                      "updated_at": _stamp(row["updated_at"])}
            return SearchItem(**fields, score=row.get("score")) if search else Item(**fields)

        def _dispatch(self, op):
            request = self._client.request
            if isinstance(op, GetOp):
                path = _ITEMS + _query({"namespace": list(op.namespace), "key": op.key,
                                        "refresh_ttl": op.refresh_ttl})
                try:
                    row = request("GET", path)
                except RemoteAgentError as error:
                    if _missing(error):
                        return None
                    raise
                return self._item(row)
            if isinstance(op, PutOp):
                identity = {"namespace": list(op.namespace), "key": op.key}
                if op.value is None:
                    try:
                        request("DELETE", _ITEMS + _query(identity))
                    except RemoteAgentError as error:
                        if not _missing(error):
                            raise
                    return None
                body = {**identity, "value": op.value}
                if op.index is not None:
                    body["index"] = op.index
                if op.ttl is not None:
                    ttl = op.ttl
                    if isinstance(ttl, bool) or not isinstance(ttl, (int, float)) or not 0 < ttl <= 525600:
                        raise ValueError("TTL must be positive minutes, at most one year.")
                    seconds = ttl * 60
                    if seconds != int(seconds) or seconds < 1:
                        raise ValueError("TTL minutes must convert to whole seconds.")
                    body["ttlSeconds"] = int(seconds)
                request("PUT", _ITEMS, body)
                return None
            if isinstance(op, SearchOp):
                body = {"namespace_prefix": list(op.namespace_prefix), "limit": op.limit,
                        "offset": op.offset, "refresh_ttl": op.refresh_ttl}
                if op.query is not None:
                    body["query"] = op.query
                if op.filter is not None:
                    body["filter"] = op.filter
                answer = request("POST", _ITEMS + "/search", body)
                return [self._item(row, search=True) for row in answer["items"]]
            if isinstance(op, ListNamespacesOp):
                body = _namespace_body(op)
                if body is None:
                    return []
                return [tuple(namespace) for namespace in request("POST", _NAMESPACES, body)]
            raise TypeError("Expected a LangGraph GetOp, PutOp, SearchOp or ListNamespacesOp.")

    OmegaStore.__qualname__ = "OmegaStore"
    globals()[name] = OmegaStore
    return OmegaStore
