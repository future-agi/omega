// A bridge thread forked into a NEW thread at a chosen checkpoint through POST /studio/v1/threads/{id}/copy {checkpointId}.
// The bridge process is a scripted omega-bridge/1 answer (no child process): its history is a deterministic stand-in, NOT
// LangGraph/Python proof. A fork holds the runs on the checkpoint's ancestry only; the source thread is never written.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunView } from "@omega/studio-protocol";
import { BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const FORKABLE: BridgeDescribedEntry = { id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: false, requiredEnv: [],
  checkpointReplay: "idle-root-sdk-v1", threadFork: "idle-root-checkpoint-v1" };
const COPY_ONLY: BridgeDescribedEntry = { ...FORKABLE, threadFork: undefined, threadCopy: "idle-full-history-v1" };
type CopyCall = { entryId: string; targetThreadId: string; checkpointId?: string; sourceThreadId: string };

/** Each turn commits two native checkpoints, `<thread>-t<turn>-a` and `-b`; a thread's native history is its checkpoint list. */
function scripted(noFork = false) {
  const copies: CopyCall[] = [];
  const native = new Map<string, string[]>();
  const client = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    if (init.method === "DELETE") return Response.json({ status: "forgotten" });
    if (url.endsWith("/copy")) {
      const call = { ...JSON.parse(String(init.body)), sourceThreadId: decodeURIComponent(new URL(url).pathname.split("/").at(-2)!) } as CopyCall;
      copies.push(call);
      const source = native.get(call.sourceThreadId) ?? [];
      if (call.checkpointId === undefined) { native.set(call.targetThreadId, [...source]); return Response.json({ status: "copied", threadId: call.targetThreadId }); }
      const at = source.indexOf(call.checkpointId);
      if (at < 0 || noFork) return Response.json({ error: "checkpoint_not_found" }, { status: 409 });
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

async function serve(entry = FORKABLE, transport = scripted()) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "studio-bridge-fork-copy-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataRoot = bridgeDataRoot(root, process.env);
  const value = { omegaBridgeEntry: true as const, entry, client: transport.client, threads: new BridgeThreadStore(dataRoot, "graph"), hidden: [], lastLine: () => "" };
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const server = await startStudioServer({ devStore, project: { root, name: "Bridged", source: "manifest", secretValues: [], entries: [
    { id: "graph", kind: "bridge", label: "Graph", source: { module: "./omega.studio.json#bridge", export: "graph" }, body: bridgeEntryKind.load(value) }
  ] } });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: "graph" });
  const runs: StudioRunView[] = [];
  for (const input of ["one", "two", "three"]) runs.push(await client.runOnThread(thread.id, { input }));
  for (const run of runs) expect(run.status).toBe("succeeded");
  return { client, devStore, thread, runs, transport };
}
const forkRequest = (checkpointId: string) => ({ checkpointId }) as { name?: string };
const nativeIdOf = (run: StudioRunView, studioId: string) => {
  const found = run.checkpoints.find(checkpoint => checkpoint.id === studioId)!.state.bridge as { sdkCheckpoint: { checkpointId: string } };
  return found.sdkCheckpoint.checkpointId;
};
const sdkCheckpoints = (run: StudioRunView) => run.checkpoints.filter(checkpoint => ((checkpoint.state.bridge as { sdkCheckpoint?: unknown } | undefined)?.sdkCheckpoint) !== undefined);

