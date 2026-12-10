"""A thin graph facade over the deployment client, without a framework dependency."""
import asyncio
import collections.abc
import inspect
from collections.abc import Mapping
import sys
import threading
from copy import copy, deepcopy
from . import Client, RemoteAgentError, get_sync_client, _interrupt_item, _recursion_limit, _recursion_message

_END = object()
_COMMAND_FIELDS = ("resume", "update", "goto", "graph")


def _langgraph_command(value):
    """Whether value is langgraph.types.Command. langgraph is not imported: a Command exists only once it is loaded."""
    command_type = getattr(sys.modules.get("langgraph.types"), "Command", None)
    return isinstance(command_type, type) and isinstance(value, command_type)


def _is_command(value):
    """Whether an input is a Command: langgraph's Command, or a mapping with a resume key. Reads no item."""
    return _langgraph_command(value) or (isinstance(value, Mapping) and "resume" in list(value))


def _command_fields(value):
    """A Command input's fields, each read once, and the mapping's other keys.

    langgraph's Command gives resume, update, goto and graph, None or an empty goto counting as absent, so
    Command(resume=None) carries no answer: {"resume": None} answers with None. A mapping gives every key: resume,
    update, goto and graph are the Command's, and the rest are other input.
    """
    if _langgraph_command(value):
        fields = {}
        for name in _COMMAND_FIELDS:
            item = getattr(value, name, None)
            if item is not None and not (name == "goto" and isinstance(item, (list, tuple)) and not item):
                fields[name] = item
        return fields, []
    keys = list(value)
    fields = {key: value[key] for key in keys if key in _COMMAND_FIELDS}
    return fields, [str(key) for key in keys if key not in _COMMAND_FIELDS]


def _refuse_batch_commands(inputs):
    """Batch inputs are new runs; a Command among them is refused before any request."""
    for index, value in enumerate(inputs):
        if _is_command(value):
            raise RemoteAgentError(None, "invalid_request",
                                   f"batch input {index} is a Command: batch starts a new run for each input, and a Command "
                                   "answers one thread's waiting interrupt and is not deduplicated across retries. "
                                   "Resume the thread with invoke or stream.")


class _Attrs(dict):
    """A dict whose keys also read as attributes: an interrupt is item["key"] and item.value, as langgraph's Interrupt."""
    def __getattr__(self, name):
        try: return self[name]
        except KeyError: raise AttributeError(name) from None


def _item(record):
    """One pending interrupt as LangGraph shapes it: {"id", "value"}. value is the interrupt's own payload (the interrupts
    record's input) and id the record's /studio/v1/interrupts id; the Omega record's other fields (runId, threadId,
    checkpointId, timestamps) are not part of the item."""
    return _Attrs(_interrupt_item(record))


def _own_item(own):
    """A run's own approval or pause object as {"id", "value"}, for a server whose interrupts list has no row for it."""
    ident = next((own[key] for key in ("id", "approvalId", "key") if isinstance(own.get(key), str)), None)
    return _Attrs({"id": ident, "value": own.get("input")})


def _pending_records(client, run_id, headers=None):
    """The run's pending interrupt records, from GET /studio/v1/interrupts. A wait step's interrupt is there, not on the run record."""
    listing = client.interrupts.list(status="pending", run_id=run_id)
    records = listing.get("interrupts") if isinstance(listing, dict) else None
    return [record for record in records or [] if isinstance(record, dict)]


def _interrupt_of(run, client=None):
    """A waiting run's interrupt: the run's pending interrupts from the interrupts list, each {"id", "value"} as LangGraph's
    Interrupt (the interrupt's payload and its list id). When the list has none (or cannot be read): the run's approvals, else
    [its pause], in the same shape, else []."""
    if client is not None and run.get("id"):
        try:
            listed = _pending_records(client, run.get("id"))
        except RemoteAgentError:
            listed = []
        if listed: return [_item(record) for record in listed]
    approvals, pause = run.get("approvals"), run.get("pause")
    if isinstance(approvals, list) and approvals: return [_own_item(item) for item in approvals if isinstance(item, dict)]
    if isinstance(pause, dict): return [_own_item(pause)]
    return []


