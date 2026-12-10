// An update_state naming an as_node the graph does not declare, over a scripted omega-bridge/1 transport with real Studio
// routes + SQLite; NOT real LangGraph execution proof (the adapter's own answer is sdks/python/omega_bridge/
// test_langgraph_unknown_state_node.py). The adapter answers code "unknown_state_node" before any write
// (adapters/langgraph.py); Studio keeps 422 invalid_request and names the refusal in details.refusal so the
// LangGraph mount can answer 400 as the reference does. Any other code stays 422 without it.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { StudioClient, StudioProtocolError, type StudioThreadStateUpdate, type StudioThreadStateUpdateResult } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

/** A node name no graph here declares; the scripted bridge refuses it as the adapter does. */
const UNDECLARED = "synthetic-undeclared-node-zq";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});
const ENTRY: BridgeDescribedEntry & { stateEdit: "native-update-only-v1" } = {
  id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true,
  requiredEnv: [], checkpointReplay: "idle-root-sdk-v1", stateEdit: "native-update-only-v1"
};
const frame = (kind: string, data: unknown) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
const sse = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });
type Row = { checkpoint_id: string; parent_checkpoint_id: string | null; checkpoint_ns: string; next: string[]; values: Record<string, unknown> };

/** `ran` first makes one finished run, so the edit takes the thread-with-a-run path; without it the thread is empty. */
async function serve(options: { ran: boolean }) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "studio-unknown-node-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const requests: BridgeRunRequest[] = [];
  const history: Row[] = [];
  let nodesRun = 0;
  const bridge = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    if (url.endsWith("/history")) {
      const request = JSON.parse(String(init.body)) as { entryId: string; limit: number };
      return Response.json({ entryId: request.entryId, threadId: decodeURIComponent(new URL(url).pathname.split("/").at(-2)!), checkpoints: history.slice(0, request.limit) });
    }
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    requests.push(request);
    const fields = request.resume !== null && typeof request.resume === "object" && !Array.isArray(request.resume)
      ? request.resume.__omega_command__ as Record<string, unknown> : undefined;
    if (fields !== undefined) {
      const update = fields.update as Record<string, unknown>;
      if (fields.as_node === "nope" || fields.as_node === UNDECLARED) return sse(frame("error", { message: "Unknown LangGraph state edit node", code: "unknown_state_node" }));
      if (Object.hasOwn(update, "unknown")) return sse(frame("error", { message: "Invalid LangGraph state update, node or checkpoint", code: "invalid_state_update" }));
      history.unshift({ checkpoint_id: `sdk-${String(history.length + 1)}`, parent_checkpoint_id: history[0]?.checkpoint_id ?? null, checkpoint_ns: "", next: ["native_two"], values: update });
      return sse(frame("checkpoint", { checkpointId: history[0]!.checkpoint_id, next: ["native_two"] }) + frame("final", { output: update }));
    }
    nodesRun += 1;
    history.unshift({ checkpoint_id: `sdk-${String(history.length + 1)}`, parent_checkpoint_id: history[0]?.checkpoint_id ?? null, checkpoint_ns: "", next: [], values: { count: nodesRun } });
    return sse(frame("update", { node: "native_one", data: { event: "graph_update" } })
      + (request.checkpointIdentity ? frame("checkpoint", { checkpointId: history[0]!.checkpoint_id, next: [] }) : "") + frame("final", { output: { count: nodesRun } }));
  });
  const threads = new BridgeThreadStore(bridgeDataRoot(root, process.env), ENTRY.id);
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry: ENTRY, client: bridge, threads, hidden: [], lastLine: () => "" });
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const described = { id: ENTRY.id, kind: "bridge", label: ENTRY.label, source: { module: "./omega.studio.json#bridge", export: ENTRY.id } };
  const project = { root, name: "Unknown node", source: "manifest" as const, secretValues: [], entries: [{ ...described, body }] };
  const server = await startStudioServer({ devStore, project });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: ENTRY.id });
  if (options.ran) await client.runOnThread(thread.id, { input: { count: 0 } });
  return { client, thread, requests, threads, history, nodesRun: () => nodesRun, devStore };
}
const write = (client: StudioClient, threadId: string, request: StudioThreadStateUpdate) =>
  client.send<StudioThreadStateUpdateResult>("POST", `/studio/v1/threads/${encodeURIComponent(threadId)}/state`, request);
async function refusal(promise: Promise<unknown>) {
  try { await promise; } catch (error) {
    if (error instanceof StudioProtocolError) return { status: error.status, code: error.code, details: error.details };
    const value = error as { status?: number; code?: string; details?: Record<string, unknown> };
    return { status: value.status ?? -1, code: value.code ?? String(error), details: value.details };
  }
  return { status: 0, code: "resolved", details: undefined };
}

/** Every row of every table in the Studio file as text (blobs as latin1), to find a value anywhere in it. */
function everyRow(devStore: StudioDevStore): string {
  const tables = devStore.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => String(row.name));
  return JSON.stringify(Object.fromEntries(tables.map(table => [table, devStore.sqlite.prepare(`SELECT * FROM "${table}"`).all()])),
    (_, value) => typeof value === "bigint" ? String(value) : value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : value);
}
const countOf = (devStore: StudioDevStore, sql: string) => Number(devStore.sqlite.prepare(sql).get()?.n ?? 0);

