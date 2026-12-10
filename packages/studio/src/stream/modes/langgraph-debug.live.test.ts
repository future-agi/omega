// Real Python child through the Studio bridge entry, no model or network service. Cloud-only integration:
// OMEGA_CLOUD_PROCESS_TESTS=1 and LANGGRAPH_STATELESS_VENV (the prepared LangGraph venv); absence is NOT_RUN, never a skip.
// Evidence class: native SDK oracle + real Python child + Studio's own mode frames (studioModeFrames over the events the run
// stored). The graph has the stream-fidelity fixture's topology (a node, a declared subgraph node, a custom writer, a
// subgraph pause-free run) with its model calls replaced by constants, so no model stand-in is needed.
// The tasks, checkpoints and debug frames Studio serves for a run that asked streamModes ["debug"] equal the SDK's own
// astream(stream_mode=[...], subgraphs=True) parts, after the bridge's documented mask (configurable keys, checkpoint
// metadata allowlist, task metadata) and with only ids, timestamps and the thread's own id scrubbed.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { bridgeEntryKind, startBridge, type BridgeStart } from "@omega/studio-adapter-bridge";
import type { JsonObject } from "@omega/studio-protocol";
import { studioModeFrames } from "./frames.js";

const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const LAUNCHER = path.join(ROOT, "packages/studio-adapter-bridge/dist/runtimes.js");
const SOURCE = `from typing import TypedDict
from langgraph.config import get_stream_writer
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    prompt: str
    draft: str
    review: str

def draft(state):
    get_stream_writer()({"stage": "draft"})
    return {"draft": "d:" + state["prompt"]}

def check(state):
    get_stream_writer()({"stage": "check"})
    return {"review": "r:" + state["prompt"]}

inner = StateGraph(State)
inner.add_node("check", check)
inner.add_edge(START, "check")
inner.add_edge("check", END)

builder = StateGraph(State)
builder.add_node("draft", draft)
builder.add_node("review", inner.compile())
builder.add_edge(START, "draft")
builder.add_edge("draft", "review")
builder.add_edge("review", END)
agent = builder.compile()
`;
const INPUT = { prompt: "stream-fidelity-fixture", draft: "", review: "" };
const MODES = ["tasks", "checkpoints", "debug"] as const;
const roots: string[] = [];
const children: Extract<BridgeStart, { ok: true }>[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) { child.process.stop(); await child.process.exited; }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function venv(): string {
  expect(process.env.OMEGA_CLOUD_PROCESS_TESTS, "cloud prerequisite OMEGA_CLOUD_PROCESS_TESTS=1; absence is NOT_RUN, never a skipped pass").toBe("1");
  const raw = process.env.LANGGRAPH_STATELESS_VENV;
  expect(Boolean(raw), "cloud prerequisite LANGGRAPH_STATELESS_VENV must name the prepared LangGraph venv; absence is NOT_RUN").toBe(true);
  const value = path.resolve(raw ?? "");
  expect(existsSync(path.join(value, "bin/python")), "LANGGRAPH_STATELESS_VENV contains its Python interpreter").toBe(true);
  return value;
}