class StateSnapshot:
    """A thread's state as langgraph's StateSnapshot: values, next (a tuple), config, metadata, created_at, parent_config,
    tasks and interrupts as attributes. It also reads as the dict it was before ({"values": ..., "next": [...], ...}):
    item access, get, keys, items and equality with a dict work (use .values for the state: values() is not offered)."""
    _FIELDS = ("values", "next", "config", "metadata", "tasks")

    def __init__(self, values, next, config, metadata, tasks=(), created_at=None, parent_config=None):
        self.values, self.next, self.config, self.metadata = values, tuple(next), config, metadata
        self.tasks, self.created_at, self.parent_config = tuple(tasks), created_at, parent_config

    @property
    def interrupts(self):
        return tuple(item for task in self.tasks for item in task.get("interrupts", ()))

    def to_dict(self):
        return {"values": self.values, "next": list(self.next), "config": self.config, "metadata": self.metadata, "tasks": list(self.tasks)}

    def __getitem__(self, key):
        if key == "next": return list(self.next)
        if key == "tasks": return list(self.tasks)
        if key in ("created_at", "parent_config", "interrupts"): return getattr(self, key)
        if key in self._FIELDS: return getattr(self, key)
        raise KeyError(key)

    def get(self, key, default=None):
        try: return self[key]
        except KeyError: return default

    def keys(self): return self._FIELDS
    def items(self): return [(key, self[key]) for key in self._FIELDS]
    def __iter__(self): return iter(self._FIELDS)
    def __len__(self): return len(self._FIELDS)
    def __contains__(self, key): return key in self._FIELDS
    def __eq__(self, other):
        return self.to_dict() == (other.to_dict() if isinstance(other, StateSnapshot) else dict(other) if isinstance(other, Mapping) else other)
    __hash__ = None
    def __repr__(self): return f"StateSnapshot({self.to_dict()!r})"


def _checkpoint_config(checkpoint):
    """A configurable from a langgraph checkpoint reference: thread_id, checkpoint_ns, checkpoint_id and, when set, checkpoint_map."""
    return {key: checkpoint[key] for key in ("thread_id", "checkpoint_ns", "checkpoint_id", "checkpoint_map")
            if key in checkpoint and (key != "checkpoint_map" or checkpoint[key] is not None)}


def _tasks_of(records):
    """One task per node that waits, holding that node's interrupts as {"id", "value"} (LangGraph's PregelTask shape)."""
    by_node = {}
    for record in records:
        by_node.setdefault(record.get("nodeId"), []).append(_item(record))
    return [_Attrs({"id": nodes[0]["id"], "name": node, "path": [], "error": None, "interrupts": nodes, "state": None})
            for node, nodes in by_node.items()]


class _HistoryPage(dict):
    """The history page as the server sent it (it is that dict), which iterates as langgraph's get_state_history does: one
    StateSnapshot per checkpoint, newest first. Use ["items"] for the raw checkpoints."""
    def __init__(self, page, thread):
        super().__init__(page)
        self._thread = thread

    def __iter__(self):
        for item in self.get("items") or []:
            checkpoint = item.get("checkpoint") or {}
            yield StateSnapshot(checkpoint.get("state"), checkpoint.get("nextNodeIds") or [],
                                {"configurable": {"thread_id": self._thread, "checkpoint_id": checkpoint.get("id")}},
                                item.get("metadata") or {}, created_at=checkpoint.get("createdAt"))


class _AwaitableHistory(collections.abc.Coroutine):
    """What aget_state_history returns: an async iterator of snapshots (async for), and still a coroutine for the page
    (await it, or hand it to asyncio.run). The request is made once, however it is used."""
    def __init__(self, load):
        self._load, self._page, self._driven = load, None, None

    async def _get(self):
        if self._page is None:
            self._page = await self._load()
        return self._page

    def _coroutine(self):
        if self._driven is None:
            self._driven = self._get()
        return self._driven

    def __await__(self): return self._get().__await__()
    def send(self, value): return self._coroutine().send(value)
    def throw(self, *args): return self._coroutine().throw(*args)
    def close(self):
        if self._driven is not None: self._driven.close()

    async def __aiter__(self):
        for snapshot in iter(await self._get()):
            yield snapshot