describe("a bridge thread forked at a checkpoint", () => {
  it("F2-STUDIO-ANCESTRY copies only the runs on the checkpoint's ancestry and leaves the source records unchanged", async () => {
    const { client, devStore, thread, runs, transport } = await serve();
    const middle = runs[1]!;
    const at = sdkCheckpoints(middle)[0]!;
    const before = JSON.stringify(await Promise.all(runs.map(run => devStore.runs.get(run.id))));
    const sourceBefore = JSON.stringify((await client.getThread(thread.id)).runs);
    const forked = await client.copyThread(thread.id, forkRequest(at.id));
    expect(transport.copies).toEqual([{ entryId: "graph", sourceThreadId: thread.id, targetThreadId: forked.id, checkpointId: nativeIdOf(middle, at.id) }]);
    expect(forked.id).not.toBe(thread.id);
    expect(forked.runs.map(run => run.parentRunId)).toEqual([runs[0]!.id, middle.id]);
    expect(forked.runs.map(run => run.relation)).toEqual(["copy", "copy"]);
    expect((await client.getRun(forked.runs.at(-1)!.id)).lineage).toMatchObject({ relation: "copy", parentRunId: middle.id, parentCheckpointId: at.id });
    expect(forked.runs.map(run => run.id)).not.toContain(runs[2]!.id);
    const headCopy = await client.getRun(forked.runs.at(-1)!.id);
    // The copy's last run ends at the chosen checkpoint (a copied run's checkpoint ids are its own).
    expect(headCopy.checkpoints).toHaveLength(middle.checkpoints.findIndex(checkpoint => checkpoint.id === at.id) + 1);
    expect(middle.checkpoints.length).toBeGreaterThan(headCopy.checkpoints.length);
    expect(transport.native.get(forked.id)).toEqual(transport.native.get(thread.id)!.slice(0, 3));
    expect(JSON.stringify(await Promise.all(runs.map(run => devStore.runs.get(run.id))))).toBe(before);
    expect(JSON.stringify((await client.getThread(thread.id)).runs)).toBe(sourceBefore);
    expect((await client.getThread(thread.id)).runs).toHaveLength(3);
  }, 60_000);

  it("F2-STUDIO-FOREIGN refuses another thread's or an unknown checkpoint with no thread created and no bridge call", async () => {
    const { client, thread, runs, transport } = await serve();
    const other = await client.createThread({ entryId: "graph" });
    const foreignRun = await client.runOnThread(other.id, { input: "elsewhere" });
    const foreign = sdkCheckpoints(foreignRun)[0]!;
    const countBefore = (await client.listThreads()).threads.length;
    transport.copies.length = 0;
    for (const checkpointId of [foreign.id, "no-such-checkpoint", nativeIdOf(runs[0]!, sdkCheckpoints(runs[0]!)[0]!.id)]) {
      const error = await client.copyThread(thread.id, forkRequest(checkpointId)).catch(caught => caught);
      expect({ status: error.status, code: error.code }, checkpointId).toEqual({ status: 422, code: "checkpoint_not_found" });
    }
    expect(transport.copies).toEqual([]);
    expect((await client.listThreads()).threads).toHaveLength(countBefore);
  }, 60_000);

  it("F2-NOT-CAPABLE refuses an entry without threadFork as checkpoint_not_forkable and never falls back to a whole copy", async () => {
    const { client, thread, runs, transport } = await serve(COPY_ONLY);
    const countBefore = (await client.listThreads()).threads.length;
    const error = await client.copyThread(thread.id, forkRequest(sdkCheckpoints(runs[1]!)[0]!.id)).catch(caught => caught);
    expect({ status: error.status, code: error.code }).toEqual({ status: 409, code: "checkpoint_not_forkable" });
    expect(transport.copies).toEqual([]);
    expect((await client.listThreads()).threads).toHaveLength(countBefore);
    // The field-less copy of the same thread still works, as before.
    expect((await client.copyThread(thread.id)).runs).toHaveLength(3);
    expect(transport.copies).toHaveLength(1);
    expect(transport.copies[0]).not.toHaveProperty("checkpointId");
  }, 60_000);
});

describe("a forked bridge thread's last run continues from the fork's checkpoint", () => {
  const indexOf = (devStore: StudioDevStore, runId: string) => devStore.runStore.index.get(runId);

  it("F2B-LAST-CHECKPOINT: the forked head run's last checkpoint is the chosen checkpoint", async () => {
    const { client, devStore, thread, runs } = await serve();
    const at = sdkCheckpoints(runs[1]!)[0]!;
    const forked = await client.copyThread(thread.id, forkRequest(at.id));
    const head = forked.runs.at(-1)!;
    const entry = await indexOf(devStore, head.id);
    expect(entry?.lastCheckpointId).toBe(at.id);
    expect(entry?.checkpoints.at(-1)?.id).toBe(at.id);
    expect(entry?.status).toBe("interrupted");
    expect(typeof entry?.interruptedAt).toBe("string");
    const record = await devStore.runs.get(head.id);
    expect(record?.run.checkpoints.at(-1)?.id).toBe(at.id);
    expect(record?.status).toBe("waiting");
    expect((await client.getRun(head.id)).status).toBe("interrupted");
    // The copied earlier runs and the source run keep their settled state.
    expect((await indexOf(devStore, forked.runs[0]!.id))?.status).toBe("succeeded");
    expect((await indexOf(devStore, runs[1]!.id))?.lastCheckpointId).toBe(runs[1]!.checkpoints.at(-1)!.id);
  }, 60_000);

  it("F2B-CONTINUE: Continue on the forked run resumes from the chosen checkpoint, never the source's later one", async () => {
    const { client, thread, runs } = await serve();
    const at = sdkCheckpoints(runs[1]!)[0]!;
    const later = runs[1]!.checkpoints.at(-1)!;
    expect(later.id).not.toBe(at.id);
    const forked = await client.copyThread(thread.id, forkRequest(at.id));
    const head = forked.runs.at(-1)!;
    const stale = await client.continueRun(head.id, { checkpointId: later.id }).catch(caught => caught);
    expect(stale.status).toBe(409);
    expect(String(stale.message)).toContain(`checkpoint ${at.id}`);
    const resumed = await client.continueRun(head.id, { checkpointId: at.id });
    expect(resumed.status).toBe("succeeded");
    expect((await client.getRun(head.id)).checkpoints.some(checkpoint => checkpoint.id === later.id)).toBe(false);
  }, 60_000);

  it("F2B-WHOLE-COPY-UNCHANGED: a whole copy keeps every run's last checkpoint and status exactly", async () => {
    const { client, devStore, thread, runs } = await serve({ ...FORKABLE, threadCopy: "idle-full-history-v1" });
    const copied = await client.copyThread(thread.id);
    expect(copied.runs).toHaveLength(3);
    for (const [index, run] of copied.runs.entries()) {
      const source = await indexOf(devStore, runs[index]!.id);
      const entry = await indexOf(devStore, run.id);
      expect(entry?.lastCheckpointId).toBe(source?.lastCheckpointId);
      expect(entry?.status).toBe(source?.status);
      expect(entry?.interruptedAt).toBe(source?.interruptedAt);
    }
  }, 60_000);
});
