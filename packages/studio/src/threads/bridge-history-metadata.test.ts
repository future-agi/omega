// Thread history on a LangGraph bridge thread filters on native checkpoint metadata as get_state_history does, without
// new exposure: an item's filterable metadata is its native ThreadState metadata (source, step, parents: the bridge
// protocol's allowed keys) over the run's own start metadata, minus server-owned keys. Scripted omega-bridge/1
// transport, real Studio routes and SQLite; NOT real LangGraph execution (the live row is bridge-history-metadata.live.test.ts).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});
const ENTRY: BridgeDescribedEntry = {
  id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true,
  requiredEnv: [], checkpointReplay: "idle-root-sdk-v1", stateEdit: "native-update-only-v1"
};
const frame = (kind: string, data: unknown) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
const sse = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });

type Row = Record<string, unknown> & { checkpoint: { checkpoint_id: string }; metadata: Record<string, unknown> };
type Outcome = "ok" | "busy" | "failure" | "extra-key";

/**
 * Runs on one thread, each recording `perRun` native root checkpoints (the child's history is newest first). The run
 * metadata is `tenants[i]`; native metadata is {source, step, parents} only.
 */
async function serve(options: { perRun?: number; tenants?: readonly string[]; runMetadata?: Record<string, unknown> } = {}) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const perRun = options.perRun ?? 1;
  const tenants = options.tenants ?? ["a", "b", "a"];
  const root = await mkdtemp(path.join(tmpdir(), "studio-bridge-history-metadata-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const rows: Row[] = [];
  const reads: Array<Record<string, unknown>> = [];
  let outcome: Outcome = "ok", head = 0;
  const bridge = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    if (url.endsWith("/history")) {
      const request = JSON.parse(String(init.body)) as { entryId: string; limit: number; snapshot?: true; checkpoint_id?: string; before?: string };
      reads.push(request);
      const threadId = decodeURIComponent(new URL(url).pathname.split("/").at(-2)!);
      if (outcome === "busy") return Response.json({ error: "thread_busy" }, { status: 409 });
      if (outcome === "failure") throw new Error("connection reset");
      const at = request.checkpoint_id !== undefined ? rows.findIndex(row => row.checkpoint.checkpoint_id === request.checkpoint_id)
        : request.before !== undefined ? rows.findIndex(row => row.checkpoint.checkpoint_id === request.before) + 1 : 0;
      const states = at < 0 ? [] : rows.slice(at, at + request.limit)
        .map(row => JSON.parse(JSON.stringify(row).replaceAll("\"thread_id\":\"\"", `"thread_id":${JSON.stringify(threadId)}`)) as Row);
      // A key outside the bridge protocol's allowed metadata makes the whole read invalid (parseThreadStates).
      if (outcome === "extra-key") states.forEach(row => { row.metadata.child_recorded = "secret-ish"; });
      return Response.json({ entryId: request.entryId, threadId, checkpoints: states });
    }
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    let frames = frame("update", { node: "first", data: { event: "graph_update" } });
    for (let index = 0; index < perRun; index += 1) {
      const parent = head === 0 ? null : `sdk-${head}`;
      head += 1;
      rows.unshift({
        values: { count: head }, next: [], checkpoint: { thread_id: "", checkpoint_ns: "", checkpoint_id: `sdk-${head}`, checkpoint_map: null },
        metadata: { source: "loop", step: head, parents: {} }, created_at: "2026-11-19T00:00:00+00:00",
        parent_checkpoint: parent === null ? null : { thread_id: "", checkpoint_ns: "", checkpoint_id: parent, checkpoint_map: null },
        tasks: [], interrupts: []
      });
      if (request.checkpointIdentity) frames += frame("checkpoint", { checkpointId: `sdk-${head}`, next: [] });
    }
    return sse(frames + frame("final", { output: { count: head } }));
  });
  const threads = new BridgeThreadStore(bridgeDataRoot(root, process.env), ENTRY.id);
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry: ENTRY, client: bridge, threads, hidden: [], lastLine: () => "" });
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const described = { id: ENTRY.id, kind: "bridge", label: ENTRY.label, source: { module: "./omega.studio.json#bridge", export: ENTRY.id } };
  const project = { root, name: "Bridge history metadata", source: "manifest" as const, secretValues: [], entries: [{ ...described, body }] };
  const server = await startStudioServer({ devStore, project });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: ENTRY.id });
  for (const [index, tenant] of tenants.entries()) await client.runOnThread(thread.id, { input: { count: index }, metadata: { tenant, ...(options.runMetadata ?? {}) } });
  const historyPath = `/studio/v1/threads/${encodeURIComponent(thread.id)}/history`;
  const get = (query: string) => client.send<Page>("GET", `${historyPath}${query}`);
  const post = (requestBody: unknown) => client.send<Page>("POST", historyPath, requestBody);
  return { get, post, reads, setOutcome: (value: Outcome) => { outcome = value; } };
}
interface Item { checkpoint: { id: string }; metadata?: Record<string, unknown>; native?: { checkpoint: { checkpoint_id: string; checkpoint_ns: string }; metadata: Record<string, unknown> } }
type Page = { items: Item[]; before: string | null };
const q = (filter: object) => `?metadata=${encodeURIComponent(JSON.stringify(filter))}`;
/** The native root checkpoint ids of the items that carry a native row. */
const ids = (page: Page) => page.items.filter(item => item.native !== undefined).map(item => item.native!.checkpoint.checkpoint_id);