def _merge(base, config):
    config = {} if config is None else config
    if not isinstance(config, dict) or any(key in config and not isinstance(config[key], dict)
                                         for key in ("configurable", "metadata")):
        raise RemoteAgentError(None, "invalid_request", "Use a config object with configurable/metadata objects.")
    merged = {**base, **config}
    for key in ("configurable", "metadata"):
        if key in merged: merged[key] = {**base.get(key, {}), **config.get(key, {})}
    return deepcopy(merged)


def _thread(config, required=False):
    value = config.get("configurable", {}).get("thread_id")
    if (required and value is None) or (value is not None and (not isinstance(value, str) or not value)):
        raise RemoteAgentError(None, "invalid_request", "Supply a nonempty configurable.thread_id.")
    return value


_RUN_KEYWORDS = ("context", "version", "interrupt_before", "interrupt_after", "headers", "params")


def _refuse_keywords(context=None, version=None, extra=None):
    """LangGraph keywords with no counterpart here are refused by name, not dropped."""
    if extra:
        raise TypeError(f"got an unexpected keyword argument {sorted(extra)[0]!r}")
    for name, value, why in (("context", context, "the server takes no run context: use config metadata or the input"),
                             ("version", version, "the server has one stream and result format")):
        if value is not None:
            raise RemoteAgentError(None, "invalid_request", f"{name} is not supported: {why}.")


class _Shaper:
    """Turns the server's langgraph-framed parts into what langgraph's RemoteGraph.stream yields (see RemoteGraph.stream)."""
    def __init__(self, stream_mode, subgraphs):
        self._multi, self._subgraphs = not isinstance(stream_mode, str), bool(subgraphs)

    def __call__(self, part):
        event, data = part.event, part.data
        if event in ("metadata", "end"):
            return ()
        if event == "error":
            message = data.get("message") if isinstance(data, dict) else None
            raise RemoteAgentError(None, "run_failed", message if isinstance(message, str) else "The run failed.", data)
        mode, _, namespace = event.partition("|")
        if self._subgraphs:
            ns = tuple(namespace.split("|")) if namespace else ()
            return ((ns, mode, data),) if self._multi else ((ns, data),)
        return (((mode, data),) if self._multi else (data,))


class GraphNode:
    """A node of a DrawableGraph: id, name (the node's label, else its id) and data (the document's node record)."""
    def __init__(self, record):
        self.id = record.get("id")
        label = record.get("label")
        self.name = label if isinstance(label, str) and label else str(self.id)
        self.data = record

    def __repr__(self): return f"GraphNode(id={self.id!r}, name={self.name!r})"


class GraphEdge:
    """An edge of a DrawableGraph: source, target, conditional (the edge's kind is "conditional") and data (its label)."""
    def __init__(self, record):
        self.source, self.target = record.get("source"), record.get("target")
        self.conditional = record.get("kind") == "conditional"
        self.data = record.get("label")

    def __repr__(self): return f"GraphEdge({self.source!r} -> {self.target!r}, conditional={self.conditional})"


def _mermaid_id(value):
    return "".join(char if char.isalnum() or char == "_" else "_" for char in str(value))


