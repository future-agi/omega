"""Typed run-list filters: what runs.list sends to the run list endpoint, and what runs.iterate applies to each page.

The endpoint (GET /studio/v1/runs) filters by status, traceId, project, feedbackKey and feedbackValue. entry_id (a glob
over the run's entry id), since (created at or after) and before (created before) are applied by runs.iterate to every
page on the client; they mean what the entry: and since: terms and the end bound mean in ``omega runs search``.
"""
from __future__ import annotations

import datetime
import re

CLIENT_SIDE = ("entry_id", "since", "before")
NOT_CARRIED = ("tags", "metadata")
_ISO = re.compile(r"^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$")


def _join(names):
    return ", ".join(names)


def refuse_unknown(error, names, allow_client_side):
    """Raise invalid_request naming every filter the run list cannot take; None when there are none."""
    given = list(names)
    if not given:
        return
    carried = [name for name in given if name in NOT_CARRIED]
    if carried:
        raise error(None, "invalid_request", f"{_join(carried)} {'is' if len(carried) == 1 else 'are'} not a run list filter: run list items "
                    "carry no tags or metadata. Filter on status, trace_id, project, feedback or error_only (runs.list), entry_id, since or "
                    "before (runs.iterate), or use `omega runs search`.")
    side = [name for name in given if name in CLIENT_SIDE]
    if side and not allow_client_side:
        raise error(None, "invalid_request", f"{_join(side)} {'is' if len(side) == 1 else 'are'} not filtered by the run list endpoint. Use "
                    "runs.iterate, which applies entry_id, since and before to every page on the client, or `omega runs search`.")
    other = [name for name in given if name not in CLIENT_SIDE]
    if other:
        raise error(None, "invalid_request", f"{_join(other)} {'is' if len(other) == 1 else 'are'} not a run list option. The filters are status, "
                    "trace_id, project, feedback, error_only and thread_id (runs.list), and entry_id, since and before (runs.iterate).")


def server_query(error, *, project, feedback, error_only, status, thread_id):
    """The endpoint's names for the typed filters: project, feedbackKey, feedbackValue, and status for error_only."""
    out = {}
    if project is not None:
        if not isinstance(project, str) or not project or len(project) > 128:
            raise error(None, "invalid_request", "project is one tracing project id of 1 to 128 characters.")
        out["project"] = project
    if feedback is not None:
        if not isinstance(feedback, dict):
            raise error(None, "invalid_request", "feedback is a dict: {'key': ..., 'value': ...} with value optional.")
        key, value = feedback.get("key"), feedback.get("value")
        if not isinstance(key, str) or not key:
            raise error(None, "invalid_request", "feedback['key'] is a non-empty feedback key.")
        if value is not None and not isinstance(value, str):
            raise error(None, "invalid_request", "feedback['value'] is a string: the feedback's text value.")
        out["feedbackKey"] = key
        if value is not None:
            out["feedbackValue"] = value
    if out and thread_id is not None:
        raise error(None, "invalid_request", "project and feedback filter the run list across threads; a thread_id's run list takes status, "
                    "limit and offset only.")
    if error_only is not None:
        if not isinstance(error_only, bool):
            raise error(None, "invalid_request", "error_only is a bool.")
        if error_only and status is not None:
            raise error(None, "invalid_request", "error_only is the same as status 'failed'; give one of them.")
        if error_only:
            out["status"] = "failed"
    return out


def _time(error, value, name):
    if isinstance(value, datetime.datetime):
        if value.tzinfo is None:
            raise error(None, "invalid_request", f"{name} is a timezone-aware datetime, epoch milliseconds or an ISO 8601 date-time such as 2026-01-31T12:00:00Z.")
        return value.timestamp() * 1000
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    if isinstance(value, str) and _ISO.match(value):
        try:
            parsed = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            parsed = None
        if parsed is not None:
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=datetime.timezone.utc)
            return parsed.timestamp() * 1000
    raise error(None, "invalid_request", f"{name} is a timezone-aware datetime, epoch milliseconds or an ISO 8601 date-time such as 2026-01-31T12:00:00Z.")


def entry_glob(pattern, text):
    """``*`` matches any run of characters and ``?`` one character: the rule of ``omega runs search``'s entry: term."""
    p = t = 0
    star, mark = -1, 0
    while t < len(text):
        ch = pattern[p] if p < len(pattern) else None
        if ch == "*":
            star, p, mark = p, p + 1, t
        elif ch is not None and (ch == "?" or ch == text[t]):
            p, t = p + 1, t + 1
        elif star >= 0:
            p, mark = star + 1, mark + 1
            t = mark
        else:
            return False
    while p < len(pattern) and pattern[p] == "*":
        p += 1
    return p == len(pattern)


def client_filter(error, *, entry_id=None, since=None, before=None):
    """A predicate over run list items for entry_id, since and before; None when none is given."""
    if entry_id is not None and (not isinstance(entry_id, str) or not entry_id):
        raise error(None, "invalid_request", "entry_id is a non-empty entry id or glob.")
    start = None if since is None else _time(error, since, "since")
    end = None if before is None else _time(error, before, "before")
    if entry_id is None and start is None and end is None:
        return None

    def keep(run):
        entry = run.get("entryId")
        if entry_id is not None and (not isinstance(entry, str) or not entry_glob(entry_id, entry)):
            return False
        if start is not None or end is not None:
            try:
                created = _time(error, run.get("createdAt"), "createdAt")
            except Exception:
                return False
            if start is not None and not created >= start:
                return False
            if end is not None and not created < end:
                return False
        return True
    return keep
