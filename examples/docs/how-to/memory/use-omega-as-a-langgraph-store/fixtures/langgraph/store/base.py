"""Only the seven names OmegaStore imports, not a LangGraph compatibility test.

Defaults and operation shapes follow the real-extra SDK test_langgraph_store.py.
Only the four convenience methods used by this page are implemented.
"""
from dataclasses import dataclass as _dataclass


@_dataclass
class GetOp:
    namespace: tuple
    key: str
    refresh_ttl: bool = True


@_dataclass
class PutOp:
    namespace: tuple
    key: str
    value: dict | None
    index: object = None
    ttl: float | None = None


@_dataclass
class SearchOp:
    namespace_prefix: tuple
    filter: dict | None = None
    limit: int = 10
    offset: int = 0
    query: str | None = None
    refresh_ttl: bool = True


@_dataclass
class ListNamespacesOp:
    match_conditions: tuple | None = None
    max_depth: int | None = None
    limit: int = 100
    offset: int = 0


@_dataclass
class Item:
    namespace: tuple
    key: str
    value: dict
    created_at: object
    updated_at: object


@_dataclass
class SearchItem(Item):
    score: float | None = None


class BaseStore:
    def put(self, namespace, key, value, *, index=None, ttl=None):
        return self.batch([PutOp(namespace, key, value, index=index, ttl=ttl)])[0]

    def get(self, namespace, key, *, refresh_ttl=True):
        return self.batch([GetOp(namespace, key, refresh_ttl=refresh_ttl)])[0]

    def search(self, namespace_prefix, *, query=None, filter=None, limit=10, offset=0,
               refresh_ttl=True):
        return self.batch([SearchOp(namespace_prefix, query=query, filter=filter,
                                    limit=limit, offset=offset, refresh_ttl=refresh_ttl)])[0]

    def delete(self, namespace, key):
        return self.batch([PutOp(namespace, key, None)])[0]
