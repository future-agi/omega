// Real Python LangGraph child behind a Studio server: a state-edited fork of a bridge run updates state at the native
// checkpoint and continues natively (no model/network: the answer node is deterministic). Cloud-only integration:
// OMEGA_CLOUD_PROCESS_TESTS=1 and LANGGRAPH_STATELESS_VENV (the prepared LangGraph venv); absence is NOT_RUN, never a pass.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { bridgeEntryKind, startBridge, type BridgeStart } from "@omega/studio-adapter-bridge";
import { StudioClient } from "@omega/studio-protocol";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const LAUNCHER = path.join(ROOT, "packages/studio-adapter-bridge/dist/runtimes.js");
const GRAPH = `from typing import Annotated, TypedDict
from langchain_core.messages import AIMessage
from langgraph.graph import END, START, StateGraph
from langgraph.graph.message import add_messages

class State(TypedDict):
    messages: Annotated[list, add_messages]

def answer(state):
    return {"messages": [AIMessage(content="answer: " + state["messages"][-1].content)]}

def build():
    graph = StateGraph(State)
    graph.add_node("answer", answer)
    graph.add_edge(START, "answer")
    graph.add_edge("answer", END)
    return graph
`;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const first = { id: "h1", type: "human", content: "hello" };
const second = { id: "h2", type: "human", content: "second" };
const edited = { id: "h1", type: "human", content: "edited" };
const contents = (messages: unknown) => (messages as Array<{ content: string }>).map((m) => m.content);

it("native oracle: a state-edited fork's final messages equal update_state + invoke(None) at the same checkpoint", async () => {
  expect(process.env.OMEGA_CLOUD_PROCESS_TESTS, "NOT_RUN: set OMEGA_CLOUD_PROCESS_TESTS=1").toBe("1");
  const raw = process.env.LANGGRAPH_STATELESS_VENV;
  expect(Boolean(raw), "NOT_RUN: LANGGRAPH_STATELESS_VENV must name the prepared LangGraph venv").toBe(true);
  const venv = path.resolve(raw!);
  expect(existsSync(LAUNCHER), "installed bridge launcher exists (build first)").toBe(true);

  const scratch = path.join(ROOT, ".omega/r8544");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(path.join(scratch, "fork-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  symlinkSync(venv, path.join(root, ".venv"), "dir");
  writeFileSync(path.join(root, "selected.py"), GRAPH + "\nagent = build().compile()\n");
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { chosen: "./selected.py:agent" } }));

  // The native oracle: a plain LangGraph script, no adapter.
  const oracleScript = `${GRAPH}
import json
from langgraph.checkpoint.memory import MemorySaver
app = build().compile(checkpointer=MemorySaver())
cfg = {"configurable": {"thread_id": "t"}}
app.invoke({"messages": [${JSON.stringify(first)}]}, cfg)
app.invoke({"messages": [${JSON.stringify(second)}]}, cfg)
older = [s for s in app.get_state_history(cfg) if s.next == ("answer",) and s.values["messages"][-1].id == "h1"][0]
fork = app.update_state(older.config, {"messages": [${JSON.stringify(edited)}]})
app.invoke(None, fork)
print(json.dumps([m.content for m in app.get_state(cfg).values["messages"]]))
`;
  const oracle = spawnSync(path.join(venv, "bin/python"), ["-I", "-c", oracleScript], { encoding: "utf8" });
  expect(oracle.status, oracle.stderr).toBe(0);
  const native = JSON.parse(oracle.stdout.trim()) as string[];
  expect(native).toEqual(["edited", "answer: edited"]);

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
  const server = await startStudioServer({ project: { name: "r8544", root, source: "manifest", secretValues: [], entries }, devStore });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });

  const thread = await client.createThread({ entryId: "chosen" });
  const run1 = await client.runOnThread(thread.id, { input: { messages: [first] } });
  await client.runOnThread(thread.id, { input: { messages: [second] } });
  // The checkpoint where the human message is last and the answer node has not run.
  const at = run1.checkpoints.find((item) => item.nextNodeIds.length > 0 && item.phase !== "finished" && item.state.bridge !== undefined
    && JSON.stringify(item.state.bridge).includes("sdkCheckpoint"));
  expect(at, "a mapped checkpoint before the answer node").toBeDefined();
  const fork = await client.fork(run1.id, { checkpointId: at!.id, patch: { state: [{ channel: "messages", update: [edited] }] } });
  expect(fork.run.status).toBe("succeeded");
  const finalMessages = (fork.run.output as { messages?: unknown } | null)?.messages;
  expect(contents(finalMessages)).toEqual(native);
}, 120_000);
