// A bridge thread copy and fork on the Postgres run store, against the SQLite path as a twin. The bridge process is the scripted
// omega-bridge/1 answer of bridge-thread-fork.test.ts (no child process): its history is a deterministic stand-in, NOT
// LangGraph/Python proof.
//   - Route level, Postgres store (needs OMEGA_TEST_POSTGRES_URL; the URL is never printed): a whole copy writes the thread, and
//     a copy at a checkpoint is refused as storage_unavailable (501) with nothing written, as the route does not fork there yet.
//   - Store level: the Postgres run store's own thread copy (StudioForkRecords.copyThread with a `fork`) is called directly, and
//     the SQLite copy path (fork/thread-copy.ts, through its route) answers the same cases. Each test has a schema of its own.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunLineage, type StudioRunView } from "@omega/studio-protocol";
import { BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { openPostgresPool, type PostgresPool } from "../runs/postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const postgres = url !== undefined && url !== "";
/** One deployment's synthetic mask key, as the other run store URL tests use. */
const TEST_MASKS = { key: Buffer.from("7".repeat(64), "hex"), deployment: "test-deployment" };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const FORKABLE: BridgeDescribedEntry = { id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: false, requiredEnv: [],
  checkpointReplay: "idle-root-sdk-v1", threadFork: "idle-root-checkpoint-v1", threadCopy: "idle-full-history-v1" };
type CopyCall = { entryId: string; targetThreadId: string; checkpointId?: string; sourceThreadId: string };

/** Each turn commits two native checkpoints, `<thread>-t<turn>-a` and `-b`; a thread's native history is its checkpoint list. */
function scripted() {
  const copies: CopyCall[] = [];
  const native = new Map<string, string[]>();
  const client = new BridgeClient({ port: 1, token: "scripted-token" }, async (requestUrl, init) => {
    if (init.method === "DELETE") return Response.json({ status: "forgotten" });
    if (requestUrl.endsWith("/copy")) {
      const call = { ...JSON.parse(String(init.body)), sourceThreadId: decodeURIComponent(new URL(requestUrl).pathname.split("/").at(-2)!) } as CopyCall;
      copies.push(call);
      const source = native.get(call.sourceThreadId) ?? [];
      if (call.checkpointId === undefined) { native.set(call.targetThreadId, [...source]); return Response.json({ status: "copied", threadId: call.targetThreadId }); }
      const at = source.indexOf(call.checkpointId);
      if (at < 0) return Response.json({ error: "checkpoint_not_found" }, { status: 409 });
      native.set(call.targetThreadId, source.slice(0, at + 1));
      return Response.json({ status: "copied", threadId: call.targetThreadId });
    }
    const run = JSON.parse(String(init.body)) as BridgeRunRequest;
    const before = native.get(run.threadId!) ?? [];
    const turn = before.length / 2 + 1;
    const ids = [`${run.threadId}-t${turn}-a`, `${run.threadId}-t${turn}-b`];
    native.set(run.threadId!, [...before, ...ids]);
    const frame = (kind: string, data: object) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
    const body = [frame("update", { node: "a", data: { turn } }), frame("checkpoint", { checkpointId: ids[0], next: ["b"] }), frame("update", { node: "b", data: { turn } }),
      frame("checkpoint", { checkpointId: ids[1], next: [] }), frame("final", { output: { turn } })].join("");
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  return { client, copies, native };
}

/** A stored run row, in the columns a fork changes. */
interface Stored { readonly status: string; readonly interrupted_at: string | null; readonly last_checkpoint_id: string | null; readonly checkpoints_json: string }

let serial = 0;
/** A bridge entry served by a Studio server holding three succeeded turns of one thread; its run store is a fresh Postgres schema, or its SQLite file. */
async function serve(store: "postgres" | "sqlite") {
  serial += 1;
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const transport = scripted();
  const root = await mkdtemp(path.join(tmpdir(), "studio-bridge-fork-pg-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataRoot = bridgeDataRoot(root, process.env);
  const value = { omegaBridgeEntry: true as const, entry: FORKABLE, client: transport.client, threads: new BridgeThreadStore(dataRoot, "graph"), hidden: [], lastLine: () => "" };
  const project = { root, name: "Bridged", source: "manifest" as const, secretValues: [], entries: [
    { id: "graph", kind: "bridge" as const, label: "Graph", source: { module: "./omega.studio.json#bridge", export: "graph" }, body: bridgeEntryKind.load(value) }
  ] };
  let pool: PostgresPool | undefined;
  let devStore: StudioDevStore;
  let server: Awaited<ReturnType<typeof startStudioServer>>;
  if (store === "postgres") {
    const schema = `omega_bridge_fork_${String(process.pid)}_${String(serial)}`;
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const external = await openStudioRunStoreUrl(url!, { schema, masks: TEST_MASKS });
    devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite"), runs: external.runs, runStore: external.store });
    try { server = await startStudioServer({ sharedMasks: external.masks!, devStore, project }); }
    catch (error) { devStore.close(); await external.close(); throw error; }
    cleanups.push(async () => { await server.close(); devStore.close(); await external.close(); });
    pool = await openPostgresPool(url!, schema, 2);
    cleanups.push(() => pool!.end());
  } else {
    devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
    server = await startStudioServer({ devStore, project });
    cleanups.push(async () => { await server.close(); devStore.close(); });
  }
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: "graph" });
  const runs: StudioRunView[] = [];
  for (const input of ["one", "two", "three"]) runs.push(await client.runOnThread(thread.id, { input }));
  for (const run of runs) expect(run.status).toBe("succeeded");
  const stored = async (runId: string): Promise<Stored> => {
    const found = pool === undefined ? devStore.sqlite.prepare("SELECT * FROM studio_runs WHERE id = ?").get(runId)
      : (await pool.query("SELECT * FROM studio_runs WHERE id = $1", [runId])).rows[0];
    if (found === undefined) throw new Error(`no studio_runs row for ${runId}`);
    return found as unknown as Stored;
  };
  const tables = ["studio_threads", "studio_runs", "studio_run_links", "studio_run_lineage", "studio_run_events"];
  const counts = async () => JSON.stringify(await Promise.all(tables.map(async table => pool === undefined
    ? Number(devStore.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n) : Number((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n))));
  /** Drops a run's last stored checkpoint (and points its last checkpoint at the one before); the id the run then ends at. */
  const trimToNative = async (runId: string): Promise<string> => {
    const kept = (JSON.parse((await stored(runId)).checkpoints_json) as { id: string }[]).slice(0, -1);
    const json = JSON.stringify(kept), last = kept.at(-1)!.id;
    if (pool === undefined) devStore.sqlite.prepare("UPDATE studio_runs SET checkpoints_json = ?, last_checkpoint_id = ? WHERE id = ?").run(json, last, runId);
    else await pool.query("UPDATE studio_runs SET checkpoints_json = $1, last_checkpoint_id = $2 WHERE id = $3", [json, last, runId]);
    return last;
  };
  return { client, devStore, thread, runs, transport, stored, counts, trimToNative };
}

const sdkCheckpoints = (run: StudioRunView) => run.checkpoints.filter(checkpoint => ((checkpoint.state.bridge as { sdkCheckpoint?: unknown } | undefined)?.sdkCheckpoint) !== undefined);
const checkpointIds = (stored: Stored) => (JSON.parse(stored.checkpoints_json) as { id: string }[]).map(checkpoint => checkpoint.id);

type Served = Awaited<ReturnType<typeof serve>>;
/** A fork of the served thread over the first `keep` runs, ending run `keep - 1` at `checkpointId`: the copied runs' ids, oldest first. */
type Fork = (served: Served, keep: number, checkpointId: string) => Promise<readonly string[]>;

/** The Postgres run store's own thread copy with a `fork`, called as the route would call it: the thread, the kept runs, the renaming. */
const postgresFork: Fork = async ({ devStore, thread, runs }, keep, checkpointId) => {
  const kept = runs.slice(0, keep);
  const threadId = `thread_pgf_${String(serial)}`;
  const ids = new Map<string, string>([[thread.id, threadId], ...kept.map(run => [run.id, `${run.id}_copy`] as [string, string])]);
  const rename = (text: string) => [...ids].reduce((acc, [from, to]) => acc.split(from).join(to), text);
  const at = "2026-11-24T08:00:00.000Z";
  await devStore.forkRecords!.copyThread({
    thread: { id: threadId, entryId: thread.entryId, name: "fork", metadata: {}, createdAt: at, updatedAt: at, model: null },
    originalThreadId: thread.id, runs: kept.map(run => ({ from: run.id, to: ids.get(run.id)! })),
    fork: { runId: kept.at(-1)!.id, checkpointId }, entryId: thread.entryId, at,
    rewrite: rename, rewriteMetadata: metadata => JSON.parse(rename(JSON.stringify(metadata))),
    lineageOf: (runId): StudioRunLineage => ({ relation: "copy", parentRunId: runId, parentCheckpointId: null, parentStep: null, rootRunId: runId, editedNodeIds: [], inheritedNodeIds: [], reason: null, createdAt: at })
  });
  return kept.map(run => ids.get(run.id)!);
};

/** The SQLite copy path, through its route: a copy at a checkpoint keeps the runs on the checkpoint's ancestry. */
const sqliteFork: Fork = async ({ client, thread }, keep, checkpointId) => {
  const forked = await client.copyThread(thread.id, { checkpointId } as { name?: string });
  expect(forked.runs).toHaveLength(keep);
  return forked.runs.map(run => run.id);
};

function forkCases(store: "postgres" | "sqlite", fork: Fork, skip: boolean) {
  describe.skipIf(skip)(`${store} fork at a checkpoint`, () => {
    it(`PGF-ANCESTRY (${store}): only the runs up to the chosen run are stored and the source rows are unchanged`, async () => {
      const served = await serve(store);
      const { runs, stored, counts } = served;
      const at = sdkCheckpoints(runs[1]!)[0]!;
      const before = JSON.stringify(await Promise.all(runs.map(run => stored(run.id))));
      const countsBefore = JSON.parse(await counts()) as number[];
      const copied = await fork(served, 2, at.id);
      expect(copied).toHaveLength(2);
      expect(copied).not.toContain(runs[2]!.id);
      // [threads, runs, links, lineage, events]: one thread and two runs more, nothing of the run past the checkpoint.
      const countsAfter = JSON.parse(await counts()) as number[];
      expect(countsAfter.slice(0, 4).map((n, index) => n - countsBefore[index]!)).toEqual([1, 2, 2, 2]);
      expect(JSON.stringify(await Promise.all(runs.map(run => stored(run.id))))).toBe(before);
      expect(checkpointIds(await stored(copied[0]!))).toHaveLength(runs[0]!.checkpoints.length);
    }, 60_000);

    it(`PGF-LAST-CHECKPOINT (${store}): the forked head run is interrupted at the chosen checkpoint, which ends its checkpoints`, async () => {
      const served = await serve(store);
      const { runs, stored } = served;
      const at = sdkCheckpoints(runs[1]!)[0]!;
      const copied = await fork(served, 2, at.id);
      const head = await stored(copied[1]!);
      expect(head.status).toBe("interrupted");
      expect(typeof head.interrupted_at).toBe("string");
      expect(head.last_checkpoint_id).toBe(at.id);
      expect(checkpointIds(head).at(-1)).toBe(at.id);
      expect(checkpointIds(head).length).toBeLessThan(runs[1]!.checkpoints.length);
      // The copied earlier run keeps its settled state, and so does the source run the head came from.
      expect((await stored(copied[0]!)).status).toBe("succeeded");
      expect((await stored(runs[1]!.id)).last_checkpoint_id).toBe(runs[1]!.checkpoints.at(-1)!.id);
    }, 60_000);

    it(`PGF-FORK-AT-LAST (${store}): a fork at the head run's own last checkpoint keeps its status unchanged`, async () => {
      const served = await serve(store);
      const { runs, stored, trimToNative } = served;
      // The head run ends in Studio's own revision checkpoint, which no native history holds: it is cut off the stored row, so the run's last
      // checkpoint is its last native one.
      const last = await trimToNative(runs[2]!.id);
      expect(sdkCheckpoints(runs[2]!).at(-1)!.id).toBe(last);
      const source = await stored(runs[2]!.id);
      expect(checkpointIds(source).at(-1)).toBe(last);
      const copied = await fork(served, 3, last);
      const head = await stored(copied[2]!);
      expect(head.status).toBe(source.status);
      expect(head.interrupted_at).toBe(source.interrupted_at);
      expect(head.last_checkpoint_id).toBe(source.last_checkpoint_id);
      expect(checkpointIds(head)).toEqual(checkpointIds(source));
    }, 60_000);
  });
}

forkCases("postgres", postgresFork, !postgres);
forkCases("sqlite", sqliteFork, false);

describe.skipIf(!postgres)("a bridge thread copied on a Postgres run store through the route (OMEGA_TEST_POSTGRES_URL)", () => {
  it("PGF-WHOLE-COPY: a copy without checkpointId writes the thread and keeps every run's status, last checkpoint and checkpoints", async () => {
    const { client, thread, runs, stored } = await serve("postgres");
    const copied = await client.copyThread(thread.id);
    expect(copied.runs).toHaveLength(3);
    // A copy's ids are its own: the copy's run and thread ids are read back as the source's before comparing.
    const back = (text: string) => copied.runs.reduce((acc, run, index) => acc.split(run.id).join(runs[index]!.id), text).split(copied.id).join(thread.id);
    for (const [index, run] of copied.runs.entries()) {
      const source = await stored(runs[index]!.id);
      const copy = await stored(run.id);
      expect(copy.status).toBe(source.status);
      expect(copy.interrupted_at).toBe(source.interrupted_at);
      expect(back(String(copy.last_checkpoint_id))).toBe(source.last_checkpoint_id);
      expect(back(copy.checkpoints_json)).toBe(source.checkpoints_json);
    }
  }, 60_000);

  it("PGF-FORK-REFUSED: a copy at a checkpoint is a 501 storage_unavailable with no thread, run, link, lineage or event row written", async () => {
    const { client, thread, runs, transport, counts } = await serve("postgres");
    const before = await counts();
    transport.copies.length = 0;
    const error = await client.copyThread(thread.id, { checkpointId: sdkCheckpoints(runs[1]!)[0]!.id } as { name?: string }).catch(caught => caught);
    expect({ status: error.status, code: error.code }).toEqual({ status: 501, code: "storage_unavailable" });
    expect(transport.copies).toEqual([]);
    expect(await counts()).toBe(before);
    expect((await client.listThreads()).threads).toHaveLength(1);
  }, 60_000);
});
