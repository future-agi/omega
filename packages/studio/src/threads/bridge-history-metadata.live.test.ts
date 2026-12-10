// Real Python LangGraph child through the Studio bridge entry and real Studio routes; no model or network service.
// Cloud-only: OMEGA_CLOUD_PROCESS_TESTS=1 and LANGGRAPH_STATELESS_VENV (the prepared LangGraph venv); absence is NOT_RUN,
// never a skipped pass. The same graph (with a subgraph node) is read by native `get_state_history(filter=, before=, limit=)`
// from the child's own checkpoint database, and Studio's GET and POST history must agree with it on every native
// checkpoint Studio has recorded.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { bridgeEntryKind, startBridge, type BridgeStart } from "@omega/studio-adapter-bridge";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const LAUNCHER = path.join(ROOT, "packages/studio-adapter-bridge/dist/runtimes.js");
const SOURCE = `from typing import TypedDict
from langgraph.graph import StateGraph, START, END
class State(TypedDict):
    count: int
def inner(state):
    return {"count": state["count"] + 1}
sub = StateGraph(State)
sub.add_node("inner", inner)
sub.add_edge(START, "inner")
sub.add_edge("inner", END)
def double(state):
    return {"count": state["count"] * 2}
builder = StateGraph(State)
builder.add_node("sub", sub.compile())
builder.add_node("double", double)
builder.add_edge(START, "sub")
builder.add_edge("sub", "double")
builder.add_edge("double", END)
agent = builder.compile()
`;
// Reads the child's own database with native get_state_history and prints [checkpoint_id, metadata] rows, newest first.
const NATIVE = `
import asyncio, json, sqlite3, sys, importlib.util
from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
database, source, thread, spec = sys.argv[1:5]
spec = json.loads(spec)
module = importlib.util.spec_from_file_location("selected", source)
loaded = importlib.util.module_from_spec(module); module.loader.exec_module(loaded)
async def main():
    async with AsyncSqliteSaver.from_conn_string(database) as saver:
        graph = loaded.agent.copy(update={"checkpointer": saver})
        config = {"configurable": {"thread_id": thread, "checkpoint_ns": ""}}
        if spec.get("before"): before = {"configurable": {"thread_id": thread, "checkpoint_ns": "", "checkpoint_id": spec["before"]}}
        else: before = None
        out = []
        async for snap in graph.aget_state_history(config, filter=spec.get("filter"), before=before, limit=spec.get("limit")):
            out.append([snap.config["configurable"]["checkpoint_id"], snap.metadata])
        print(json.dumps(out))
asyncio.run(main())
`;
const roots: string[] = [];
const children: Extract<BridgeStart, { ok: true }>[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const child of children.splice(0)) { child.process.stop(); await child.process.exited; }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("bridge thread history GET and POST agree with native get_state_history on filter, before and limit (subgraph graph)", async () => {
  expect(process.env.OMEGA_CLOUD_PROCESS_TESTS, "cloud prerequisite OMEGA_CLOUD_PROCESS_TESTS=1; absence is NOT_RUN, never a skipped pass").toBe("1");
  const raw = process.env.LANGGRAPH_STATELESS_VENV;
  expect(Boolean(raw), "cloud prerequisite LANGGRAPH_STATELESS_VENV must name the prepared LangGraph venv").toBe(true);
  const prepared = path.resolve(raw!);
  const python = path.join(prepared, "bin/python");
  expect(existsSync(python) && existsSync(LAUNCHER), "the venv interpreter and the built bridge launcher exist").toBe(true);
  const scratch = path.join(ROOT, ".omega/row45b/studio");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(path.join(scratch, "history-")); roots.push(root);
  symlinkSync(prepared, path.join(root, ".venv"), "dir");
  writeFileSync(path.join(root, "selected.py"), SOURCE);
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { chosen: "./selected.py:agent" } }));
  const dataRoot = path.join(root, ".omega/bridge");
  const started = await startBridge({
    source: { id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, LAUNCHER], cwd: root, env: [] },
    root, dataRoot, timeoutMs: 20_000, environment: { PATH: process.env.PATH ?? "/usr/bin" }, output: () => undefined
  });
  expect(started.ok).toBe(true);
  if (!started.ok) throw new Error("native child did not start");
  children.push(started);
  const body = bridgeEntryKind.load(started.values[0]!);
  const entryId = body.workflow.id;
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const described = { id: entryId, kind: "bridge", label: "chosen", source: { module: "./omega.studio.json#bridge", export: entryId } };
  const server = await startStudioServer({ devStore, project: { root, name: "Live bridge history", source: "manifest" as const, secretValues: [], entries: [{ ...described, body }] } });
  closers.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId });
  const tenantOfRun = new Map<string, string>();
  for (const [index, tenant] of ["a", "b", "a"].entries()) tenantOfRun.set((await client.runOnThread(thread.id, { input: { count: index + 1 }, metadata: { tenant } })).id, tenant);

  type Item = { runId: string; checkpoint: { id: string; state: { bridge?: { sdkCheckpoint?: { checkpointId: string } } } }; metadata?: Record<string, unknown>; native?: { metadata: Record<string, unknown> } };
  type Page = { items: Item[]; before: string | null };
  const historyPath = `/studio/v1/threads/${encodeURIComponent(thread.id)}/history`;
  const mapped = (page: Page) => page.items.filter(item => item.checkpoint.state.bridge?.sdkCheckpoint !== undefined);
  const nativeIds = (page: Page) => mapped(page).map(item => item.checkpoint.state.bridge!.sdkCheckpoint!.checkpointId);
  const database = spawnSync(python, ["-I", "-c", "import pathlib,sys; print(next(pathlib.Path(sys.argv[1]).rglob('checkpoints.sqlite3')))", dataRoot], { encoding: "utf8" }).stdout.trim();
  const nativeThread = spawnSync(python, ["-I", "-c", "import sqlite3,sys; print(sqlite3.connect(sys.argv[1]).execute('select distinct thread_id from checkpoints').fetchone()[0])", database], { encoding: "utf8" }).stdout.trim();
  const native = (spec: object): Array<[string, Record<string, unknown>]> => {
    const result = spawnSync(python, ["-I", "-c", NATIVE, database, path.join(root, "selected.py"), nativeThread, JSON.stringify(spec)], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as Array<[string, Record<string, unknown>]>;
  };

  const all = await client.send<Page>("GET", historyPath);
  const known = new Set(nativeIds(all));
  expect(known.size).toBeGreaterThan(3); // the native root checkpoints of the three runs, as Studio recorded them
  const nativeAll = native({});
  expect(nativeAll.length).toBeGreaterThanOrEqual(known.size);
  // Every Studio item that maps to a native checkpoint carries that checkpoint's native ThreadState metadata (the protocol's allowed keys).
  for (const item of mapped(all)) {
    const row = nativeAll.find(([id]) => id === item.checkpoint.state.bridge!.sdkCheckpoint!.checkpointId)!;
    expect(item.native?.metadata, row[0]).toEqual(Object.fromEntries(Object.entries(row[1]).filter(([key]) => ["source", "step", "parents"].includes(key))));
  }
  const newestKnown = nativeAll.filter(([id]) => known.has(id)).map(([id]) => id);
  expect(nativeIds(all)).toEqual(newestKnown);

  // Per-key equality filters on the native source/step and on a run-metadata key (native merges the run's config metadata), GET and POST against native.
  const sample = nativeAll.find(([id]) => known.has(id))![1];
  for (const filter of [{ source: sample.source }, { step: sample.step }, { source: "loop", step: sample.step }, { nothing: "here" }, {}]) {
    const expected = native({ filter }).map(([id]) => id).filter(id => known.has(id));
    const viaGet = await client.send<Page>("GET", `${historyPath}?metadata=${encodeURIComponent(JSON.stringify(filter))}`);
    const viaPost = await client.send<Page>("POST", historyPath, { metadata: filter });
    expect(nativeIds(viaGet), JSON.stringify(filter)).toEqual(expected);
    expect(nativeIds(viaPost), JSON.stringify(filter)).toEqual(expected);
  }
  // A run-metadata key: this bridge does not copy a run's config metadata into the native checkpoint metadata, so native
  // get_state_history(filter={tenant}) finds nothing; Studio's filter adds the run's own start metadata (per run), so the
  // answer is the mapped items of the runs started with it. NOT native parity: the ruling's union, asserted as such.
  expect(native({ filter: { tenant: "a" } })).toEqual([]);
  for (const tenant of ["a", "b"]) {
    const expected = mapped(all).filter(item => tenantOfRun.get(item.runId) === tenant).map(item => item.checkpoint.state.bridge!.sdkCheckpoint!.checkpointId);
    expect(expected.length).toBeGreaterThan(0);
    expect(nativeIds(await client.send<Page>("GET", `${historyPath}?metadata=${encodeURIComponent(JSON.stringify({ tenant }))}`))).toEqual(expected);
    expect(nativeIds(await client.send<Page>("POST", historyPath, { metadata: { tenant } }))).toEqual(expected);
  }
  // before and limit: native pages the whole checkpoint list; Studio pages its own items, so compare the ids Studio shows.
  const second = mapped(all)[1]!;
  const secondNative = second.checkpoint.state.bridge!.sdkCheckpoint!.checkpointId;
  const expectedBefore = native({ before: secondNative }).map(([id]) => id).filter(id => known.has(id));
  expect(nativeIds(await client.send<Page>("GET", `${historyPath}?before=${encodeURIComponent(second.checkpoint.id)}`))).toEqual(expectedBefore);
  expect(nativeIds(await client.send<Page>("POST", historyPath, { before: { checkpoint_id: second.checkpoint.id } }))).toEqual(expectedBefore);
  expect((await client.send<Page>("POST", historyPath, { limit: 2 })).items).toHaveLength(2);
  // checkpoint is the native root checkpoint id: the page starts at it, inclusive.
  expect(nativeIds(await client.send<Page>("POST", historyPath, { checkpoint: { checkpoint_ns: "", checkpoint_id: secondNative } })))
    .toEqual(newestKnown.slice(1));
  expect(nativeIds(await client.send<Page>("GET", `${historyPath}?checkpoint=${encodeURIComponent(secondNative)}`))).toEqual(newestKnown.slice(1));
}, 120_000);
