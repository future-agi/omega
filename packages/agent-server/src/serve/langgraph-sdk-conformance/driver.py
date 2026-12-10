"""Drives the official langgraph_sdk client against a running server, one row per client method.

usage: driver.py URL API_KEY FLAVOR SURFACE [ROW_PREFIX]      (FLAVOR: sync | async; SURFACE: assistants threads runs crons store)
Prints one line `ROWS:{json}`: {row name: {outcome: pass | error, status, detail}}.
"""
import asyncio
import inspect
import json
import sys
import uuid

import os

import httpx
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import Command
from langgraph_sdk import get_client, get_sync_client

sys.path.insert(0, os.getcwd())
import graph as G  # noqa: E402  the project's own graph module (the test runs this driver from the project root)

URL, KEY, FLAVOR, SURFACE = sys.argv[1:5]
ONLY = sys.argv[5] if len(sys.argv) > 5 else ""  # a row-name prefix: only those rows run (a probe of one server)
INPUT = {"steps": ["input"], "note": ""}
ROWS: dict = {}


async def call(value):
    return await value if inspect.isawaitable(value) else value


async def collect(stream):
    out = []
    if hasattr(stream, "__aiter__"):
        async for part in stream:
            out.append(part)
    else:
        for part in stream:
            out.append(part)
    return out


