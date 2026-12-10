// Real Python LangGraph child behind a Studio server: a run command whose `update` is a list of [channel, value] pairs
// that names a channel twice. LangGraph's own rule is the oracle (langgraph 1.2.22): a reducer channel takes each value in
// order (channels/binop.py:127-145, one write per pair from types.py:877-884 and pregel/_io.py:76-78), and a channel
// without a reducer takes one value per step (channels/last_value.py:56-64, InvalidUpdateError). No model, no network.
// Cloud-only integration, gated on OMEGA_CLOUD_PROCESS_TESTS=1 and LANGGRAPH_STATELESS_VENV (the prepared LangGraph venv):
// without both the tests are skipped, and a skip is not a pass.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { bridgeEntryKind, startBridge, type BridgeStart } from "@omega/studio-adapter-bridge";
import { StudioClient } from "@omega/studio-protocol";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const LAUNCHER = path.join(ROOT, "packages/studio-adapter-bridge/dist/runtimes.js");
const VENV = process.env.LANGGRAPH_STATELESS_VENV;
const live = process.env.OMEGA_CLOUD_PROCESS_TESTS === "1" && VENV !== undefined && VENV !== "" && existsSync(LAUNCHER);

const GRAPH = `import operator
from typing import Annotated, TypedDict
from langgraph.graph import END, START, StateGraph
from langgraph.types import interrupt

class State(TypedDict):
    total: Annotated[int, operator.add]
    items: Annotated[list, operator.add]
    note: str

def ask(state):
    interrupt({"question": "ok?"})
    return {"total": 1}

def done(state):
    return {}

def build():
    graph = StateGraph(State)
    graph.add_node("ask", ask)
    graph.add_node("done", done)
    graph.add_edge(START, "ask")
    graph.add_edge("ask", "done")
    graph.add_edge("done", END)
    return graph
`;
const INPUT = { total: 0, items: ["seed"], note: "start" };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** The plain LangGraph answer to Command(resume, update=pairs): its final values, or the error it raised. */
function oracle(pairs: ReadonlyArray<readonly [string, unknown]>): { values?: Record<string, unknown>; error?: string } {
  const script = `${GRAPH}
import json
from langgraph.checkpoint.memory import MemorySaver
from langgraph.types import Command
app = build().compile(checkpointer=MemorySaver())
cfg = {"configurable": {"thread_id": "t"}}
app.invoke(${JSON.stringify(INPUT)}, cfg)
pairs = [tuple(pair) for pair in json.loads(${JSON.stringify(JSON.stringify(pairs))})]
try:
    print(json.dumps({"values": app.invoke(Command(resume="yes", update=pairs), cfg)}))
except Exception as error:
    print(json.dumps({"error": type(error).__name__ + ": " + str(error)}))
`;
  const run = spawnSync(path.join(path.resolve(VENV!), "bin/python"), ["-I", "-B", "-c", script], { encoding: "utf8" });
  expect(run.status, run.stderr).toBe(0);
  return JSON.parse(run.stdout.trim().split("\n").at(-1)!) as { values?: Record<string, unknown>; error?: string };
}

async function serve() {
  const venv = path.resolve(VENV!);
  const scratch = path.join(ROOT, ".omega/command-update-pairs");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(path.join(scratch, "bridge-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  symlinkSync(venv, path.join(root, ".venv"), "dir");
  writeFileSync(path.join(root, "selected.py"), GRAPH + "\nagent = build().compile()\n");
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { chosen: "./selected.py:agent" } }));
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
  const server = await startStudioServer({ project: { name: "command-update-pairs", root, source: "manifest", secretValues: [], entries }, devStore });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const command = async (threadId: string, value: unknown) => {
    const response = await fetch(`${server.url}/studio/v1/threads/${encodeURIComponent(threadId)}/runs`, {
      method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" }, body: JSON.stringify({ command: value })
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const waiting = async () => {
    const thread = await client.createThread({ entryId: "chosen" });
    const run = await client.runOnThread(thread.id, { input: INPUT });
    expect(run.status).toBe("waiting");
    return { thread, run };
  };
  return { client, command, waiting };
}

describe.skipIf(!live)("a repeated update key on a real LangGraph bridge thread follows LangGraph", () => {
  it("applies each value of a repeated reducer channel in order, to the same final state as LangGraph", async () => {
    const pairs = [["total", 5], ["items", ["a"]], ["total", 7], ["items", ["b"]]] as const;
    const expected = oracle(pairs);
    expect(expected.error).toBeUndefined();
    expect(expected.values).toEqual({ total: 13, items: ["seed", "a", "b"], note: "start" });
    const { command, waiting } = await serve();
    const { thread } = await waiting();
    const answered = await command(thread.id, { resume: "yes", update: pairs });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body.status).toBe("succeeded");
    expect(answered.body.output).toMatchObject(expected.values!);
  }, 120_000);

  it("refuses a repeated channel without a reducer as LangGraph does, with a 400 naming command.update, and the run keeps waiting", async () => {
    const pairs = [["note", "a"], ["total", 5], ["note", "b"]] as const;
    expect(oracle(pairs).error).toContain("Can receive only one value per step");
    const { client, command, waiting } = await serve();
    const { thread, run } = await waiting();
    const refused = await command(thread.id, { resume: "yes", update: pairs });
    expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    expect(refused.body.error).toMatchObject({ code: "invalid_run", details: { field: "command.update" } });
    expect(String(refused.body.error.message)).toContain("one value per step");
    expect((await client.getRun(run.id)).status).toBe("waiting");
    // The refusal wrote nothing: a plain resume afterwards finishes the run.
    const resumed = await command(thread.id, { resume: "yes" });
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    expect(resumed.body.output).toMatchObject({ total: 1, items: ["seed"], note: "start" });
  }, 120_000);
});