class DrawableGraph(dict):
    """The deployed entry's graph, as langgraph's get_graph gives a drawable graph, built from the studio-graph/1 document.

    nodes is a dict of id to GraphNode (id, name, data) and edges a list of GraphEdge (source, target, conditional, data).
    draw_mermaid() gives mermaid text ("graph TD;", a node line for each node, an edge line for each edge: "a --> b;", or
    "a -.-> b;" when conditional) and to_json() a JSON-able dict of nodes and edges. No new dependency is used.

    It is also the document itself, a dict: graph["nodes"] is the document's list of node records, and graph.document is a
    plain dict copy of the whole document, kept as the server sent it.
    """
    def __init__(self, document):
        super().__init__(document)
        records = lambda key: [record for record in document.get(key) or [] if isinstance(record, dict)]
        nodes = [GraphNode(record) for record in records("nodes")]
        self.nodes = {node.id: node for node in nodes}
        self.edges = [GraphEdge(record) for record in records("edges")]

    @property
    def document(self):
        return dict(self)

    def draw_mermaid(self):
        lines = ["graph TD;"]
        for node in self.nodes.values():
            lines.append(f'\t{_mermaid_id(node.id)}["{node.name.replace(chr(34), "#quot;")}"];')
        for edge in self.edges:
            lines.append(f"\t{_mermaid_id(edge.source)} {'-.->' if edge.conditional else '-->'} {_mermaid_id(edge.target)};")
        return "\n".join(lines) + "\n"

    def to_json(self):
        return {"nodes": [{"id": node.id, "name": node.name, "data": node.data} for node in self.nodes.values()],
                "edges": [{"source": edge.source, "target": edge.target, "data": edge.data, "conditional": edge.conditional}
                          for edge in self.edges]}