// The SDK's own parts for each mode, with the bridge's documented mask applied (the same statement the Python suite makes).
const ORACLE = `import asyncio, json, sys
from langgraph.checkpoint.memory import MemorySaver
ns = {}
exec(sys.argv[1], ns)
KEEP = ("thread_id", "checkpoint_ns", "checkpoint_id", "checkpoint_map")
META = ("source", "step", "parents")
def plain(v):
    return json.loads(json.dumps(v, default=lambda o: o.model_dump(mode="json") if hasattr(o, "model_dump") else str(o)))
def cfg(c):
    if isinstance(c, dict) and isinstance(c.get("configurable"), dict):
        c["configurable"] = {k: x for k, x in c["configurable"].items() if k in KEEP}
    return c
def mask(p, kind):
    if kind == "checkpoint":
        cfg(p.get("config")); cfg(p.get("parent_config"))
        p["metadata"] = {k: x for k, x in p["metadata"].items() if k in META}
        for t in p["tasks"]:
            cfg(t.get("state"))
    elif kind == "task":
        p["metadata"] = {}
    return p
async def main():
    out = {}
    for mode in ("tasks", "checkpoints", "debug"):
        graph = ns["agent"].copy(update={"checkpointer": MemorySaver()})
        rows = []
        async for namespace, got, value in graph.astream(json.loads(sys.argv[2]), config={"configurable": {"thread_id": "stable"}},
                                                          stream_mode=[mode], subgraphs=True, version="v1", durability="sync"):
            value = plain(value)
            if mode == "debug":
                value["payload"] = mask(value["payload"], value["type"])
            elif mode == "tasks":
                value = mask(value, "task" if "input" in value else "task_result")
            else:
                value = mask(value, "checkpoint")
            rows.append({"ns": list(namespace), "data": value})
        out[mode] = rows
    print(json.dumps(out))
asyncio.run(main())
`;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => key !== "timestamp")
      .map(([key, item]) => [key.replace(UUID, "<id>"), key === "thread_id" ? "<thread>" : scrub(item)]));  // the bridge names its own thread
  }
  return typeof value === "string" ? value.replace(UUID, "<id>") : value;
}
const names = (ns: readonly string[] | null) => (ns ?? []).map((part) => part.split(":")[0]);

it("a live Studio run's tasks, checkpoints and debug frames equal the SDK's own astream parts", async () => {
  const prepared = venv();
  expect(existsSync(LAUNCHER), "installed bridge launcher exists (build first)").toBe(true);
  const scratch = path.join(ROOT, ".omega/stream-split/studio");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(path.join(scratch, "native-")); roots.push(root);
  symlinkSync(prepared, path.join(root, ".venv"), "dir");
  writeFileSync(path.join(root, "selected.py"), SOURCE);
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { chosen: "./selected.py:agent" } }));
  const started = await startBridge({
    source: { id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, LAUNCHER], cwd: root, env: [] },
    root, dataRoot: path.join(root, ".omega/bridge"), timeoutMs: 15_000, environment: { PATH: process.env.PATH ?? "/usr/bin" }, output: () => undefined
  });
  expect(started.ok).toBe(true);
  if (!started.ok) throw new Error("native child did not start");
  children.push(started);
  const body = bridgeEntryKind.load(started.values[0]!);

  const oracleRun = spawnSync(path.join(prepared, "bin/python"), ["-I", "-c", ORACLE, SOURCE, JSON.stringify(INPUT)], { encoding: "utf8", cwd: root });
  expect(oracleRun.status, oracleRun.stderr).toBe(0);
  const oracle = JSON.parse(oracleRun.stdout.trim()) as Record<(typeof MODES)[number], { ns: string[]; data: JsonObject }[]>;

  const stored: JsonObject[] = [];
  const run = await body.fixture.app.runWorkflow(body.workflow, INPUT,
    { metadata: { streamModes: ["debug"] }, onEvent: (event: unknown) => { stored.push(event as JsonObject); } } as never);
  expect(run.status).toBe("succeeded");
  const served = stored.flatMap((event, index) => studioModeFrames("run", index, event, { modes: [...MODES], subgraphs: true }));

  for (const mode of MODES) {
    const got = served.filter((frame) => frame.mode === mode).map((frame) => ({ ns: names(frame.ns), data: frame.data }));
    const want = oracle[mode].map((row) => ({ ns: names(row.ns), data: row.data }));
    expect(want.length, `the SDK produced ${mode} parts`).toBeGreaterThan(0);
    expect(got.length, mode).toBe(want.length);
    expect(scrub(got), `${mode} frames Studio served equal the SDK's parts`).toEqual(scrub(want));
  }
  expect(served.some((frame) => frame.mode === "debug" && names(frame.ns).includes("review"))).toBe(true);
}, 120_000);
