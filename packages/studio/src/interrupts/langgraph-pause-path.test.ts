// A LangGraph static pause names the graph path that holds it and every node it is pending on. The bridge records the
// decided pause as the waiting checkpoint's `state.bridge.pause`; a marker with `ns` (the SDK namespace of the graph that
// paused) and `nodes` (every matched node of the superstep) makes the Studio row sit on the root node that holds the
// subgraph, with the child named as `parent:child` and every pending node listed. A marker or frame without them reads
// as a root pause of its one node. Unit cases call the pure projection; the HTTP cases are a deterministic
// omega-bridge/1 transport simulation (scripted frames), NOT an actual Python/LangGraph run.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonObject, JsonValue, WorkflowRunRecord } from "@omega/core";
import { BridgeClient, BridgeThreadStore, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { StudioClient, getInterrupt, listInterrupts, resolveInterrupt } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { startStudioServer } from "../server.js";
import { openStudioSqlite } from "../store/sqlite.js";
import { StudioDevStore } from "../store/dev-store.js";
import { langGraphPauses } from "./langgraph-pause.js";
import { interruptsOfRecord } from "./projection.js";

const waitingOf = (value: JsonValue) => ({ kind: "interrupt", value });
const node = (id: string, label: string) => ({ id, kind: "agent", label }) as never;
const metadata = { studioAdapter: "bridge", bridgeFramework: "langgraph" };

function record(value: JsonValue, pause?: JsonValue): WorkflowRunRecord {
  const waiting = waitingOf(value);
  const bridge: JsonObject = { entryId: "graph", state: "native", revision: 0, ...(pause === undefined ? {} : { pause }) };
  return {
    id: "run-1", workflowId: "wf", status: "waiting", updatedAt: "2026-01-01T00:00:00.000Z",
    workflow: { metadata, nodes: [node("check", "Root check"), node("review", "Review"), node("a", "A"), node("b", "B"), node("tools", "Tools")] },
    run: {
      steps: [{ nodeId: "agent", kind: "agent", status: "waiting", superstep: 0, startedAt: "", endedAt: "", input: null, output: { waiting }, waiting }],
      checkpoints: [{ id: "cp", phase: "waiting", superstep: 0, createdAt: "2026-01-01T00:00:00.000Z", completedNodeIds: [], scheduledNodeIds: [],
        matchedEdgeIds: [], nextNodeIds: ["agent"], state: { input: null, steps: [], bridge } }]
    }
  } as unknown as WorkflowRunRecord;
}

const only = (value: JsonValue, pause?: JsonValue) => {
  const rows = interruptsOfRecord(record(value, pause));
  expect(rows).toHaveLength(1);
  return rows[0]!;
};

const BASE_ROW_TOOLS = {
  kind: "breakpoint", nodeId: "tools", label: "Tools", reason: "The graph paused before tools.", input: null,
  breakpoint: { before: ["tools"], after: [], nextNodeIds: ["tools"] }
};

describe("a LangGraph static pause names its subgraph path and every pending node", () => {
  it("S1 a child pause sits on the root node that holds the subgraph and names the child as parent:child", () => {
    const row = only({ breakpoint: "before", node: "check" }, { kind: "breakpoint", breakpoint: "before", node: "check", ns: ["review:t1"], nodes: ["check"] });
    expect(row).toMatchObject({
      kind: "breakpoint", nodeId: "review", label: "Review", childNodeId: "review:check", childLabel: null,
      reason: "The graph paused before review:check.", breakpoint: { before: ["review:check"], after: [], nextNodeIds: ["review:check"] }
    });
  });

  it("S1 a nested child path and a checkpointer=True child segment (a bare name) join with the separator", () => {
    const nested = only({ breakpoint: "before", node: "x" }, { kind: "breakpoint", breakpoint: "before", node: "x", ns: ["review:t1", "inner:t2"], nodes: ["x"] });
    expect(nested).toMatchObject({ nodeId: "review", childNodeId: "review:inner:x", breakpoint: { before: ["review:inner:x"] } });
    const bare = only({ breakpoint: "after", node: "x" }, { kind: "breakpoint", breakpoint: "after", node: "x", ns: ["review"], nodes: ["x"] });
    expect(bare).toMatchObject({ nodeId: "review", childNodeId: "review:x", breakpoint: { before: [], after: ["review:x"], nextNodeIds: [] } });
  });

  it("S2 several root nodes list every pending node; an after pause keeps nextNodeIds empty", () => {
    const before = only({ breakpoint: "before", node: "a" }, { kind: "breakpoint", breakpoint: "before", node: "a", ns: [], nodes: ["a", "b"] });
    expect(before).toMatchObject({ nodeId: "a", label: "A", reason: "The graph paused before a, b.", breakpoint: { before: ["a", "b"], after: [], nextNodeIds: ["a", "b"] } });
    expect(before).not.toHaveProperty("childNodeId");
    const after = only({ breakpoint: "after", node: "a" }, { kind: "breakpoint", breakpoint: "after", node: "a", ns: [], nodes: ["a", "b"] });
    expect(after).toMatchObject({ nodeId: "a", breakpoint: { before: [], after: ["a", "b"], nextNodeIds: [] } });
  });

  it("S2 several nodes inside a child are qualified by the path", () => {
    const row = only({ breakpoint: "before", node: "a" }, { kind: "breakpoint", breakpoint: "before", node: "a", ns: ["review:t1"], nodes: ["a", "b"] });
    expect(row).toMatchObject({ nodeId: "review", childNodeId: "review:a", reason: "The graph paused before review:a, review:b.",
      breakpoint: { before: ["review:a", "review:b"], nextNodeIds: ["review:a", "review:b"] } });
  });

  it("S3 a legacy marker (no ns, no nodes) gives the row of one root node, exactly as before", () => {
    const row = only({ breakpoint: "before", node: "tools" }, { kind: "breakpoint", breakpoint: "before", node: "tools" });
    expect(row).toMatchObject(BASE_ROW_TOOLS);
    expect(row).not.toHaveProperty("childNodeId");
    expect(langGraphPauses({ metadata }, waitingOf({ breakpoint: "before", node: "tools" }), "cp", { kind: "breakpoint", breakpoint: "before", node: "tools" }))
      .toEqual([{ kind: "breakpoint", key: "langgraph:cp", when: "before", node: "tools", path: [], nodes: ["tools"] }]);
  });

  it("S5 an unmarked value-shaped breakpoint gives the row of one root node", () => {
    const row = only({ breakpoint: "before", node: "tools" });
    expect(row).toMatchObject(BASE_ROW_TOOLS);
    expect(row).not.toHaveProperty("childNodeId");
  });

  it("S7 a marked frame from an old process (no fields) gives the root row", () => {
    const row = only({ breakpoint: "after", node: "tools" }, { kind: "breakpoint", breakpoint: "after", node: "tools" });
    expect(row).toMatchObject({ nodeId: "tools", reason: "The graph paused after tools.", breakpoint: { before: [], after: ["tools"], nextNodeIds: [] } });
  });

  it("S8 only a marker that carried nodes marks its breakpoint lists as reported by the process", () => {
    const withNodes = only({ breakpoint: "before", node: "check" }, { kind: "breakpoint", breakpoint: "before", node: "check", ns: [], nodes: ["check"] });
    expect(withNodes.breakpoint).toMatchObject({ before: ["check"], listed: true });
    const legacy = only({ breakpoint: "before", node: "check" }, { kind: "breakpoint", breakpoint: "before", node: "check" });
    expect(legacy.breakpoint).toStrictEqual({ before: ["check"], after: [], nextNodeIds: ["check"] });
    const unmarked = only({ breakpoint: "before", node: "check" });
    expect(unmarked.breakpoint).not.toHaveProperty("listed");
  });

  it("S9 the reason names at most 5 ids and then 'and N more'; the lists stay complete", () => {
    const names = ["a", "b", "c", "d", "e", "f", "g"];
    const row = only({ breakpoint: "before", node: "a" }, { kind: "breakpoint", breakpoint: "before", node: "a", ns: [], nodes: names });
    expect(row.reason).toBe("The graph paused before a, b, c, d, e and 2 more.");
    expect(row.breakpoint).toMatchObject({ before: names, nextNodeIds: names });
    const five = only({ breakpoint: "before", node: "a" }, { kind: "breakpoint", breakpoint: "before", node: "a", ns: [], nodes: names.slice(0, 5) });
    expect(five.reason).toBe("The graph paused before a, b, c, d, e.");
  });

  it("a marker with an invalid ns or nodes is no pause (fail closed)", () => {
    const ok = { kind: "breakpoint", breakpoint: "before", node: "a" };
    for (const bad of [{ ns: "review:t1" }, { ns: [""] }, { ns: [1] }, { ns: [], nodes: [] }, { ns: [], nodes: ["b"] }, { ns: [], nodes: ["a", "a"] },
      { ns: [], nodes: [""] }, { ns: [], nodes: "a" }, { nodes: ["b"] }, { ns: [":x"] }] as JsonObject[]) {
      expect(langGraphPauses({ metadata }, waitingOf({ breakpoint: "before", node: "a" }), "cp", { ...ok, ...bad }), JSON.stringify(bad)).toEqual([]);
    }
  });
});

// The scripted bridge answers a marked frame only when the run asked for pauseMarker (as the Python adapter does).
const graph = {
  id: "graph", label: "Simulated LangGraph", framework: "langgraph", state: "native", streams: [], interrupts: true, requiredEnv: [],
  pauseMarker: "marked-pause-v1"
} as BridgeDescribedEntry;
const FRAMES: Record<string, Record<string, unknown>> = {
  child: { pause: "breakpoint", value: { breakpoint: "before", node: "check" }, ns: ["review:t1"], nodes: ["check"] },
  fanout: { pause: "breakpoint", value: { breakpoint: "before", node: "a" }, ns: [], nodes: ["a", "b"] },
  old: { pause: "breakpoint", value: { breakpoint: "before", node: "tools" } }
};
const sse = (event: string, data: unknown) => new Response(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`, { headers: { "content-type": "text/event-stream" } });

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve() {
  const fixtures = fileURLToPath(new URL("../../../../.omega/langgraph-pause-path", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, ".omega", "bridge");
  await mkdir(dataRoot, { recursive: true });
  const requests: BridgeRunRequest[] = [];
  const bridge = new BridgeClient({ port: 1, token: "simulation-only" }, async (url, init) => {
    if (!url.endsWith("/omega-bridge/v1/runs") || init.method !== "POST") return Response.json({});
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    requests.push(request);
    const frame = typeof request.input === "string" && request.resume === null ? FRAMES[request.input] : undefined;
    return frame !== undefined && request.pauseMarker === true ? sse("interrupt", frame) : sse("final", { output: { resumedWith: request.resume } });
  });
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry: graph, client: bridge, threads: new BridgeThreadStore(dataRoot, graph.id),
    hidden: [], lastLine: () => "" });
  const location = path.join(root, ".omega", "studio.sqlite");
  const devStore = await StudioDevStore.open({ location });
  const server = await startStudioServer({ devStore, project: {
    root, name: "langgraph-pause-path-simulation", source: "manifest", secretValues: [], entries: [
      { id: graph.id, kind: "bridge", label: graph.label, source: { module: "./omega.studio.json#bridge", export: graph.id }, body }
    ]
  } });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const waitingRun = async (input: string) => {
    const thread = await client.createThread({ entryId: graph.id });
    const run = await client.runOnThread(thread.id, { input });
    expect(run.status).toBe("waiting");
    return { run, rows: (await listInterrupts(client, { runId: run.id })).interrupts };
  };
  return { client, requests, waitingRun, location };
}

describe("a LangGraph static pause behind the scripted bridge (real HTTP and SQLite)", () => {
  it("S6 shows a child pause on the root node that holds the subgraph; Continue then succeeds", async () => {
    const { client, requests, waitingRun } = await serve();
    const { run, rows } = await waitingRun("child");
    expect(requests[0]!.pauseMarker).toBe(true);
    expect(rows).toMatchObject([{ kind: "breakpoint", nodeId: "review", childNodeId: "review:check", childLabel: null, decisions: ["continue"],
      reason: "The graph paused before review:check.", breakpoint: { before: ["review:check"], after: [], nextNodeIds: ["review:check"] } }]);
    await resolveInterrupt(client, rows[0]!.id, { decision: "continue" });
    expect((await client.getRun(run.id)).status).toBe("succeeded");
  });

  it("S6 lists every pending node of a root fan-out and Continue runs on", async () => {
    const { client, waitingRun } = await serve();
    const { run, rows } = await waitingRun("fanout");
    expect(rows).toMatchObject([{ kind: "breakpoint", breakpoint: { before: ["a", "b"], after: [], nextNodeIds: ["a", "b"] } }]);
    await resolveInterrupt(client, rows[0]!.id, { decision: "continue" });
    expect((await client.getRun(run.id)).status).toBe("succeeded");
  });

  it("S4 a row stored in the older shape (bare nodeId, one-item lists, no childNodeId) lists, reads and takes Continue unchanged", async () => {
    const { client, waitingRun, location } = await serve();
    const { run, rows } = await waitingRun("old");
    const legacy = { ...rows[0]! } as Record<string, unknown>;
    expect(legacy).toMatchObject({ nodeId: "tools", breakpoint: { before: ["tools"], after: [], nextNodeIds: ["tools"] } });
    const db = await openStudioSqlite(location);
    try {
      const stored = db.prepare("SELECT body_json FROM studio_interrupts WHERE id = ?").get(rows[0]!.id) as { body_json: string };
      const body = JSON.parse(stored.body_json) as Record<string, unknown>;
      expect(body).not.toHaveProperty("childNodeId");
      db.prepare("UPDATE studio_interrupts SET body_json = ? WHERE id = ?").run(JSON.stringify({ ...body, nodeId: "tools", label: null }), rows[0]!.id);
    } finally { db.close(); }
    const after = (await listInterrupts(client, { runId: run.id })).interrupts;
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(rows[0]!.id);
    expect(after[0]!.breakpoint).toEqual({ before: ["tools"], after: [], nextNodeIds: ["tools"] });
    expect(await getInterrupt(client, rows[0]!.id)).toMatchObject({ kind: "breakpoint", status: "pending" });
    await resolveInterrupt(client, rows[0]!.id, { decision: "continue" });
    expect((await client.getRun(run.id)).status).toBe("succeeded");
  });
});