class RemoteGraph:
    """A graph facade over a deployment, built as langgraph's RemoteGraph is or the Omega way.

    RemoteGraph("wait-answer", url=..., api_key=..., headers=..., client=..., sync_client=..., config=..., name=...) takes an
    assistant_id first: an assistant of that id when the server has one, else the entry (graph) of that name, looked up once
    on the first call. RemoteGraph(client, entry=..., assistant=..., config=...) is the Omega form. url defaults to
    OMEGA_URL, and api_key to OMEGA_API_KEY, as get_sync_client does. distributed_tracing is refused: the server sends no
    LangSmith traces. It is not a langgraph Runnable: it cannot be added as a node of a StateGraph (use client.runs.* or invoke).
    """
    def __init__(self, assistant_id=None, /, *, client=None, sync_client=None, url=None, api_key=None, headers=None, config=None,
                 name=None, distributed_tracing=False, entry=None, assistant=None):
        if assistant_id is not None and not isinstance(assistant_id, str):
            if client is not None:
                raise RemoteAgentError(None, "invalid_request", "Pass the client once: positionally or as client.")
            client, assistant_id = assistant_id, None
        if distributed_tracing:
            raise RemoteAgentError(None, "invalid_request", "distributed_tracing is not supported: the server sends no LangSmith traces.")
        if assistant_id == "" or (assistant_id is not None and (entry is not None or assistant is not None)):
            raise RemoteAgentError(None, "invalid_request", "Name the graph once: a nonempty assistant_id, or entry/assistant.")
        client = client if client is not None else sync_client
        if client is None:
            client = get_sync_client(url=url, api_key=api_key, headers=headers)
        elif url is not None or api_key is not None or headers is not None:
            raise RemoteAgentError(None, "invalid_request", "url, api_key and headers build a client: pass them or a client, not both.")
        self._client, self._entry, self._graph_entry = client, entry, entry
        self._assistant_id, self._lookup = assistant_id, None
        self._preset = {"id": assistant} if isinstance(assistant, str) else deepcopy(assistant)
        self._defaults = _merge({}, config)
        self.name = name if name is not None else (assistant_id or "RemoteGraph")

    def with_config(self, config=None, **kwargs):
        """A copy with config merged over this one's, as langgraph's with_config: keyword arguments are config keys."""
        extra = _merge({}, config)
        merged = _merge(self._defaults, _merge(extra, kwargs) if kwargs else extra)
        copied = copy(self)
        copied._defaults = merged
        return copied

    def _resolve(self, headers=None):
        """An assistant_id names an assistant or an entry: ask the server once, as runs.create does."""
        if self._assistant_id is None:
            return
        if self._lookup is None:
            attached = self._client.runs._attach({}, self._assistant_id, headers)
            self._lookup = attached
            self._entry = self._graph_entry = attached.get("entry")
            self._preset = attached.get("preset")

    def _request(self, input, config, headers=None):
        config = _merge(self._defaults, config)
        self._resolve(headers)
        body = {"input": input}
        if self._entry is not None: body["entry"] = self._entry
        if self._preset is not None: body["preset"] = deepcopy(self._preset)
        if "metadata" in config: body["metadata"] = config["metadata"]
        return body, _thread(config)

    def _resume(self, input, config):
        """A Command's fields and the config's thread; the client refuses graph (Command.PARENT) before any request."""
        fields, others = _command_fields(input)
        if others:
            raise RemoteAgentError(None, "invalid_request",
                                   "Send input or a Command, not both: an input with resume is read as a Command, and this one "
                                   f"also has {', '.join(others)}. To start a run with this input, call client.runs.wait or "
                                   "client.runs.stream.")
        thread = _thread(_merge(self._defaults, config))
        if thread is None and fields and "graph" not in fields:
            raise RemoteAgentError(None, "invalid_request", "A Command resumes the thread named by configurable.thread_id: supply one.")
        return fields, thread

    @staticmethod
    def _extras(interrupt_before, interrupt_after, headers, params):
        return {name: value for name, value in (("interrupt_before", interrupt_before), ("interrupt_after", interrupt_after),
                                                ("headers", headers), ("params", params)) if value is not None}

    def invoke(self, input, config=None, *, context=None, interrupt_before=None, interrupt_after=None, headers=None, params=None,
               version=None, **kwargs):
        """Run input and return the run's output, or its interrupt when it waits.

        A waiting run returns {"__interrupt__": [...], "run_id": ...}. The list is the run's pending interrupts, each an item
        {"id", "value"} as langgraph's Interrupt: value is the interrupt's payload (its record's input) and id its
        /studio/v1/interrupts id, with none of the Omega record's other fields. A run whose interrupts list has no row gives its
        approvals, else its pause as a one-item list, in the same shape, else []. The key is run_id (the JavaScript client
        names it runId).

        interrupt_before, interrupt_after, headers and params are sent as client.runs.wait sends them. context and version are
        refused by name, and so is any other keyword; nothing is dropped.

        A Command (a mapping with a resume key, or langgraph's Command when langgraph is loaded) resumes the thread
        named by configurable.thread_id instead: its resume, update and goto (a node, a Send, or a list of them) resume
        that thread's waiting run through runs.wait, and the run that carries on is waited for. A mapping with a resume
        key is read as a Command. Refused before any request: no thread id, graph (with the client's message), and a
        Command beside other input keys.
        The waiting run keeps its own entry, assistant and metadata.
        """
        _refuse_keywords(context, version, kwargs)
        extras = self._extras(interrupt_before, interrupt_after, headers, params)
        if _is_command(input):
            fields, thread = self._resume(input, config)
            run = self._client.runs.wait(None, thread_id=thread, command=fields, **extras)
        else:
            body, thread = self._request(input, config, headers)
            run = self._client.runs.wait(body, thread_id=thread, **extras)
        if run.get("status") == "succeeded": return run["output"]
        if run.get("status") == "waiting":
            return {"__interrupt__": _interrupt_of(run, self._client), "run_id": run["id"]}
        limit = _recursion_limit(run) if run.get("status") == "failed" else None
        if limit is not None:
            raise self._client._error(None, "recursion_limit", _recursion_message(limit),
                                      {"runId": run.get("id"), "status": run.get("status")})
        raise self._client._error(None, "run_not_succeeded", "The deployed run did not succeed.",
                                  {"runId": run.get("id"), "status": run.get("status")})

    def batch(self, inputs, config=None, *, return_exceptions=False):
        """Invoke inputs sequentially, broadcasting config or pairing an equal-length config list.

        A refusal stops the batch unless return_exceptions is true, in which case the
        RemoteAgentError occupies that input's slot. Nothing is retried. A Command input is refused
        before any request: it answers one thread's waiting interrupt and is not deduplicated across
        retries, so it is sent with invoke or stream.
        """
        if isinstance(config, list) and len(config) != len(inputs):
            raise RemoteAgentError(None, "invalid_request",
                                   "Supply one config per input or a single config for the whole batch.")
        # Read once: the Command check and the runs walk the same items, so a generator of inputs is not used up.
        inputs = list(inputs)
        _refuse_batch_commands(inputs)
        results = []
        for index, input in enumerate(inputs):
            try:
                results.append(self.invoke(input, config[index] if isinstance(config, list) else config))
            except RemoteAgentError as error:
                if not return_exceptions:
                    raise
                results.append(error)
        return results

    def _stream(self, input, config, stream_mode, subgraphs=None, extras=None, frame_view=None):
        extras = dict(extras or {})
        if subgraphs is not None:
            extras["stream_subgraphs"] = subgraphs
        if frame_view is not None:
            extras["frame_view"] = frame_view
        if _is_command(input):
            fields, thread = self._resume(input, config)
            return self._client.runs.stream(None, thread_id=thread, stream_mode=stream_mode, command=fields, **extras)
        body, thread = self._request(input, config, extras.get("headers"))
        return self._client.runs.stream(body, thread_id=thread, stream_mode=stream_mode, **extras)

    def _stream_plan(self, input, config, stream_mode, context, version, interrupt_before, interrupt_after, subgraphs, headers,
                     params, frame_view, kwargs):
        """(stream, shaper) for stream and astream: the keywords are checked before any request."""
        _refuse_keywords(context, version, kwargs)
        if frame_view not in (None, "langgraph"):
            raise RemoteAgentError(None, "invalid_request", "frame_view is langgraph, or None for the server's own frames.")
        if subgraphs is not None and not isinstance(subgraphs, bool):
            raise RemoteAgentError(None, "invalid_request", "subgraphs is True or False.")
        if frame_view == "langgraph":
            stream_mode = "updates" if stream_mode is None else stream_mode
            subgraphs = bool(subgraphs)
        extras = self._extras(interrupt_before, interrupt_after, headers, params)
        shaper = _Shaper(stream_mode, subgraphs) if frame_view == "langgraph" else None
        return (lambda: self._stream(input, config, stream_mode, subgraphs, extras, frame_view)), shaper

    def stream(self, input, config=None, *, stream_mode="values", context=None, interrupt_before=None, interrupt_after=None,
               subgraphs=None, headers=None, params=None, version=None, frame_view=None, **kwargs):
        """Stream the run's events; a Command input resumes the thread as invoke does, and the resumed run is streamed.

        By default each part is the server's own frame (a StreamPart: event, data, id), with stream_mode "values" as before.
        frame_view="langgraph" gives what langgraph's RemoteGraph.stream yields: with one stream_mode the part's data alone,
        with several (mode, data) pairs, and with subgraphs=True the namespace tuple first; its stream_mode default is
        "updates". A failed run raises RemoteAgentError there. subgraphs=True or False sets nested graph events (default: the
        server's, which includes them; langgraph's is False). interrupt_before, interrupt_after, headers and params are
        sent as client.runs.stream sends them. context and version are refused by name, and so is any other keyword.
        """
        opened, shaper = self._stream_plan(input, config, stream_mode, context, version, interrupt_before, interrupt_after,
                                           subgraphs, headers, params, frame_view, kwargs)
        stream = opened()
        try:
            for part in stream:
                if shaper is None:
                    yield part
                else:
                    yield from shaper(part)
        finally:
            stream.close()

    def get_state(self, config, *, subgraphs=False):
        """The thread's state as langgraph's StateSnapshot (see StateSnapshot). configurable.checkpoint_id selects a checkpoint
        of the thread. A thread that waits at a wait step has its pending interrupts in tasks and interrupts. subgraphs is
        refused when true: read client.threads.state(thread, subgraphs=True) for the child states.

        created_at, parent_config and metadata come from the state answer's "langgraph" view when the server sends it: the view's
        created_at, its parent_checkpoint as a config (None for a first checkpoint), and its metadata (source, step, run_id,
        parents) over run_id and status; config is then its checkpoint. A server answer without the view carries none of
        these, so created_at and parent_config are None and metadata holds run_id and status."""
        if subgraphs:
            raise RemoteAgentError(None, "invalid_request", "subgraphs is not supported by get_state: use client.threads.state(thread_id, subgraphs=True).")
        merged = _merge(self._defaults, config)
        thread = _thread(merged, required=True)
        checkpoint = merged.get("configurable", {}).get("checkpoint_id")
        envelope = self._client.threads.state(thread, **({} if checkpoint is None else {"checkpoint_id": checkpoint}))
        state = envelope.get("state") or {}
        tasks = []
        if state.get("status") == "waiting" and envelope.get("runId"):
            tasks = _tasks_of(_pending_records(self._client, envelope.get("runId")))
        config = {"configurable": {"thread_id": thread, "checkpoint_id": state.get("checkpointId")}}
        metadata = {"run_id": envelope.get("runId"), "status": state.get("status")}
        created_at, parent_config = None, None
        view = envelope.get("langgraph")
        if isinstance(view, Mapping):
            # The server's langgraph view of the state is preferred where it has the field.
            if isinstance(view.get("checkpoint"), Mapping):
                config = {"configurable": _checkpoint_config(view["checkpoint"])}
            if isinstance(view.get("parent_checkpoint"), Mapping):
                parent_config = {"configurable": _checkpoint_config(view["parent_checkpoint"])}
            if isinstance(view.get("metadata"), Mapping):
                metadata = {**metadata, **view["metadata"]}
            if isinstance(view.get("created_at"), str):
                created_at = view["created_at"]
        return StateSnapshot(state.get("values"), state.get("next") or [], config, metadata, tasks, created_at, parent_config)

    def get_state_history(self, config, *, filter=None, before=None, limit=None):
        """The thread's checkpoints, newest first: the server's history page (a dict with items and before), which iterates
        as langgraph's get_state_history does, one StateSnapshot per checkpoint. before is a checkpoint id or a config with
        configurable.checkpoint_id. filter is refused when set: the history route filters on nothing but the page."""
        if filter is not None:
            raise RemoteAgentError(None, "invalid_request", "filter is not supported by get_state_history: it has no metadata filter here.")
        if isinstance(before, Mapping):
            before = before.get("configurable", {}).get("checkpoint_id") if isinstance(before.get("configurable"), Mapping) else None
        thread = _thread(_merge(self._defaults, config), required=True)
        return _HistoryPage(self._client.threads.history(thread, limit=limit, before=before), thread)

    def update_state(self, config, values, as_node=None):
        """Write values into the thread's state, as LangGraph's update_state does.

        One request: the server writes each key of values into a node's output at the config's
        configurable.checkpoint_id, which must be a checkpoint of the thread's newest run; without one, at that
        run's newest checkpoint after a step with a next step. The write is a new paused run on the thread that
        executes nothing; continuing that run carries on from the written state. as_node names the node the
        values are written as; without it the server uses the one node that finished at that checkpoint and
        refuses with as_node_required when several did. Returns the new run's config. Server refusals
        (thread_has_no_state, thread_busy, checkpoint_not_found, ...) raise RemoteAgentError; nothing is retried.
        values must be a nonempty dict: langgraph's values=None (a write that only names as_node) has no counterpart, and is refused.
        """
        config = _merge(self._defaults, config)
        thread, checkpoint = _thread(config, required=True), config.get("configurable", {}).get("checkpoint_id")
        if not isinstance(values, dict) or not values:
            raise RemoteAgentError(None, "invalid_request", "Supply values as a nonempty object: update_state with values=None or a non-dict is not supported.")
        for name, value in (("as_node", as_node), ("configurable.checkpoint_id", checkpoint)):
            if value is not None and (not isinstance(value, str) or not value):
                raise RemoteAgentError(None, "invalid_request", f"Supply {name} as a nonempty string.")
        result = self._client.threads.update_state(thread, values, as_node=as_node, checkpoint_id=checkpoint)
        state = result.get("state") or {}
        return {"configurable": {"thread_id": thread, "checkpoint_id": state.get("checkpointId"),
                                 "run_id": result["run"]["id"]}}

    def get_graph(self, config=None, *, xray=False):
        """The deployed entry's graph (studio-graph/1) as a DrawableGraph.

        It has langgraph's drawable shape (nodes, edges, draw_mermaid(), to_json()), built without langchain_core, and it is
        the server's document as well: a dict equal to it, with graph.document as a plain copy. xray opens nested graphs that
        many levels deep; True is 1. The entry is the graph's own, else its assistant's, looked up once. Refusals raise
        RemoteAgentError; nothing is retried.
        """
        _merge(self._defaults, config)
        level = int(xray) if isinstance(xray, bool) else xray
        if type(level) is not int or level < 0:
            raise RemoteAgentError(None, "invalid_request", "Supply xray as a bool or an integer of 0 or more.")
        self._resolve()
        if self._graph_entry is None:
            if self._preset is None:
                raise RemoteAgentError(None, "invalid_request", "Name an entry or an assistant to read its graph.")
            self._graph_entry = self._client.assistants.get(self._preset["id"])["entryId"]
        return DrawableGraph(self._client.graph(self._graph_entry, xray=level))

    async def aget_graph(self, config=None, *, xray=False):
        return await asyncio.to_thread(self.get_graph, config, xray=xray)

    async def ainvoke(self, input, config=None, **kwargs):
        return await asyncio.to_thread(lambda: self.invoke(input, config, **kwargs))

    async def abatch(self, inputs, config=None, *, return_exceptions=False):
        return await asyncio.to_thread(self.batch, inputs, config, return_exceptions=return_exceptions)

    async def aget_state(self, config, **kwargs):
        return await asyncio.to_thread(lambda: self.get_state(config, **kwargs))

    def aget_state_history(self, config, *, filter=None, before=None, limit=None):
        """An async iterator of snapshots (async for s in rg.aget_state_history(cfg)); awaiting it gives the page, as before."""
        given = {name: value for name, value in (("filter", filter), ("before", before), ("limit", limit)) if value is not None}
        return _AwaitableHistory(lambda: asyncio.to_thread(lambda: self.get_state_history(config, **given)))

    async def aupdate_state(self, config, values, as_node=None):
        return await asyncio.to_thread(self.update_state, config, values, as_node)

    async def astream(self, input, config=None, *, stream_mode="values", context=None, interrupt_before=None, interrupt_after=None,
                      subgraphs=None, headers=None, params=None, version=None, frame_view=None, **kwargs):
        opened, shaper = self._stream_plan(input, config, stream_mode, context, version, interrupt_before, interrupt_after,
                                           subgraphs, headers, params, frame_view, kwargs)
        opening = asyncio.create_task(asyncio.to_thread(opened))
        stream = None
        try:
            # Shield creation so cancellation cannot orphan a late HTTP stream.
            stream = await asyncio.shield(opening)
            iterator = iter(stream)
            while True:
                part = await asyncio.to_thread(next, iterator, _END)
                if part is _END: break  # StopIteration must not escape a worker Future.
                if shaper is None:
                    yield part
                else:
                    for shaped in shaper(part):
                        yield shaped
        finally:
            if stream is None:
                try: stream = await asyncio.shield(opening)
                except Exception: pass  # Preserve the original creation error/cancellation.
            if stream is not None:
                # Close on its own thread: a blocked read may hold every executor worker.
                loop = asyncio.get_running_loop()
                closed = loop.create_future()
                def settle(error):
                    if not closed.done():
                        closed.set_result(None) if error is None else closed.set_exception(error)
                def close():
                    try: stream.close()
                    except BaseException as error: loop.call_soon_threadsafe(settle, error)
                    else: loop.call_soon_threadsafe(settle, None)
                threading.Thread(target=close, daemon=True).start()
                await closed  # Close failures reach the caller, as before.


# aget_state_history is declared a coroutine function, as it was: it returns an awaitable that is also an async iterator.
if hasattr(inspect, "markcoroutinefunction"):
    inspect.markcoroutinefunction(RemoteGraph.aget_state_history)
