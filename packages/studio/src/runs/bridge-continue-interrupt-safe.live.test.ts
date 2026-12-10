// K1 live row (fi-security P2 before GA): Continue at a pending interrupt() against a REAL Python LangGraph child behind a
// Studio server (no model/network: the graph is deterministic). Cloud-only integration:
// OMEGA_CLOUD_PROCESS_TESTS=1 and LANGGRAPH_STATELESS_VENV (the prepared LangGraph venv); absence is NOT_RUN, never a pass.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { bridgeEntryKind, startBridge, type BridgeStart } from "@omega/studio-adapter-bridge";
import { StudioClient, StudioClientError } from "@omega/studio-protocol";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const LAUNCHER = path.join(ROOT, "packages/studio-adapter-bridge/dist/runtimes.js");
const GRAPH = `from typing import Annotated, TypedDict
from langchain_core.messages import AIMessage
from langgraph.graph import END, START, StateGraph
from langgraph.graph.message import add_messages
from langgraph.types import interrupt

class State(TypedDict):
    messages: Annotated[list, add_messages]

def ask(state):
    answer = interrupt("Approve?")
    return {"messages": [AIMessage(content="got: " + str(answer))]}

def build():
    graph = StateGraph(State)
    graph.add_node("ask", ask)
    graph.add_edge(START, "ask")
    graph.add_edge("ask", END)
    return graph
`;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const first = { id: "h1", type: "human", content: "first message" };