describe("update_state with an undeclared as_node (scripted transport)", () => {
  for (const ran of [true, false]) {
    const where = ran ? "a thread with a run" : "an empty thread";
    it(`STUDIO-UNKNOWN-NODE-REFUSAL: ${where} answers 422 invalid_request with details.refusal unknown_state_node`, async () => {
      const { client, thread, requests, threads, history, nodesRun } = await serve({ ran });
      const revision = threads.read(thread.id)?.revision;
      const rows = history.length;
      const failure = await refusal(write(client, thread.id, { values: { count: 1 }, asNode: "nope" }));
      expect(failure.status).toBe(422);
      expect(failure.code).toBe("invalid_request");
      expect(failure.details?.refusal).toBe("unknown_state_node");
      expect(failure.details?.threadId).toBe(thread.id);
      expect(threads.read(thread.id)?.revision).toBe(revision);
      expect(history).toHaveLength(rows);
      expect(nodesRun()).toBe(ran ? 1 : 0);
      expect(requests).toHaveLength(ran ? 2 : 1);
    });

    it(`guard: ${where} keeps an invalid_state_update at 422 without a refusal`, async () => {
      const { client, thread, threads, history, nodesRun } = await serve({ ran });
      const revision = threads.read(thread.id)?.revision;
      const rows = history.length;
      const failure = await refusal(write(client, thread.id, { values: { unknown: 1 }, asNode: "first" }));
      expect(failure.status).toBe(422);
      expect(failure.code).toBe("invalid_request");
      expect(failure.details).not.toHaveProperty("refusal");
      expect(threads.read(thread.id)?.revision).toBe(revision);
      expect(history).toHaveLength(rows);
      expect(nodesRun()).toBe(ran ? 1 : 0);
    });
  }

  // The bridge decides an unknown node after Studio recorded the attempt's run; nothing of the attempt may stay holding the raw name.
  for (const ran of [true, false]) {
    const where = ran ? "a thread with a run" : "an empty thread";
    it(`STATE-UPDATE-UNKNOWN-NODE-NO-RECORD: ${where} keeps no run, link, lineage or receipt holding the raw node name, and no failed run`, async () => {
      const raw = UNDECLARED;
      const { client, thread, threads, devStore } = await serve({ ran });
      const revision = threads.read(thread.id)?.revision;
      const runs = devStore.threads.runsOf(thread.id).length;
      const stored = countOf(devStore, "SELECT COUNT(*) AS n FROM studio_runs");
      const failure = await refusal(write(client, thread.id, { values: { count: 1 }, asNode: raw }));
      expect(failure).toMatchObject({ status: 422, code: "invalid_request", details: { threadId: thread.id, refusal: "unknown_state_node" } });
      expect(JSON.stringify(failure)).not.toContain(raw);
      expect(threads.read(thread.id)?.revision).toBe(revision);
      expect(devStore.threads.runsOf(thread.id)).toHaveLength(runs);
      expect(countOf(devStore, "SELECT COUNT(*) AS n FROM studio_runs")).toBe(stored);
      expect(countOf(devStore, "SELECT COUNT(*) AS n FROM studio_runs WHERE status = 'failed'")).toBe(0);
      expect(countOf(devStore, "SELECT COUNT(*) AS n FROM studio_run_lineage")).toBe(0);
      // studio_runs.input_json, studio_run_lineage.edited_json, links, events, core's records: no row anywhere names the node.
      expect(everyRow(devStore)).not.toContain(raw);
      const listed = await client.threadRuns(thread.id);
      expect(listed.runs.filter(run => run.status === "failed")).toEqual([]);
      expect(listed.runs).toHaveLength(runs);
      expect(JSON.stringify(listed)).not.toContain(raw);
      const receipts = await client.send<{ receipts: Array<{ operationId: string }> }>("GET", "/studio/v1/receipts");
      expect(receipts.receipts.filter(item => item.operationId === "updateThreadState")).toEqual([]);
      expect(JSON.stringify(receipts)).not.toContain(raw);
    });
  }

  it("guard: a declared as_node still records its run, lineage and receipt", async () => {
    const { client, thread, devStore } = await serve({ ran: true });
    const written = await write(client, thread.id, { values: { count: 1 }, asNode: "first" });
    expect(written.plan.editedNodeIds).toEqual(["first"]);
    expect(devStore.threads.runsOf(thread.id)).toHaveLength(2);
    expect(JSON.parse(String(devStore.sqlite.prepare("SELECT edited_json FROM studio_run_lineage WHERE run_id = ?").get(written.run.id)?.edited_json))).toEqual(["first"]);
    const receipts = await client.send<{ receipts: Array<{ operationId: string; runId: string }> }>("GET", "/studio/v1/receipts");
    expect(receipts.receipts.filter(item => item.runId === written.run.id).map(item => item.operationId)).toEqual(["updateThreadState"]);
  });
});
