"""The stream part: LangGraph's ``StreamPart(event, data, id)`` that also reads as the ``{event, id, data}`` dict."""
from collections.abc import Mapping
from typing import Any, NamedTuple, Optional


class StreamPart(NamedTuple):
    """One server-sent frame, as langgraph_sdk yields it: ``event``, parsed ``data`` and ``id`` (None when it has none).

    It unpacks as ``event, data, id = part``. For code written against the earlier plain dict it also reads by name
    (``part["event"]``, ``part.get("id")``, ``dict(part)``) and equals a dict with the same three fields.
    """
    event: str
    data: Any
    id: Optional[str] = None

    def __getitem__(self, key):
        if isinstance(key, str):
            if key in self._fields:
                return tuple.__getitem__(self, self._fields.index(key))
            raise KeyError(key)
        return tuple.__getitem__(self, key)

    def __contains__(self, key):
        return key in self._fields if isinstance(key, str) else tuple.__contains__(self, key)

    def keys(self):
        return list(self._fields)

    def get(self, key, default=None):
        return self[key] if isinstance(key, str) and key in self._fields else default

    def __eq__(self, other):
        if isinstance(other, Mapping):
            return dict(zip(self._fields, self)) == dict(other)
        return tuple.__eq__(self, other)

    def __ne__(self, other):
        return not self == other

    __hash__ = tuple.__hash__
