"""Reading one trace as a tree of runs: ``client.traces.get(trace_id)``.

It lists the runs that carry the trace id (every page of ``runs.list(trace_id=...)``), reads each run, and links a run to
the run it was forked, replayed or copied from. The shape follows LangSmith's ``read_run(..., load_child_runs=True)`` (a run
holding its child runs); the lookup key is a trace id, as in Langfuse's ``fetch_trace(trace_id)``.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from typing import Iterator, List, Optional

_PAGE, _PARALLEL, _MAX_RUNS = 100, 8, 10000


class TraceNode:
    """One run of a trace: ``run`` is the run as ``runs.get`` answers it (status, startedAt, endedAt, output, steps,
    lineage); ``parent_id`` is the id of the run it came from, None for the first run (it can name a run that is not in the
    trace); ``children`` are the runs that came from it, in the order they started."""
    __slots__ = ("run", "parent_id", "children")

    def __init__(self, run, parent_id):
        self.run, self.parent_id, self.children = run, parent_id, []

    def __repr__(self):
        return f"TraceNode(id={self.run.get('id')!r}, status={self.run.get('status')!r}, children={len(self.children)})"


class Trace:
    """Every run of one trace. ``roots`` are the runs that did not come from another run of the trace, in start order
    (one, for a trace that was run once); ``nodes`` lists every run flat in start order; ``walk()`` yields every run, each
    before the runs that came from it, siblings in start order."""
    __slots__ = ("trace_id", "roots", "nodes")

    def __init__(self, trace_id, roots, nodes):
        self.trace_id, self.roots, self.nodes = trace_id, roots, nodes

    def walk(self) -> Iterator[TraceNode]:
        stack = list(reversed(self.roots))
        while stack:
            node = stack.pop()
            yield node
            stack.extend(reversed(node.children))

    def __repr__(self):
        return f"Trace(trace_id={self.trace_id!r}, runs={len(self.nodes)}, roots={len(self.roots)})"


def _start_key(node):
    run = node.run
    started = run.get("startedAt") if isinstance(run.get("startedAt"), str) else run.get("createdAt")
    return (started if isinstance(started, str) else "", str(run.get("id")))


def _parent_of(run):
    lineage = run.get("lineage")
    parent = lineage.get("parentRunId") if isinstance(lineage, dict) else None
    return parent if isinstance(parent, str) and parent else None


def _build(trace_id, runs) -> Trace:
    nodes = sorted((TraceNode(run, _parent_of(run)) for run in runs), key=_start_key)
    by_id = {node.run["id"]: node for node in nodes}

    def loops(node):
        # A parent chain that comes back to the run itself is cut there, so every run is reachable from a root.
        seen, at = {node.run["id"]}, by_id.get(node.parent_id)
        while at is not None:
            if at.run["id"] in seen:
                return at is node
            seen.add(at.run["id"])
            at = by_id.get(at.parent_id)
        return False

    roots: List[TraceNode] = []
    for node in nodes:
        parent = by_id.get(node.parent_id)
        if parent is None or parent is node or loops(node):
            roots.append(node)
        else:
            parent.children.append(node)
    return Trace(trace_id, sorted(roots, key=_start_key), nodes)


class _Traces:
    def __init__(self, client):
        self._c = client

    def get(self, trace_id: str) -> Trace:
        """Read every run that carries ``trace_id`` and answer them as a Trace (a tree). A trace id that no run carries
        raises RemoteAgentError (NotFoundError, status 404, code ``trace_not_found``); a refused read raises the client's
        usual typed error. An invalid trace id raises RemoteAgentError (``invalid_request``) before any request."""
        c = self._c
        if not isinstance(trace_id, str) or not 1 <= len(trace_id.encode("utf-16-le", "surrogatepass")) // 2 <= 256:
            raise c._error(None, "invalid_request", "trace_id is one non-empty trace id of at most 256 characters.")
        ids: List[str] = []
        offset: Optional[int] = 0
        while offset is not None:
            page = c.runs.list(trace_id=trace_id, limit=_PAGE, offset=offset)
            items = page.get("runs") if isinstance(page, dict) else None
            if not isinstance(items, list):
                raise c._error(None, "invalid_response", f"The run list for trace {trace_id} answered without a list of runs. Check that the URL is an Omega agent server.")
            ids.extend(item["id"] for item in items if isinstance(item, dict) and isinstance(item.get("id"), str))
            following = page.get("nextOffset")
            if following is not None and (not isinstance(following, int) or isinstance(following, bool) or following <= offset or len(ids) >= _MAX_RUNS):
                raise c._error(None, "invalid_response", f"The run list for trace {trace_id} did not end. Check that the URL is an Omega agent server.")
            offset = following
        if not ids:
            raise c._error(404, "trace_not_found", f"No run carries trace id {trace_id} on this server. Check the id (a run's traceId field, or runs.list()), "
                                                   "and that the token can read the project the run was recorded into.")
        with ThreadPoolExecutor(max_workers=min(_PARALLEL, len(ids))) as pool:
            runs = list(pool.map(c.runs.get, ids))
        return _build(trace_id, runs)