it("K1-LIVE: pending -> Continue 409 with the native id; stale head -> 409 native_head_moved; current head + id resumes like native Command(resume)", async () => {
  expect(process.env.OMEGA_CLOUD_PROCESS_TESTS, "NOT_RUN: set OMEGA_CLOUD_PROCESS_TESTS=1").toBe("1");
  const raw = process.env.LANGGRAPH_STATELESS_VENV;
  expect(Boolean(raw), "NOT_RUN: LANGGRAPH_STATELESS_VENV must name the prepared LangGraph venv").toBe(true);
  const venv = path.resolve(raw!);
  expect(existsSync(LAUNCHER), "installed bridge launcher exists (build first)").toBe(true);

  const scratch = path.join(ROOT, ".omega/k1-live");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(path.join(scratch, "k1-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  symlinkSync(venv, path.join(root, ".venv"), "dir");
  writeFileSync(path.join(root, "selected.py"), GRAPH + "\nagent = build().compile()\n");
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { chosen: "./selected.py:agent" } }));

  // The native oracle: a plain LangGraph script, no adapter. The interrupt id and the final state after Command(resume={id: value}).
  const oracleScript = `${GRAPH}
import json
from langgraph.checkpoint.memory import MemorySaver
from langgraph.types import Command
app = build().compile(checkpointer=MemorySaver())
cfg = {"configurable": {"thread_id": "t"}}
app.invoke({"messages": [${JSON.stringify(first)}]}, cfg)
pending = [i.id for task in app.get_state(cfg).tasks for i in task.interrupts]
app.invoke(Command(resume={pending[0]: "yes"}), cfg)
print(json.dumps({"pending": pending, "final": [m.content for m in app.get_state(cfg).values["messages"]]}))
`;
  const oracle = spawnSync(path.join(venv, "bin/python"), ["-I", "-c", oracleScript], { encoding: "utf8" });
  expect(oracle.status, oracle.stderr).toBe(0);
  const native = JSON.parse(oracle.stdout.trim()) as { pending: string[]; final: string[] };
  expect(native.pending).toHaveLength(1); // Interrupt ids hash the task id, so they differ between runs: the id is oracled on THIS thread below.
  expect(native.final).toEqual(["first message", "got: yes"]);

  const started: BridgeStart = await startBridge({
    source: { id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, LAUNCHER], cwd: root, env: [] },
    root, dataRoot: path.join(root, ".omega/bridge"), timeoutMs: 20_000, environment: { PATH: process.env.PATH ?? "/usr/bin" }, output: () => undefined
  });
  expect(started.ok).toBe(true);
  if (!started.ok) throw new Error("native child did not start");
  cleanups.push(async () => { started.process.stop(); await started.process.exited; });
  const body = bridgeEntryKind.load(started.values[0]!);
  const entries: StudioProjectEntry[] = [{ id: "chosen", kind: "bridge", label: "Chosen", framework: "langgraph", state: "native",
    presetDeclarations: {}, source: { module: "bridge", export: null }, body } as never];
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ project: { name: "k1-live", root, source: "manifest", secretValues: [], entries }, devStore });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const refusal = async (promise: Promise<unknown>) => {
    const error = await promise.then(() => undefined, (caught: unknown) => caught);
    if (!(error instanceof StudioClientError)) throw new Error(`expected a Studio refusal, got ${String(error)}`);
    return error;
  };
  const headOf = async (threadId: string) => {
    const history = await client.threadHistory(threadId, { limit: 50 });
    return JSON.stringify(history.items.map((item) => item.checkpoint.id));
  };

  const thread = await client.createThread({ entryId: "chosen" });
  const paused = await client.runOnThread(thread.id, { input: { messages: [first] } });
  expect(paused.status).toBe("waiting");
  const before = await headOf(thread.id);

  // The native ids read straight from the child's own checkpoint database (a plain LangGraph reader, no adapter).
  const databases: string[] = [];
  const walk = (dir: string): void => { for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) { if (name !== ".venv") walk(full); } else if (name === "checkpoints.sqlite3") databases.push(full);
  } };
  walk(path.join(root, ".omega"));
  expect(databases).toHaveLength(1);
  const readIds = `${GRAPH}
import json, sqlite3, sys
from langgraph.checkpoint.sqlite import SqliteSaver
connection = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True, check_same_thread=False)
thread = connection.execute("select thread_id from checkpoints limit 1").fetchone()[0]
app = build().compile(checkpointer=SqliteSaver(connection))
snapshot = app.get_state({"configurable": {"thread_id": thread}})
print(json.dumps([i.id for task in snapshot.tasks for i in task.interrupts]))
`;
  const read = spawnSync(path.join(venv, "bin/python"), ["-I", "-c", readIds, databases[0]!], { encoding: "utf8" });
  expect(read.status, read.stderr).toBe(0);
  const firstDatabase = databases[0]!;
  const ids = JSON.parse(read.stdout.trim()) as string[];
  expect(ids).toHaveLength(1);

  // 1. Continue at the pause is refused, naming the NATIVE interrupt id; nothing moved.
  const pending = await refusal(client.continueRun(paused.id, {}));
  expect(pending).toMatchObject({ status: 409, details: { refusal: "interrupt_pending" } });
  expect((pending.details as { pendingInterruptIds: string[] }).pendingInterruptIds).toEqual(ids);
  expect(await headOf(thread.id)).toBe(before);
  const recordedHead = (await client.getRun(paused.id)).lastCheckpointId!;

  // 2. A stale checkpoint id fences the answer: 409 native_head_moved or the recorded-head refusal, and nothing resumed.
  const stale = await refusal(client.continueRun(paused.id, { checkpointId: "stale-head", answer: { interruptId: ids[0]!, value: "yes" } }));
  expect(stale.status).toBe(409);
  expect((await client.getRun(paused.id)).status).toBe("waiting");
  expect(await headOf(thread.id)).toBe(before);

  // 2b. The native head moves (a state edit on a second paused thread): the answer fenced on the recorded head is 409 native_head_moved.
  const other = await client.createThread({ entryId: "chosen" });
  const otherPaused = await client.runOnThread(other.id, { input: { messages: [first] } });
  expect(otherPaused.status).toBe("waiting");
  const otherHead = (await client.getRun(otherPaused.id)).lastCheckpointId!;
  const otherIds = (await refusal(client.continueRun(otherPaused.id, {}))).details as { pendingInterruptIds: string[] };
  // Move the head natively, as another writer to the child's own checkpoint database would: update_state on that thread.
  const moveScript = `${GRAPH}
import sqlite3, sys
from langgraph.checkpoint.sqlite import SqliteSaver
connection = sqlite3.connect(sys.argv[1], check_same_thread=False)
thread = connection.execute("select thread_id from checkpoints order by rowid desc limit 1").fetchone()[0]
app = build().compile(checkpointer=SqliteSaver(connection))
app.update_state({"configurable": {"thread_id": thread}}, {"messages": [{"id": "h2", "type": "human", "content": "moved"}]}, as_node="__start__")
`;
  databases.length = 0;
  walk(path.join(root, ".omega"));
  const otherDatabase = databases.find((file) => file !== firstDatabase);
  expect(otherDatabase, "each thread has its own checkpoint database").toBeDefined();
  const move = spawnSync(path.join(venv, "bin/python"), ["-I", "-c", moveScript, otherDatabase!], { encoding: "utf8" });
  expect(move.status, move.stderr).toBe(0);
  const moved = await refusal(client.continueRun(otherPaused.id, { checkpointId: otherHead, answer: { interruptId: otherIds.pendingInterruptIds[0]!, value: "yes" } }));
  expect(moved).toMatchObject({ status: 409 });
  expect((moved.details as { refusal: string }).refusal).toBe("native_head_moved");

  // 3. The current head with the pending id resumes: the final state equals native Command(resume={id: value}).
  const resumed = await client.continueRun(paused.id, { checkpointId: recordedHead, answer: { interruptId: ids[0]!, value: "yes" } });
  expect(resumed.status).toBe("succeeded");
  const messages = ((resumed.output as { messages?: Array<{ content: string }> } | null)?.messages ?? []).map((m) => m.content);
  expect(messages).toEqual(native.final);
  // 4. The graph saw the answer, never the run's input, as the resume value.
  expect(messages).not.toContain("got: first message");
}, 180_000);