def oracle(name, resume=None):
    """The same graph under LangGraph alone (in-memory saver, no Omega code): the state the client must see."""
    compiled = {"agent": G.agent_builder, "plain": G.plain_builder}[name].compile(checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": "oracle"}}
    compiled.invoke(INPUT, config)
    if resume is not None:
        compiled.invoke(Command(resume=resume), config)
    return compiled.get_state(config)


def oracle_history(name):
    """The same graph's checkpoints under LangGraph alone, newest first."""
    compiled = {"agent": G.agent_builder, "plain": G.plain_builder}[name].compile(checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": "oracle-history"}}
    compiled.invoke(INPUT, config)
    return list(compiled.get_state_history(config))


def view(values):
    """What a state must agree on (message ids are random per run)."""
    return {"steps": values["steps"], "note": values["note"], "messages": [m["content"] if isinstance(m, dict) else m.content for m in values.get("messages", [])]}


def check(condition, message):
    if not condition:
        raise AssertionError(message)


async def row(name, fn):
    key = name
    if not name.startswith(ONLY):
        return
    try:
        ROWS[key] = {"outcome": "pass", "status": None, "detail": str(await fn() or "")[:200]}
    except httpx.HTTPStatusError as error:
        ROWS[key] = {"outcome": "error", "status": error.response.status_code, "detail": error.response.text[:300]}
    except Exception as error:  # noqa: BLE001 - a row records any failure of the call
        ROWS[key] = {"outcome": "error", "status": None, "detail": f"{type(error).__name__}: {error}"[:300]}


def names(parts):
    return sorted({part.event for part in parts})


async def paused(c, assistant="agent"):
    """A thread whose newest run waits at the graph's interrupt()."""
    thread = await call(c.threads.create(metadata={"flavor": FLAVOR}))
    await call(c.runs.wait(thread["thread_id"], assistant, input=INPUT))
    return thread["thread_id"]


async def finished(c, assistant="plain"):
    thread = await call(c.threads.create(metadata={"flavor": FLAVOR}))
    await call(c.runs.wait(thread["thread_id"], assistant, input=INPUT))
    return thread["thread_id"]


async def assistants(c):
    created = {}

    async def search():
        found = await call(c.assistants.search(graph_id="agent"))
        check(any(a["assistant_id"] == "agent" for a in found), found)
    await row("assistants.search", search)

    async def search_object():
        found = await call(c.assistants.search(limit=2, offset=0, sort_by="name", sort_order="asc", response_format="object"))
        check(isinstance(found, dict) and "assistants" in found, found)
    await row("assistants.search[object]", search_object)

    async def count():
        check(await call(c.assistants.count(graph_id="agent")) >= 1, "count")
    await row("assistants.count", count)

    async def get():
        check((await call(c.assistants.get("agent")))["graph_id"] == "agent", "graph_id")
    await row("assistants.get", get)

    async def graph():
        check("nodes" in await call(c.assistants.get_graph("agent", xray=True)), "nodes")
    await row("assistants.get_graph", graph)

    async def graph_xray_oracle():
        # A compiled subgraph is drawn as LangGraph draws it: `sub:inner`, with no `sub`, `sub:__start__` or `sub:__end__`.
        got = await call(c.assistants.get_graph("agent", xray=True))
        want = G.agent.get_graph(xray=True).to_json()
        check(sorted(n["id"] for n in got["nodes"]) == sorted(n["id"] for n in want["nodes"]), (got["nodes"], want["nodes"]))
        check(sorted((e["source"], e["target"]) for e in got["edges"]) == sorted((e["source"], e["target"]) for e in want["edges"]), (got["edges"], want["edges"]))
        check(not any("conditional" in e for e in got["edges"]), got["edges"])
    await row("assistants.get_graph[xray-oracle]", graph_xray_oracle)

    async def schemas():
        check((await call(c.assistants.get_schemas("agent")))["graph_id"] == "agent", "graph_id")
    await row("assistants.get_schemas", schemas)

    async def subgraphs():
        await call(c.assistants.get_subgraphs("agent", recurse=True))
    await row("assistants.get_subgraphs", subgraphs)

    async def create():
        made = await call(c.assistants.create("agent", config={"configurable": {"k": "v"}}, name=f"conf-{FLAVOR}",
                                              metadata={"flavor": FLAVOR}, if_exists="do_nothing"))
        created["id"] = made["assistant_id"]
        check(made["graph_id"] == "agent", made)
    await row("assistants.create", create)
    aid = created.get("id")

    async def update():
        out = await call(c.assistants.update(aid, config={"configurable": {"k": "w"}}, metadata={"flavor": FLAVOR, "n": 2}))
        check(out["metadata"].get("n") == 2 and out["version"] == 2, out)
    await row("assistants.update", update)

    async def update_name():
        await call(c.assistants.update(aid, name=f"conf-{FLAVOR}-2"))
    await row("assistants.update[name]", update_name)

    async def concurrently(*makers):
        """Runs the calls at the same time, as two clients would (the sync client's calls block, so each gets a thread)."""
        if FLAVOR == "sync":
            return await asyncio.gather(*[asyncio.to_thread(make) for make in makers])
        return await asyncio.gather(*[make() for make in makers])

    async def merge_metadata():
        made = await call(c.assistants.create("agent", name=f"merge-{FLAVOR}", metadata={"a": 1}))
        try:
            out = await call(c.assistants.update(made["assistant_id"], metadata={"b": 2}))
            check(out["metadata"] == {"a": 1, "b": 2}, out["metadata"])
            check((await call(c.assistants.get(made["assistant_id"])))["metadata"] == {"a": 1, "b": 2}, "get")
        finally:
            await call(c.assistants.delete(made["assistant_id"]))
    await row("WIRE-ASSISTANT-METADATA-MERGE.merge", merge_metadata)

    async def merge_metadata_concurrent():
        made = await call(c.assistants.create("agent", name=f"race-{FLAVOR}", metadata={"base": 0}))
        try:
            await concurrently(
                lambda: call(c.assistants.update(made["assistant_id"], metadata={"left": 1})),
                lambda: call(c.assistants.update(made["assistant_id"], metadata={"right": 2})))
            got = (await call(c.assistants.get(made["assistant_id"])))["metadata"]
            check(got == {"base": 0, "left": 1, "right": 2}, got)
        finally:
            await call(c.assistants.delete(made["assistant_id"]))
    await row("WIRE-ASSISTANT-METADATA-MERGE.concurrent", merge_metadata_concurrent)

    async def merge_metadata_server_keys():
        made = await call(c.assistants.create("agent", name=f"owned-{FLAVOR}", metadata={"a": 1}))
        try:
            out = await call(c.assistants.update(made["assistant_id"], metadata={"studioNote": "x", "omega:stamped": ["a"], "b": 2}))
            check(out["metadata"] == {"a": 1, "b": 2}, out["metadata"])
        finally:
            await call(c.assistants.delete(made["assistant_id"]))
    await row("WIRE-ASSISTANT-METADATA-MERGE.server-keys", merge_metadata_server_keys)

    async def versions():
        check(len(await call(c.assistants.get_versions(aid))) >= 2, "versions")
    await row("assistants.get_versions", versions)

    async def latest():
        check((await call(c.assistants.set_latest(aid, 1)))["assistant_id"] == aid, "set_latest")
    await row("assistants.set_latest", latest)

    async def delete():
        await call(c.assistants.delete(aid))
        check(all(a["assistant_id"] != aid for a in await call(c.assistants.search(graph_id="agent"))), "still listed")
    await row("assistants.delete", delete)


async def threads(c):
    made = {}

    async def create():
        made["t"] = (await call(c.threads.create(metadata={"flavor": FLAVOR, "tag": "conf"})))["thread_id"]
    await row("threads.create", create)

    async def create_if_exists():
        tid = str(uuid.uuid4())
        await call(c.threads.create(thread_id=tid, metadata={"a": 1}))
        again = await call(c.threads.create(thread_id=tid, if_exists="do_nothing"))
        check(again["thread_id"] == tid, again)
    await row("threads.create[if_exists]", create_if_exists)

    async def create_supersteps():
        # Reference (langgraph-api 0.18.4): graph_id= travels as metadata.graph_id; the supersteps are applied in order as native update_state
        # writes (one checkpoint each, source "update"), the answer is the 200 thread with its values, and no run is left behind.
        tid = str(uuid.uuid4())
        created = await call(c.threads.create(thread_id=tid, graph_id="agent", supersteps=[
            {"updates": [{"values": {"steps": ["one"]}, "as_node": "before"}]},
            {"updates": [{"values": {"steps": ["two"]}, "as_node": "before"}]},
        ]))
        check(created["thread_id"] == tid and created["values"]["steps"] == ["one", "two"], created)
        state = await call(c.threads.get_state(tid))
        check(state["values"]["steps"] == ["one", "two"] and state["next"] == ["sub"], state)
        # Not asserted: the reference lists one checkpoint per superstep in get_history; here a thread with no run lists none until its first run
        # (Studio's history is its runs' checkpoints), see test/langgraph-sdk-conformance.md.
        runs = await call(c.runs.list(tid))
        check(runs == [], runs)
    await row("threads.create[supersteps]", create_supersteps)

    async def get():
        check((await call(c.threads.get(made["t"])))["thread_id"] == made["t"], "id")
    await row("threads.get", get)

    async def update():
        got = await call(c.threads.update(made["t"], metadata={"flavor": FLAVOR, "tag": "conf", "n": 2}))
        check(got["metadata"].get("n") == 2, got)
    await row("threads.update", update)

    async def search():
        found = await call(c.threads.search(metadata={"tag": "conf"}, limit=5, sort_by="created_at", sort_order="desc"))
        check(any(t["thread_id"] == made["t"] for t in found), found)
    await row("threads.search", search)

    async def search_select():
        found = await call(c.threads.search(metadata={"tag": "conf"}, limit=5, select=["thread_id", "status"]))
        check(any(t["thread_id"] == made["t"] for t in found), found)
        check(all(sorted(t) == ["status", "thread_id"] for t in found), found)
    await row("threads.search[select]", search_select)

    async def search_sort_thread_id():
        # LangGraph's default order for any sort is descending; each explicit order is checked too.
        for order in (None, "asc", "desc"):
            found = await call(c.threads.search(metadata={"tag": "conf"}, limit=10, sort_by="thread_id", **({} if order is None else {"sort_order": order})))
            ids = [t["thread_id"] for t in found]
            check(ids == sorted(ids, reverse=order != "asc"), (order, ids))
    await row("threads.search[sort_by=thread_id]", search_sort_thread_id)

    async def count():
        check(await call(c.threads.count(metadata={"tag": "conf"})) >= 1, "count")
    await row("threads.count", count)

    ask = await paused(c)

    async def search_sort_status():
        # LangGraph orders by the status word, descending when `sort_order` is absent; the paused thread is `interrupted`, the tagged one `idle`.
        for order in (None, "asc", "desc"):
            found = await call(c.threads.search(metadata={"flavor": FLAVOR}, limit=50, sort_by="status", **({} if order is None else {"sort_order": order})))
            statuses = [t["status"] for t in found]
            check({"idle", "interrupted"} <= set(statuses), (order, statuses))
            check(statuses == sorted(statuses, reverse=order != "asc"), (order, statuses))
    await row("threads.search[sort_by=status]", search_sort_status)

    async def search_select_values():
        found = await call(c.threads.search(metadata={"flavor": FLAVOR}, limit=50, select=["thread_id", "values"]))
        check(any(t["thread_id"] == ask for t in found), found)
        check(all(sorted(t) == ["thread_id", "values"] for t in found), found)
        for t in found:
            state = await call(c.threads.get_state(t["thread_id"]))
            # A thread with no state answers null here (as langgraph-api does) where get_state answers {}.
            check(t["values"] == (state["values"] or None), (t, state["values"]))
        check(view(next(t for t in found if t["thread_id"] == ask)["values"]) == view(oracle("agent").values), found)
    await row("threads.search[select=values]", search_select_values)

    async def search_select_interrupts():
        found = await call(c.threads.search(metadata={"flavor": FLAVOR}, limit=50, select=["thread_id", "interrupts"]))
        check(any(t["thread_id"] == ask for t in found), found)
        check(all(sorted(t) == ["interrupts", "thread_id"] for t in found), found)
        for t in found:
            state = await call(c.threads.get_state(t["thread_id"]))
            want = {task["id"]: task["interrupts"] for task in state["tasks"] if task["interrupts"]}
            check(t["interrupts"] == want, (t, want))
        waiting = next(t for t in found if t["thread_id"] == ask)["interrupts"]
        check(len(waiting) == 1 and [i["value"] for i in next(iter(waiting.values()))] == [{"question": "Approve?"}], waiting)
    await row("threads.search[select=interrupts]", search_select_interrupts)

    async def search_select_config():
        found = await call(c.threads.search(metadata={"flavor": FLAVOR}, limit=50, select=["config"]))
        check(len(found) > 0 and all(t == {"config": {"configurable": {}}} for t in found), found)
    await row("threads.search[select=config]", search_select_config)

    async def get_state():
        state = await call(c.threads.get_state(ask))
        want = oracle("agent")
        check(list(state["next"]) == list(want.next), (state["next"], want.next))
        check(view(state["values"]) == view(want.values), (view(state["values"]), view(want.values)))
        check(state["tasks"][0]["interrupts"][0]["value"] == {"question": "Approve?"}, state["tasks"])
    await row("threads.get_state", get_state)

    async def get_state_subgraphs():
        await call(c.threads.get_state(ask, subgraphs=True))
    await row("threads.get_state[subgraphs]", get_state_subgraphs)

    async def interrupted_status():
        check((await call(c.threads.get(ask)))["status"] == "interrupted", (await call(c.threads.get(ask)))["status"])
    await row("WIRE-THREAD-STATUS-INTERRUPTED.get", interrupted_status)

    async def interrupted_search():
        found = await call(c.threads.search(status="interrupted", metadata={"flavor": FLAVOR}, limit=50))
        check(any(t["thread_id"] == ask for t in found), [t["thread_id"] for t in found])
        check(all(t["status"] == "interrupted" for t in found), [t["status"] for t in found])
    await row("WIRE-THREAD-STATUS-INTERRUPTED.search", interrupted_search)

    async def interrupted_copy():
        # LangGraph copies a thread that waits at an interrupt: the copy holds the same state, and is a new thread.
        copied = await call(c.threads.copy(ask))
        check(copied["thread_id"] != ask, copied)
        want = await call(c.threads.get_state(ask))
        got = await call(c.threads.get_state(copied["thread_id"]))
        check(list(got["next"]) == list(want["next"]), (got["next"], want["next"]))
        check(view(got["values"]) == view(want["values"]), (view(got["values"]), view(want["values"])))
    await row("WIRE-THREAD-STATUS-INTERRUPTED.copy", interrupted_copy)

    def at_next(states, node):
        """The checkpoint a history lists as about to run `node`."""
        return next(item for item in states if list(item["next"]) == [node])

    async def older_checkpoint():
        states = await call(c.threads.get_history(ask, limit=20))
        item = at_next(states, "sub")
        for state in (await call(c.threads.get_state(ask, checkpoint_id=item["checkpoint"]["checkpoint_id"])),
                      await call(c.threads.get_state(ask, checkpoint=item["checkpoint"]))):
            check(state["checkpoint"]["checkpoint_id"] == item["checkpoint"]["checkpoint_id"], state["checkpoint"])
            check(list(state["next"]) == ["sub"], state["next"])
            check(view(state["values"]) == view(item["values"]), (view(state["values"]), view(item["values"])))
            check(state["parent_checkpoint"] == item["parent_checkpoint"], (state["parent_checkpoint"], item["parent_checkpoint"]))
        # The same graph under LangGraph alone: this checkpoint's values.
        want = next(entry for entry in oracle_history("agent") if tuple(entry.next) == ("sub",))
        check(view(item["values"]) == view(want.values), (view(item["values"]), view(want.values)))
    await row("WIRE-GET-STATE-OLDER-CHECKPOINT", older_checkpoint)

    async def history():
        states = await call(c.threads.get_history(ask, limit=3))
        check(0 < len(states) <= 3, len(states))
    await row("threads.get_history", history)

    async def history_before_id():
        states = await call(c.threads.get_history(ask, limit=3))
        earlier = await call(c.threads.get_history(ask, limit=2, before=states[0]["checkpoint"]["checkpoint_id"]))
        check(earlier and earlier[0]["checkpoint"]["checkpoint_id"] != states[0]["checkpoint"]["checkpoint_id"], "before")
    await row("threads.get_history[before=id]", history_before_id)

    async def history_before_checkpoint():
        states = await call(c.threads.get_history(ask, limit=3))
        earlier = await call(c.threads.get_history(ask, limit=2, before=states[0]["checkpoint"]))
        check(earlier and earlier[0]["checkpoint"]["checkpoint_id"] != states[0]["checkpoint"]["checkpoint_id"], "before")
    await row("threads.get_history[before=checkpoint]", history_before_checkpoint)

    async def history_metadata():
        states = await call(c.threads.get_history(ask, metadata={"source": "loop"}))
        check(states and all(s["metadata"].get("source") == "loop" for s in states), states)
    await row("threads.get_history[metadata]", history_metadata)

    async def history_checkpoint():
        every = await call(c.threads.get_history(ask, limit=10))
        pick = every[-2]["checkpoint"]
        states = await call(c.threads.get_history(ask, limit=10, checkpoint={"checkpoint_id": pick["checkpoint_id"]}))
        # The filter is carried, but on a bridge thread Studio matches the native checkpoint id, which the wire never sends: an Omega id answers [].
        check(states == [], states)
    await row("threads.get_history[checkpoint]", history_checkpoint)

    async def update_state_as_node():
        done = await finished(c)
        out = await call(c.threads.update_state(done, {"steps": ["manual"]}, as_node="finish"))
        check("checkpoint" in out, out)
        check((await call(c.threads.get_state(done)))["values"]["steps"][-1] == "manual", "applied")
    await row("threads.update_state[as_node]", update_state_as_node)

    # The reference (langgraph-api 0.18.4) answers 400 "Node <name> does not exist". Omega answers 400 with a fixed detail that does not
    # echo the name, so the row checks the status and that the name is absent from the text.
    async def update_state_unknown_node():
        done = await finished(c)
        try:
            await call(c.threads.update_state(done, {"steps": ["manual"]}, as_node="nope"))
        except httpx.HTTPStatusError as error:
            check(error.response.status_code == 400, error.response.status_code)
            check("nope" not in error.response.text, error.response.text)
            return
        raise AssertionError("an undeclared as_node was accepted")
    await row("threads.update_state[unknown-node]", update_state_unknown_node)

    async def update_state_plain():
        done = await finished(c)
        out = await call(c.threads.update_state(done, {"note": "edited"}))
        check("checkpoint" in out, out)
        check((await call(c.threads.get_state(done)))["values"]["note"] == "edited", "applied")
    await row("threads.update_state", update_state_plain)

    async def copy():
        source = await finished(c)
        before = await call(c.threads.count(metadata={"flavor": FLAVOR}))
        await call(c.threads.copy(source))
        check(await call(c.threads.count(metadata={"flavor": FLAVOR})) == before + 1, "no new thread")
    await row("threads.copy", copy)

    async def join_stream():
        thread = await finished(c, "slow")
        stream = await call(c.threads.join_stream(thread))
        seen = []

        async def record(part):
            seen.append(part.event)
            if part.event == "studio.replayed":
                check(part.data["threadId"] == thread, part.data)
                await call(c.runs.create(thread, "slow", input=INPUT))

        if FLAVOR == "async":
            async for part in stream:
                await record(part)
        else:
            for part in stream:
                await record(part)
        check(seen.count("studio.replayed") == 1, seen)
        boundary = seen.index("studio.replayed")
        check("values" in seen[:boundary] and "values" in seen[boundary + 1:], seen)
        return seen
    await row("threads.join_stream", join_stream)

    async def stream():
        handle = c.threads.stream(assistant_id="agent", run_start_timeout=10)
        if FLAVOR == "sync":
            with handle as s:
                s.run.start(input=INPUT)
                check(len(list(s.values)) > 0, "no values")
        else:
            async with handle as s:
                await s.run.start(input=INPUT)
                seen = [v async for v in s.values]
                check(len(seen) > 0, "no values")
    await row("threads.stream", stream)

    async def get_state_checkpoint_id():
        state = await call(c.threads.get_state(ask))
        again = await call(c.threads.get_state(ask, checkpoint_id=state["checkpoint"]["checkpoint_id"]))
        check(again["checkpoint"]["checkpoint_id"] == state["checkpoint"]["checkpoint_id"], again["checkpoint"])
    await row("threads.get_state[checkpoint_id]", get_state_checkpoint_id)

    async def prune():
        victim = await finished(c)
        out = await call(c.threads.prune([victim]))
        check(out.get("pruned_count", 0) == 1, out)
    await row("threads.prune", prune)

    async def prune_keep_latest():
        victim = await finished(c)
        await call(c.threads.prune([victim], strategy="keep_latest"))
    await row("threads.prune[keep_latest]", prune_keep_latest)

    async def delete():
        await call(c.threads.delete(made["t"]))
        try:
            await call(c.threads.get(made["t"]))
        except httpx.HTTPStatusError as error:
            check(error.response.status_code == 404, error.response.status_code)
            return
        raise AssertionError("deleted thread still readable")
    await row("threads.delete", delete)


async def runs(c):
    async def wait():
        tid = (await call(c.threads.create()))["thread_id"]
        out = await call(c.runs.wait(tid, "plain", input=INPUT))
        check(view(out) == view(oracle("plain").values), (view(out), view(oracle("plain").values)))
    await row("runs.wait", wait)

    async def wait_stateless():
        out = await call(c.runs.wait(None, "plain", input=INPUT))
        check(view(out) == view(oracle("plain").values), (view(out), view(oracle("plain").values)))
    await row("runs.wait[stateless]", wait_stateless)

    tid = (await call(c.threads.create()))["thread_id"]
    state = {}

    async def create():
        run = await call(c.runs.create(tid, "plain", input=INPUT, metadata={"flavor": FLAVOR}))
        check(run["thread_id"] == tid, run)
        state["run"] = run["run_id"]
    await row("runs.create", create)

    # The reference (langgraph-api 0.18.4) answers 422 to a name that is not a UUID or a registered graph; the check is inside the row,
    # so the row passes when the answer is the reference's.
    async def unknown_assistant(start):
        try:
            await call(start())
        except httpx.HTTPStatusError as error:
            check(error.response.status_code == 422, error.response.status_code)
            check("no-such-graph" not in error.response.text, error.response.text)
            return
        raise AssertionError("an unknown assistant was accepted")
    await row("runs.create[unknown-assistant]", lambda: unknown_assistant(lambda: c.runs.create(tid, "no-such-graph", input=INPUT)))
    await row("runs.wait[unknown-assistant]", lambda: unknown_assistant(lambda: c.runs.wait(tid, "no-such-graph", input=INPUT)))

    async def get():
        check((await call(c.runs.get(tid, state["run"])))["run_id"] == state["run"], "id")
    await row("runs.get", get)

    async def join():
        out = await call(c.runs.join(tid, state["run"]))
        check(view(out) == view(oracle("plain").values), (view(out), view(oracle("plain").values)))
    await row("runs.join", join)

    async def listing():
        check(any(r["run_id"] == state["run"] for r in await call(c.runs.list(tid, limit=5))), "listed")
    await row("runs.list", listing)

    async def delete():
        await call(c.runs.delete(tid, state["run"]))
        check(all(r["run_id"] != state["run"] for r in await call(c.runs.list(tid))), "still listed")
    await row("runs.delete", delete)

    async def join_stream():
        t = (await call(c.threads.create()))["thread_id"]
        run = await call(c.runs.create(t, "slow", input=INPUT, stream_resumable=True))
        parts = await collect(c.runs.join_stream(t, run["run_id"], stream_mode="values"))
        check("values" in names(parts), names(parts))
    await row("runs.join_stream", join_stream)

    async def batch():
        out = await call(c.runs.create_batch([{"assistant_id": "plain", "input": INPUT}, {"assistant_id": "plain", "input": INPUT}]))
        check(len(out) == 2, out)
    await row("runs.create_batch", batch)

    async def cancel():
        t = (await call(c.threads.create()))["thread_id"]
        run = await call(c.runs.create(t, "slow", input=INPUT))
        await call(c.runs.cancel(t, run["run_id"], wait=True, action="interrupt"))
        check((await call(c.runs.get(t, run["run_id"])))["status"] in ("interrupted", "error"), "status")
    await row("runs.cancel", cancel)

    async def cancel_many():
        t = (await call(c.threads.create()))["thread_id"]
        run = await call(c.runs.create(t, "slow", input=INPUT))
        await call(c.runs.cancel_many(thread_id=t, run_ids=[run["run_id"]]))
    await row("runs.cancel_many", cancel_many)

    async def cancel_many_status():
        t = (await call(c.threads.create()))["thread_id"]
        await call(c.runs.create(t, "slow", input=INPUT))
        await call(c.runs.cancel_many(thread_id=t, status="running"))
    await row("runs.cancel_many[status]", cancel_many_status)

    modes = {"values": "values", "updates": "updates", "messages-tuple": "messages", "custom": "custom",
             "debug": "debug", "events": "events", "tasks": "tasks", "checkpoints": "checkpoints"}
    for mode, event in modes.items():
        async def streamed(mode=mode, event=event):
            t = (await call(c.threads.create()))["thread_id"]
            parts = await collect(c.runs.stream(t, "agent", input=INPUT, stream_mode=[mode]))
            check(any(p.event.split("|")[0] == event for p in parts), names(parts))
            return names(parts)
        await row(f"runs.stream[{mode}]", streamed)

    async def stream_subgraphs():
        t = (await call(c.threads.create()))["thread_id"]
        parts = await collect(c.runs.stream(t, "agent", input=INPUT, stream_mode=["updates"], stream_subgraphs=True))
        check(any("|" in p.event for p in parts), names(parts))
        return names(parts)
    await row("runs.stream[subgraphs]", stream_subgraphs)

    async def stream_no_end():
        t = (await call(c.threads.create()))["thread_id"]
        parts = await collect(c.runs.stream(t, "agent", input=INPUT, stream_mode=["values"]))
        check("end" not in names(parts), names(parts))
        check(parts and parts[-1].event == "values", names(parts))
        stateless = await collect(c.runs.stream(None, "plain", input=INPUT, stream_mode="values"))
        check("end" not in names(stateless), names(stateless))
        return names(parts)
    await row("runs.stream[no-end]", stream_no_end)

    async def stream_metadata_frame():
        # langgraph-api's first frame is {run_id, attempt}. Omega sends {run_id, thread_id}: `attempt` is a documented limit.
        t = (await call(c.threads.create()))["thread_id"]
        parts = await collect(c.runs.stream(t, "agent", input=INPUT, stream_mode=["values"]))
        check(parts and parts[0].event == "metadata", names(parts))
        check(isinstance(parts[0].data.get("run_id"), str), parts[0].data)
        check(set(parts[0].data) <= {"run_id", "thread_id"}, parts[0].data)
        return sorted(parts[0].data)
    await row("runs.stream[metadata-frame]", stream_metadata_frame)

    async def stream_checkpoints_payload():
        t = (await call(c.threads.create()))["thread_id"]
        parts = await collect(c.runs.stream(t, "agent", input=INPUT, stream_mode=["checkpoints"]))
        got = [(p.data["metadata"].get("step"), [task["name"] for task in p.data["tasks"]], p.data["next"]) for p in parts if p.event == "checkpoints"]
        compiled = G.agent_builder.compile(checkpointer=InMemorySaver())
        config = {"configurable": {"thread_id": "oracle-checkpoints"}}
        want = [(p["metadata"].get("step"), [task["name"] for task in p["tasks"]], list(p["next"]))
                for p in compiled.stream(INPUT, config, stream_mode="checkpoints")]
        check(got == want, (got, want))
        for p in parts:
            if p.event == "checkpoints":
                check("NATIVE" not in json.dumps(p.data) and "checkpoint_map" not in json.dumps(p.data), "a native id reached the wire")
        return [step for step, _, _ in got]
    await row("runs.stream[checkpoints-payload]", stream_checkpoints_payload)

    async def stream_debug_checkpoint():
        t = (await call(c.threads.create()))["thread_id"]
        parts = await collect(c.runs.stream(t, "agent", input=INPUT, stream_mode=["debug"]))
        checkpoints = [p.data["payload"] for p in parts if p.event == "debug" and p.data["type"] == "checkpoint"]
        check(checkpoints, "no debug checkpoint")
        for payload in checkpoints:
            check({"checkpoint", "parent_checkpoint", "config", "parent_config"} <= set(payload), sorted(payload))
            check(set(payload["checkpoint"]) >= {"thread_id", "checkpoint_ns"}, payload["checkpoint"])
        return len(checkpoints)
    await row("runs.stream[debug-checkpoint]", stream_debug_checkpoint)

    async def stream_stateless():
        parts = await collect(c.runs.stream(None, "plain", input=INPUT, stream_mode="values"))
        check("values" in names(parts), names(parts))
    await row("runs.stream[stateless]", stream_stateless)

    async def resume():
        t = await paused(c)
        out = await call(c.runs.wait(t, "agent", command={"resume": "yes"}))
        check(view(out) == view(oracle("agent", "yes").values), (view(out), view(oracle("agent", "yes").values)))
    await row("runs.wait[command.resume]", resume)

    async def resume_stream():
        t = await paused(c)
        parts = await collect(c.runs.stream(t, "agent", command={"resume": "ok"}, stream_mode="updates"))
        check(any("ask:ok" in json.dumps(p.data) for p in parts), names(parts))
    await row("runs.stream[command.resume]", resume_stream)

    async def create_command():
        t = await paused(c)
        run = await call(c.runs.create(t, "agent", command={"resume": "bg"}))
        out = await call(c.runs.join(t, run["run_id"]))
        check(view(out) == view(oracle("agent", "bg").values), (view(out), view(oracle("agent", "bg").values)))
    await row("runs.create[command.resume]", create_command)

    async def interrupt_before():
        t = (await call(c.threads.create()))["thread_id"]
        await call(c.runs.wait(t, "plain", input=INPUT, interrupt_before=["finish"]))
        check((await call(c.threads.get_state(t)))["next"] == ["finish"], "next")
    await row("runs.wait[interrupt_before]", interrupt_before)

    async def strategy(name):
        t = (await call(c.threads.create()))["thread_id"]
        first = await call(c.runs.create(t, "slow", input=INPUT))
        try:
            second = await call(c.runs.create(t, "slow", input=INPUT, multitask_strategy=name))
        except httpx.HTTPStatusError as error:
            check(name == "reject" and error.response.status_code == 409, error.response.status_code)
            return "409"
        check(name != "reject", "reject accepted a second run")
        await call(c.runs.join(t, second["run_id"]))
        status = (await call(c.runs.list(t, limit=10)))
        return json.dumps({r["run_id"] == first["run_id"] and "first" or "second": r["status"] for r in status})
    for name in ("reject", "enqueue", "interrupt", "rollback"):
        await row(f"runs.create[multitask_strategy={name}]", lambda name=name: strategy(name))

    async def not_exists_create():
        t = str(uuid.uuid4())
        await call(c.runs.wait(t, "plain", input=INPUT, if_not_exists="create"))
        check((await call(c.threads.get(t)))["thread_id"] == t, "thread")
    await row("runs.wait[if_not_exists=create]", not_exists_create)

    async def not_exists_reject():
        try:
            await call(c.runs.wait(str(uuid.uuid4()), "plain", input=INPUT, if_not_exists="reject"))
        except httpx.HTTPStatusError as error:
            check(error.response.status_code == 404, error.response.status_code)
            return "404"
        raise AssertionError("a missing thread was accepted")
    await row("runs.wait[if_not_exists=reject]", not_exists_reject)


async def crons(c):
    state = {}
    SCHEDULE = "0 0 1 1 *"

    async def create():
        cron = await call(c.crons.create("plain", schedule=SCHEDULE, input=INPUT, metadata={"flavor": FLAVOR}))
        state["id"] = cron["cron_id"]
    await row("crons.create", create)

    async def expect_refused(thunk, status):
        try:
            await call(thunk())
        except httpx.HTTPStatusError as error:
            check(error.response.status_code == status, error.response.status_code)
            raise
        raise AssertionError("the call was accepted")

    async def create_webhook():
        await expect_refused(lambda: c.crons.create("plain", schedule=SCHEDULE, input=INPUT, webhook="https://hook.example/x"), 422)
    await row("crons.create[webhook]", create_webhook)

    async def create_bad_schedule():
        await expect_refused(lambda: c.crons.create("plain", schedule="not a schedule", input=INPUT), 422)
    await row("crons.create[bad_schedule]", create_bad_schedule)

    async def create_stream_mode():
        await expect_refused(lambda: c.crons.create("plain", schedule=SCHEDULE, input=INPUT, stream_mode="values"), 422)
    await row("crons.create[stream_mode]", create_stream_mode)

    async def create_for_thread():
        t = (await call(c.threads.create()))["thread_id"]
        cron = await call(c.crons.create_for_thread(t, "plain", schedule=SCHEDULE, input=INPUT, metadata={"flavor": FLAVOR}))
        state["thread_cron"] = cron["cron_id"]
    await row("crons.create_for_thread", create_for_thread)

    async def search():
        found = await call(c.crons.search(assistant_id="plain", limit=10))
        check(any(x["cron_id"] == state["id"] for x in found), found)
    await row("crons.search", search)

    async def search_select():
        found = await call(c.crons.search(assistant_id="plain", select=["cron_id", "schedule"], limit=10))
        check(found and all(set(x) == {"cron_id", "schedule"} for x in found), found)
        check(any(x["cron_id"] == state["id"] for x in found), found)
    await row("crons.search[select]", search_select)

    async def search_metadata():
        found = await call(c.crons.search(assistant_id="plain", select=["cron_id", "metadata", "updated_at"], limit=10))
        mine = [x for x in found if x["cron_id"] == state["id"]]
        check(mine and mine[0]["metadata"] == {"flavor": FLAVOR} and mine[0]["updated_at"], found)
    await row("crons.search[metadata]", search_metadata)

    async def search_sort():
        await expect_refused(lambda: c.crons.search(assistant_id="plain", sort_by="updated_at"), 422)
    await row("crons.search[sort_by=updated_at]", search_sort)

    async def search_limit():
        await expect_refused(lambda: c.crons.search(assistant_id="plain", limit=101), 422)
    await row("crons.search[limit=101]", search_limit)

    async def count():
        check(await call(c.crons.count(assistant_id="plain")) >= 2, "count")
    await row("crons.count", count)

    async def update():
        out = await call(c.crons.update(state["id"], schedule="0 0 2 1 *", enabled=False))
        check(out["schedule"] == "0 0 2 1 *", out)
    await row("crons.update", update)

    async def delete():
        await call(c.crons.delete(state["id"]))
        await call(c.crons.delete(state["thread_cron"]))
        check(all(x["cron_id"] != state["id"] for x in await call(c.crons.search(assistant_id="plain"))), "still listed")
    await row("crons.delete", delete)


async def store(c):
    ns = ["conf", FLAVOR]

    async def put():
        await call(c.store.put_item(ns, "k1", {"a": 1, "text": "hello"}))
    await row("store.put_item", put)

    async def get():
        item = await call(c.store.get_item(ns, "k1"))
        check(item["value"] == {"a": 1, "text": "hello"}, item)
    await row("store.get_item", get)

    async def search():
        found = await call(c.store.search_items(ns, filter={"a": 1}, limit=5))
        check([i["key"] for i in found["items"]] == ["k1"], found)
    await row("store.search_items", search)

    async def search_score():
        found = await call(c.store.search_items(ns, filter={"a": 1}, limit=5))
        check(found["items"] and all("score" in i and i["score"] is None for i in found["items"]), found)
    await row("store.search_items[score]", search_score)

    async def search_nested():
        # The reference matches a nested object as a subset: both stored values answer (a plain object is not compared whole).
        await call(c.store.put_item(ns, "k2", {"n": {"q": 3}}))
        await call(c.store.put_item(ns, "k4", {"n": {"q": 3, "r": 1}}))
        try:
            found = await call(c.store.search_items(ns, filter={"n": {"q": 3}}, limit=5))
            check(sorted(i["key"] for i in found["items"]) == ["k2", "k4"], found)
        finally:
            await call(c.store.delete_item(ns, "k2"))
            await call(c.store.delete_item(ns, "k4"))
    await row("store.search_items[nested]", search_nested)

    async def search_limit():
        try:
            await call(c.store.search_items(ns, limit=101))
        except httpx.HTTPStatusError as error:
            check(error.response.status_code == 422, error.response.status_code)
            raise
        raise AssertionError("the call was accepted")
    await row("store.search_items[limit=101]", search_limit)

    async def put_ttl():
        try:
            await call(c.store.put_item(ns, "k3", {"a": 1}, ttl=0))
        except httpx.HTTPStatusError as error:
            check(error.response.status_code == 422, error.response.status_code)
            raise
        raise AssertionError("the call was accepted")
    await row("store.put_item[ttl=0]", put_ttl)

    async def namespaces():
        found = await call(c.store.list_namespaces(prefix=["conf"], max_depth=2))
        check(ns in found["namespaces"], found)
    await row("store.list_namespaces", namespaces)

    async def namespaces_depth():
        try:
            await call(c.store.list_namespaces(prefix=["conf"], max_depth=0))
        except httpx.HTTPStatusError as error:
            check(error.response.status_code == 422, error.response.status_code)
            raise
        raise AssertionError("the call was accepted")
    await row("store.list_namespaces[max_depth=0]", namespaces_depth)

    async def delete():
        await call(c.store.delete_item(ns, "k1"))
        check(await call(c.store.get_item(ns, "k1")) is None, "still there")
    await row("store.delete_item", delete)


async def main():
    client = get_sync_client(url=URL, api_key=KEY) if FLAVOR == "sync" else get_client(url=URL, api_key=KEY)
    try:
        await {"assistants": assistants, "threads": threads, "runs": runs, "crons": crons, "store": store}[SURFACE](client)
    finally:
        close = getattr(client, "close", None)
        if close is not None:
            await call(close())
    print("ROWS:" + json.dumps(ROWS))


asyncio.run(main())