describe("bridge thread history filters on native checkpoint metadata, without new exposure", () => {
  it("T45B-BRIDGE-HISTORY-METADATA filters by per-key equality on native source/step/parents over the run's start metadata, on GET and POST", async () => {
    const { get, post } = await serve();
    expect(ids(await get(""))).toEqual(["sdk-3", "sdk-2", "sdk-1"]);
    expect(ids(await get(q({ step: 2 })))).toEqual(["sdk-2"]);
    expect(ids(await get(q({ source: "loop", step: 3 })))).toEqual(["sdk-3"]);
    expect(ids(await post({ metadata: { source: "loop" } }))).toEqual(["sdk-3", "sdk-2", "sdk-1"]);
    // The run's own start metadata is matchable too (native merges the run's config metadata): per run, not per thread.
    expect(ids(await get(q({ tenant: "b" })))).toEqual(["sdk-2"]);
    expect(ids(await post({ metadata: { tenant: "a", step: 1 } }))).toEqual(["sdk-1"]);
    const limited = await post({ metadata: { tenant: "a" }, limit: 1 });
    expect(limited.items).toHaveLength(1);
    expect(limited.before).toBe(limited.items[0]!.checkpoint.id);
    expect(await get(q({ tenant: "c" }))).toMatchObject({ items: [], before: null });
    expect(await get(q({ step: "2" }))).toMatchObject({ items: [], before: null });
  });

  it("T45B-BRIDGE-HISTORY-CHECKPOINT-NS-ID starts at the native root checkpoint id, before before and limit", async () => {
    const { get, post } = await serve();
    expect(ids(await get("?checkpoint=sdk-2"))).toEqual(["sdk-2", "sdk-1"]);
    expect(ids(await post({ checkpoint: { checkpoint_ns: "", checkpoint_id: "sdk-2" } }))).toEqual(["sdk-2", "sdk-1"]);
    expect(ids(await post({ checkpoint: { checkpoint_ns: "", checkpoint_id: "sdk-2" }, limit: 1 }))).toEqual(["sdk-2"]);
    expect(ids(await post({ checkpoint: { checkpoint_id: "sdk-2" }, metadata: { tenant: "a" } }))).toEqual(["sdk-1"]);
    await expect(post({ checkpoint: { checkpoint_id: "no-such-checkpoint" } })).rejects.toMatchObject({ status: 404, code: "checkpoint_not_found" });
    await expect(post({ checkpoint: { checkpoint_ns: "sub", checkpoint_id: "sdk-2" } })).rejects.toMatchObject({ status: 400 });
    // A Studio checkpoint id is not a native one.
    const studioId = (await get("")).items[0]!.checkpoint.id;
    await expect(get(`?checkpoint=${encodeURIComponent(studioId)}`)).rejects.toMatchObject({ status: 404, code: "checkpoint_not_found" });
  });

  it("T45B-BRIDGE-SERVER-OWNED-IGNORED neither shows nor matches a server-owned key, even one the run was started with", async () => {
    const { get, post } = await serve({ runMetadata: { studioInternal: "hidden", "omega:stamped": ["x"], visible: "yes" } });
    for (const item of (await get("")).items) {
      expect(Object.keys(item.metadata!).filter(key => key.startsWith("studio") || key.startsWith("omega:"))).toEqual([]);
    }
    expect(ids(await get(q({ visible: "yes" })))).toEqual(["sdk-3", "sdk-2", "sdk-1"]);
    for (const filter of [{ studioInternal: "hidden" }, { "omega:stamped": ["x"] }, { visible: "yes", studioInternal: "hidden" }]) {
      expect(await get(q(filter))).toMatchObject({ items: [], before: null });
      expect(await post({ metadata: filter })).toMatchObject({ items: [], before: null });
    }
  });

  it("T45B-BRIDGE-HISTORY-OLD-ROWS: a child whose rows carry no native state never matches a native key and is not refused", async () => {
    const { get, post, setOutcome } = await serve();
    setOutcome("extra-key"); // rows the bridge protocol rejects: no row reaches Studio, so no item has native metadata
    expect(await get(q({ source: "loop" }))).toMatchObject({ items: [], before: null });
    expect(await post({ metadata: { step: 1 } })).toMatchObject({ items: [], before: null });
    expect(ids(await get(q({ tenant: "a" })))).toEqual([]);
    expect((await get("")).items.length).toBeGreaterThanOrEqual(3);
  });

  it("T45B-BRIDGE-NO-EXTRA-NATIVE-KEYS: a child-recorded key outside allowed_metadata that is not in the run's start metadata never matches and never appears", async () => {
    const { get, post, setOutcome } = await serve();
    setOutcome("extra-key");
    expect(await get(q({ child_recorded: "secret-ish" }))).toMatchObject({ items: [], before: null });
    expect(await post({ metadata: { child_recorded: "secret-ish" } })).toMatchObject({ items: [], before: null });
    expect(JSON.stringify(await get(""))).not.toContain("secret-ish");
    setOutcome("ok");
    expect(await get(q({ child_recorded: "secret-ish" }))).toMatchObject({ items: [], before: null });
    expect(JSON.stringify(await get(""))).not.toContain("child_recorded");
  });

  it("T45B-BRIDGE-OLDER-THAN-100: an item older than the newest 100 native rows still matches, and a filter is refused rather than cut at the bound", async () => {
    const { get, post, reads } = await serve({ perRun: 60, tenants: ["old", "new"] });
    // 120 native root checkpoints: sdk-1..60 belong to the first run, past the newest 100 rows.
    const old = await post({ metadata: { tenant: "old" }, limit: 200 });
    expect(ids(old).length).toBe(60);
    expect(ids(old).at(-1)).toBe("sdk-1");
    expect(ids(await post({ metadata: { step: 1 } }))).toEqual(["sdk-1"]);
    expect(ids(await get("?checkpoint=sdk-1"))).toEqual(["sdk-1"]);
    expect(reads.filter(read => read.before !== undefined).length).toBeGreaterThan(0); // paged `before`, not one 100-row read
  });

  it("T45B-BRIDGE-FILTER-BOUND: past 2000 native rows a filter gets a fixed 400 naming the bound", async () => {
    const { get } = await serve({ perRun: 1050, tenants: ["a", "b"] });
    await expect(get(q({ step: 1 }))).rejects.toMatchObject({ status: 400, code: "invalid_request", details: { field: "metadata", maxRows: 2000 } });
    expect((await get("")).items.length).toBeGreaterThan(0); // no filter: unchanged
  }, 120_000);

  it("T45B-BRIDGE-FILTER-REFUSALS: a busy child answers 409 thread_busy and an unreachable one 502 run_failed", async () => {
    const { get, setOutcome } = await serve();
    setOutcome("busy");
    await expect(get(q({ step: 1 }))).rejects.toMatchObject({ status: 409, code: "thread_busy" });
    setOutcome("failure");
    await expect(get(q({ step: 1 }))).rejects.toMatchObject({ status: 502, code: "run_failed" });
    expect((await get("")).items.length).toBeGreaterThan(0);
  });
});
