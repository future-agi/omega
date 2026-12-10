"""Feedback on a stored run, over the server's studio-run-feedback/1 routes: create, list and delete.

The checks run before anything is sent and follow the server's own rules, so a bad field is named on the caller's side.
"""
from __future__ import annotations

import json
import math
import re
from typing import Any, Optional
from urllib.parse import quote, urlencode

from .types import RunFeedback, RunFeedbackDeleted, RunFeedbackList

_KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\Z")
_MAX_TEXT, _MAX_CORRECTION_BYTES, _MAX_LIMIT = 10_000, 64 * 1024, 200


def _finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


class _RunFeedback:
    """``client.runs.feedback``: judgements on a run, as ``omega runs feedback`` writes them. Nothing is retried."""

    def __init__(self, client):
        self._c = client

    def _bad(self, message):
        return self._c._error(None, "invalid_request", message)

    def _segment(self, value, name):
        if not isinstance(value, str) or not value:
            raise self._bad(f"{name} is a non-empty string.")
        if value in (".", ".."):
            raise self._bad(f"{name} cannot be a dot segment.")
        return quote(value, safe="")

    def _path(self, run_id):
        return f"/studio/v1/runs/{self._segment(run_id, 'run_id')}/feedback"

    def _key(self, value):
        if not isinstance(value, str) or _KEY.match(value) is None:
            raise self._bad("key must be 1 to 128 letters, digits or . _ : -, starting with a letter or digit.")
        return value

    def _call(self, method, path, body=None, headers=None):
        """One request. A refused token says the next step, as the TypeScript client does; the server's own text is kept in ``response``."""
        try:
            if body is None:
                return self._c.request(method, path, headers=headers) if headers else self._c.request(method, path)
            return self._c.request(method, path, body, headers)
        except Exception as error:
            if getattr(error, "status", None) != 401:
                raise
            refused = self._c._error(401, getattr(error, "code", "unauthorized"),
                                     f"The agent server refused the token for {method} {path} (401 {getattr(error, 'code', 'unauthorized')}). "
                                     "Pass the bearer token this server was started with: connect(url, token=...).")
            refused.response = getattr(error, "response", None)
            raise refused from None

    def _headers(self, idempotency_key):
        if idempotency_key is None:
            return {}
        if not isinstance(idempotency_key, str) or not idempotency_key.strip():
            raise self._bad("idempotency_key must be a nonblank string.")
        return {"idempotency-key": idempotency_key}

    def create(self, run_id: str, *, key: Optional[str] = None, score: Optional[Any] = None, value: Optional[Any] = None, comment: Optional[str] = None,
               correction: Optional[Any] = None, idempotency_key: Optional[str] = None) -> RunFeedback:
        """Store one item and return it. Give ``key`` and at least one of ``score`` (a finite number or a bool), ``value``
        (text, a number or a bool), ``comment`` (1 to 10,000 characters) or ``correction`` (JSON of at most 64 KiB).
        Reusing an ``idempotency_key`` replays the first answer."""
        path, body = self._path(run_id), {"key": self._key(key)}
        if score is not None:
            if not isinstance(score, bool) and not _finite(score):
                raise self._bad("score must be a finite number or a bool.")
            body["score"] = score
        if value is not None:
            if not (isinstance(value, bool) or _finite(value) or (isinstance(value, str) and len(value) <= _MAX_TEXT)):
                raise self._bad(f"value must be text of at most {_MAX_TEXT} characters, a finite number or a bool.")
            body["value"] = value
        if comment is not None:
            if not isinstance(comment, str) or not 1 <= len(comment) <= _MAX_TEXT:
                raise self._bad(f"comment must be 1 to {_MAX_TEXT} characters.")
            body["comment"] = comment
        if correction is not None:
            try:
                size = len(json.dumps(correction, allow_nan=False).encode("utf-8"))
            except (TypeError, ValueError):
                size = _MAX_CORRECTION_BYTES + 1
            if size > _MAX_CORRECTION_BYTES:
                raise self._bad("correction must be JSON that serialises to at most 64 KiB.")
            body["correction"] = correction
        if len(body) == 1:
            raise self._bad("A feedback item needs at least one of score, value, comment or correction.")
        headers = self._headers(idempotency_key)
        return self._call("POST", path, body, headers)["feedback"]

    def list(self, run_id: str, *, key: Optional[str] = None, limit: Optional[int] = None, cursor: Optional[str] = None) -> RunFeedbackList:
        """Read one page, newest first. Pass the page's ``nextCursor`` back as ``cursor`` for the next one."""
        path, query = self._path(run_id), {}
        if key is not None:
            query["key"] = self._key(key)
        if limit is not None:
            if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= _MAX_LIMIT:
                raise self._bad(f"limit must be a whole number from 1 to {_MAX_LIMIT}.")
            query["limit"] = limit
        if cursor is not None:
            if not isinstance(cursor, str) or not cursor:
                raise self._bad("cursor is the nextCursor string of the previous page.")
            query["cursor"] = cursor
        return self._call("GET", path + ("?" + urlencode(query) if query else ""))

    def delete(self, run_id: str, feedback_id: str, *, idempotency_key: Optional[str] = None) -> RunFeedbackDeleted:
        """Delete one item the caller wrote."""
        path = f"{self._path(run_id)}/{self._segment(feedback_id, 'feedback_id')}"
        return self._call("DELETE", path, headers=self._headers(idempotency_key))
