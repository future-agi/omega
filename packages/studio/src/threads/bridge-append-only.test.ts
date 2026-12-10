// A bridge entry's threads through /studio/v1 (ANY-HARNESS-r2 B.2, P1): append-only, as Omega Agents threads are.
// Rollback (as a run's multitask strategy or a cancel), a rerun on a thread, a session id that is not the thread's,
// another thread's session on a stateless run, a thread copy and a fork are each refused with the reason; deleting the
// thread removes its state file and leaves the marker its process forgets at its next start. The entry runs in this
// process against a scripted omega-bridge/1 answer (no agent process needed): turn 2 of a thread sees turn 1.
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient } from "@omega/studio-protocol";
import {
  BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind, threadFileOf, type BridgeDescribedEntry, type BridgeRunRequest
} from "@omega/studio-adapter-bridge";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioLocalTrace } from "../calls/local-trace.js";
import { admitOnThread, threadsBeingAdmitted } from "./thread-admission.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const ECHO: BridgeDescribedEntry = { id: "echo", label: "Echo", framework: null, state: "replay", streams: ["message"], interrupts: false, requiredEnv: [] };

/** omega-bridge/1 as a process would answer a run: the reply names how many turns of history it was sent. */
function scriptedClient(): BridgeClient {
  return new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    if (url.endsWith("/omega-bridge/v1/runs") && init.method === "POST") {
      const request = JSON.parse(String(init.body)) as BridgeRunRequest;
      const reply = `history ${String(request.history.length)}`;
      return new Response(`event: message\ndata: ${JSON.stringify({ text: reply })}\n\nevent: final\ndata: ${JSON.stringify({ output: reply })}\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return Response.json(init.method === "DELETE" ? { status: "forgotten" } : {});
  });
}

async function serve(entry = ECHO, bridgeClient = scriptedClient()) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "studio-bridge-threads-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataRoot = bridgeDataRoot(root, process.env);
  const value = { omegaBridgeEntry: true as const, entry, client: bridgeClient, threads: new BridgeThreadStore(dataRoot, "echo"), hidden: [], lastLine: () => "" };
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const server = await startStudioServer({ devStore, project: { root, name: "Bridged", source: "manifest", secretValues: [], entries: [
    { id: "echo", kind: "bridge", label: "Echo", source: { module: "./omega.studio.json#bridge", export: "echo" }, body: bridgeEntryKind.load(value) }
  ] } });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  return { client: new StudioClient({ baseUrl: server.url, token: server.token }), dataRoot, devStore, server, threads: value.threads };
}

const NATIVE: BridgeDescribedEntry = { ...ECHO, state: "native", threadCopy: "idle-full-history-v1" };
type CopyCall = { entryId: string; sourceThreadId: string; targetThreadId: string };
function nativeClient(onCopy?: (call: CopyCall) => Promise<Response | void>) {
  const copies: CopyCall[] = [];
  const histories = new Map<string, string[]>();
  const client = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    if (init.method === "DELETE") return Response.json({ status: "forgotten" });
    if (url.endsWith("/copy")) {
      const call = { ...JSON.parse(String(init.body)), sourceThreadId: decodeURIComponent(new URL(url).pathname.split("/").at(-2)!) } as CopyCall;
      copies.push(call);
      const custom = await onCopy?.(call);
      if (custom !== undefined) return custom;
      histories.set(call.targetThreadId, [...(histories.get(call.sourceThreadId) ?? [])]);
      return Response.json({ status: "copied", threadId: call.targetThreadId });
    }
    const run = JSON.parse(String(init.body)) as BridgeRunRequest;
    const before = histories.get(run.threadId!) ?? [];
    const output = `native ${before.length}; first ${before[0] ?? "-"}`;
    histories.set(run.threadId!, [...before, String(run.input)]);
    return new Response(`event: final\ndata: ${JSON.stringify({ output })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  return { client, copies, histories };
}
async function seeded(onCopy?: (call: CopyCall) => Promise<Response | void>) {
  const native = nativeClient(onCopy);
  const serving = await serve(NATIVE, native.client);
  const original = await serving.client.createThread({ entryId: "echo", name: "Original", metadata: { keep: true } });
  const first = await serving.client.runOnThread(original.id, { input: "one" });
  expect(first.status).toBe("succeeded");
  return { ...serving, native, original, first };
}
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

const appendOnly = expect.objectContaining({ status: 409, message: expect.stringContaining("append-only") });

describe("a bridge entry's thread", () => {
  it("keeps its turns: turn 2 is sent turn 1", async () => {
    const { client } = await serve();
    const thread = await client.createThread({ entryId: "echo" });
    expect((await client.runOnThread(thread.id, { input: "one" })).output).toBe("history 0");
    expect((await client.runOnThread(thread.id, { input: "two" })).output).toBe("history 2");
    expect((await client.run({ entry: "echo", input: "stateless" })).output).toBe("history 0");
  });

  it("refuses rollback, a rerun on the thread, a session that is not the thread's, and a copy", async () => {
    const { client } = await serve();
    const thread = await client.createThread({ entryId: "echo" });
    const first = await client.runOnThread(thread.id, { input: "one" });
    expect(first.status).toBe("succeeded");
    await expect(client.runOnThread(thread.id, { input: "x", multitaskStrategy: "rollback" })).rejects.toEqual(appendOnly);
    await expect(client.rerun(first.id)).rejects.toEqual(appendOnly);
    await expect(client.runOnThread(thread.id, { input: "x", sessionId: "another" })).rejects.toEqual(appendOnly);
    await expect(client.run({ entry: "echo", input: "x", sessionId: thread.id })).rejects.toEqual(appendOnly);
    await expect(client.copyThread(thread.id)).rejects.toEqual(appendOnly);
    await expect(client.cancel(first.id, "rollback")).rejects.toEqual(appendOnly);
    const checkpointId = (await client.checkpoints(first.id)).items[0]!.checkpoint.id;
    // Refused by the fork planner itself, before it validates the checkpoint (a 422 would mean it planned first).
    await expect(client.fork(first.id, { checkpointId })).rejects.toEqual(appendOnly);
    await expect(client.previewFork(first.id, { checkpointId })).rejects.toEqual(appendOnly);
    // Nothing above changed the thread: its next turn is still turn 2.
    expect((await client.runOnThread(thread.id, { input: "two" })).output).toBe("history 2");
  });

  it("goes with its state file when the thread is deleted, leaving the marker its process forgets", async () => {
    const { client, dataRoot } = await serve();
    const thread = await client.createThread({ entryId: "echo" });
    await client.runOnThread(thread.id, { input: "one" });
    const file = threadFileOf(dataRoot, "echo", thread.id);
    expect(existsSync(file)).toBe(true);
    await client.deleteThread(thread.id);
    expect(existsSync(file)).toBe(false);
    expect(new BridgeThreadStore(dataRoot, "echo").forgotten()).toEqual([thread.id]);
  });
});

describe("opted-in native bridge copies (scripted transport, real Studio and SQLite)", () => {
  it("R17C-STUDIO-NATIVE-COPY publishes independent native history, mirror, records, lineage and traces", async () => {
    const { client, original, first, native, threads, devStore } = await seeded();
    const result = await client.copyThread(original.id, { name: "Copy" }).then(thread => ({ status: 201, thread }), error => ({ status: error.status, thread: undefined }));
    expect(result.status, "R17C-STUDIO-NATIVE-COPY: advertised idle copy must return 201").toBe(201);
    const copied = result.thread!;
    expect(copied).toMatchObject({ name: "Copy", metadata: { keep: true }, entryId: "echo", runCount: 1 });
    expect(copied.runs[0]).toMatchObject({ relation: "copy", parentRunId: first.id });
    expect(copied.runs[0]!.id).not.toBe(first.id);
    expect(threads.read(copied.id)).toEqual(threads.read(original.id));
    expect((await devStore.runs.get(copied.runs[0]!.id))?.input.sessionId).toBe(copied.id);
    expect(devStore.events.list(copied.runs[0]!.id).length).toBeGreaterThan(0);
    const trace = StudioLocalTrace.forStore(devStore.location);
    const originalTrace = await trace.read(first.id), copiedTrace = await trace.read(copied.runs[0]!.id);
    expect(originalTrace.length).toBeGreaterThan(0);
    expect(copiedTrace.map(event => event.kind)).toEqual(originalTrace.map(event => event.kind));
    expect(native.copies).toEqual([{ entryId: "echo", sourceThreadId: original.id, targetThreadId: copied.id }]);
    const before = await client.getRun(first.id);
    expect((await client.runOnThread(copied.id, { input: "copy turn" })).output).toBe("native 1; first one");
    expect(await client.getRun(first.id)).toEqual(before);
    expect((await client.runOnThread(original.id, { input: "source turn" })).output).toBe("native 1; first one");
    expect(native.histories.get(copied.id)).toEqual(["one", "copy turn"]);
    expect(native.histories.get(original.id)).toEqual(["one", "source turn"]);
    expect(threads.forgotten()).toEqual([]);
  });

  it("R17C-COPY-ADMISSION rereads after admission and excludes starts and deletion until copy publication", async () => {
    const reached = barrier(), finish = barrier();
    const { client, original, native, devStore } = await seeded(async () => { reached.release(); await finish.promise; });
    const held = await admitOnThread(devStore, original.id);
    let settled = false;
    const copying = client.copyThread(original.id).then(value => { settled = true; return value; }, error => { settled = true; return error; });
    let starting: Promise<unknown> | undefined, deleting: Promise<unknown> | undefined;
    try {
      // Allow the HTTP handler to reach its admission await; BASE responds 409 instead.
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(settled, "R17C-COPY-ADMISSION: a held source admission must block copy").toBe(false);
      expect(native.copies).toEqual([]);
      devStore.threads.update(original.id, { name: "Reread after admission" }, new Date().toISOString());
      held();
      expect(await Promise.race([reached.promise.then(() => "native"), copying.then(() => "returned")]), "R17C-COPY-ADMISSION: reach the native barrier").toBe("native");
      expect(threadsBeingAdmitted(devStore)).toBe(1);
      let startDone = false, deleteDone = false;
      starting = client.runOnThread(original.id, { input: "later" }).finally(() => { startDone = true; });
      deleting = client.deleteThread(original.id).finally(() => { deleteDone = true; });
      await new Promise(resolve => setTimeout(resolve, 40));
      expect([startDone, deleteDone]).toEqual([false, false]);
      finish.release();
      const copied = await copying;
      expect(copied.runCount).toBe(1);
      expect(copied.name).toBe("Reread after admission (copy)");
      expect(native.histories.get(copied.id)).toEqual(["one"]);
    } finally {
      held(); finish.release();
      await Promise.allSettled([copying, ...(starting ? [starting] : []), ...(deleting ? [deleting] : [])]);
    }
    expect(threadsBeingAdmitted(devStore)).toBe(0);
  });

  it("R17C-SQL-ROLLBACK leaves no published target and durably compensates only the copied target", async () => {
    const { client, original, native, threads, devStore } = await seeded();
    devStore.sqlite.exec("CREATE TRIGGER refuse_copy BEFORE INSERT ON studio_run_links BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
    await client.copyThread(original.id).catch(() => undefined);
    expect(native.copies, "R17C-SQL-ROLLBACK: native copy must precede the failing transaction").toHaveLength(1);
    const target = native.copies[0]!.targetThreadId;
    expect(devStore.threads.get(target)).toBeUndefined();
    expect(devStore.threads.runsOf(target)).toEqual([]);
    expect(threads.read(target)).toBeUndefined();
    expect(threads.forgotten()).toEqual([target]);
    expect(threads.read(original.id)?.revision).toBe(1);
    expect(threadsBeingAdmitted(devStore)).toBe(0);
  });

  it("R17C-LOST-ACK records target cleanup when dispatch succeeded but the acknowledgement is lost", async () => {
    const { client, original, native, threads, devStore } = await seeded(async () => { throw new Error("disconnected after native copy"); });
    const error = await client.copyThread(original.id).catch(error => error);
    expect(native.copies, "R17C-LOST-ACK: native copy must be dispatched").toHaveLength(1);
    expect(error.status).toBe(409);
    const target = native.copies[0]!.targetThreadId;
    expect(threads.forgotten()).toEqual([target]);
    expect(devStore.threads.get(target)).toBeUndefined();
    expect(threads.read(original.id)?.revision).toBe(1);
  });

  it("R17C-TRACE-ROLLBACK compensates precommit trace failure, not a committed copy", async () => {
    const { client, original, native, threads, devStore } = await seeded();
    const trace = vi.spyOn(StudioLocalTrace.prototype, "copy").mockRejectedValue(new Error("trace failure"));
    await client.copyThread(original.id).catch(() => undefined);
    expect(native.copies, "R17C-TRACE-ROLLBACK: native copy precedes trace failure").toHaveLength(1);
    expect(trace).toHaveBeenCalledOnce();
    const target = native.copies[0]!.targetThreadId;
    expect(devStore.threads.get(target)).toBeUndefined();
    expect(threads.forgotten()).toEqual([target]);
    trace.mockRestore();
    const committed = await seeded();
    const get = committed.devStore.threads.get.bind(committed.devStore.threads);
    const read = vi.spyOn(committed.devStore.threads, "get").mockImplementation(id => {
      if (id !== committed.original.id) throw new Error("postcommit response failure");
      return get(id);
    });
    await committed.client.copyThread(committed.original.id).catch(() => undefined);
    read.mockRestore();
    expect(committed.native.copies).toHaveLength(1);
    const published = committed.native.copies[0]!.targetThreadId;
    expect(get(published)).toBeDefined();
    expect(committed.threads.read(published)?.revision).toBe(1);
    expect(committed.threads.forgotten()).toEqual([]);
  });

  it("GREEN controls: child target-exists and unsupported acknowledgements never schedule cleanup", async () => {
    for (const error of ["thread_copy_target_exists", "thread_copy_unsupported"]) {
      const { client, original, threads } = await seeded(async () => Response.json({ error }, { status: 409 }));
      await expect(client.copyThread(original.id)).rejects.toMatchObject({ status: 409 });
      expect(threads.forgotten()).toEqual([]);
      expect(threads.read(original.id)?.revision).toBe(1);
    }
  });

  it("GREEN controls: resumable native histories remain refused without dispatch", async () => {
    const { client, original, first, native, devStore } = await seeded();
    for (const status of ["running", "queued", "waiting", "paused", "interrupted"]) {
      devStore.sqlite.prepare("UPDATE studio_runs SET status = ? WHERE id = ?").run(status, first.id);
      await expect(client.copyThread(original.id)).rejects.toMatchObject({ status: 409 });
    }
    expect(native.copies).toEqual([]);
  });
});

/** A native entry that also describes root checkpoint history; `history` answers the bridge's history route. */
const REPLAYABLE: BridgeDescribedEntry = { ...NATIVE, checkpointReplay: "idle-root-sdk-v1" };
function historyClient(history: (threadId: string) => Response) {
  const copies: CopyCall[] = [];
  const client = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    if (init.method === "DELETE") return Response.json({ status: "forgotten" });
    if (url.endsWith("/history")) return history(decodeURIComponent(new URL(url).pathname.split("/").at(-2)!));
    if (url.endsWith("/copy")) {
      const call = { ...JSON.parse(String(init.body)), sourceThreadId: decodeURIComponent(new URL(url).pathname.split("/").at(-2)!) } as CopyCall;
      copies.push(call);
      return Response.json({ status: "copied", threadId: call.targetThreadId });
    }
    return new Response(`event: final\ndata: ${JSON.stringify({ output: "x" })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  return { client, copies };
}
const checkpoints = (threadId: string, count: number) => Response.json({ entryId: "echo", threadId, checkpoints: Array.from({ length: count }, (_, index) => (
  { checkpoint_id: `c${String(index)}`, parent_checkpoint_id: null, checkpoint_ns: "", next: [], values: {} })) });

/** A native copy as the REAL child answers it: a source that never ran is a definite 409 thread_copy_source_empty, not a copy. */
const refusesUnknownSource = (holds: ReadonlySet<string> = new Set()) => async (call: CopyCall) =>
  holds.has(call.sourceThreadId) ? undefined : Response.json({ error: "thread_copy_source_empty" }, { status: 409 });

describe("copying a bridge thread that has no runs", () => {
  it("EMPTY-COPY-SOURCE-EMPTY (RED) a run-less thread the real child holds nothing for is published, not refused, and nothing is forgotten", async () => {
    const native = nativeClient(refusesUnknownSource());
    const { client, devStore, threads } = await serve(NATIVE, native.client);
    const original = await client.createThread({ entryId: "echo", name: "Never ran" });
    const copied = await client.copyThread(original.id);
    expect(copied).toMatchObject({ name: "Never ran (copy)", runCount: 0, runs: [] });
    expect(devStore.threads.get(copied.id)).toBeDefined();
    expect(native.copies).toEqual([{ entryId: "echo", sourceThreadId: original.id, targetThreadId: copied.id }]);
    expect(threads.forgotten(), "the child created no target, so none is owed a cleanup").toEqual([]);
  });

  it("EMPTY-COPY-SOURCE-EMPTY-NATIVE-STATE (GREEN control) a source-empty answer for a thread whose history shows native checkpoints is refused", async () => {
    const scripted = new BridgeClient({ port: 1, token: "t" }, async (url, init) => {
      if (init.method === "DELETE") return Response.json({ status: "forgotten" });
      if (url.endsWith("/history")) return checkpoints("x", 1);
      return Response.json({ error: "thread_copy_source_empty" }, { status: 409 });
    });
    const { client } = await serve(REPLAYABLE, scripted);
    const original = await client.createThread({ entryId: "echo" });
    await expect(client.copyThread(original.id)).rejects.toMatchObject({ status: 409, code: "checkpoint_not_forkable" });
    expect((await client.listThreads()).threads.map(thread => thread.id)).toEqual([original.id]);
  });

  it("EMPTY-COPY-PRUNED-NATIVE-MIRROR (RED) an entry with no native copy whose mirror says native state is refused, with no target left", async () => {
    const native = nativeClient();
    const { client, dataRoot, devStore, threads } = await serve({ ...ECHO, state: "native" }, native.client);
    const original = await client.createThread({ entryId: "echo" });
    threads.write(original.id, 0, { state: "native", previous: null, history: [{ role: "user", content: "pruned runs" }] });
    await expect(client.copyThread(original.id)).rejects.toMatchObject({ status: 409, code: "checkpoint_not_forkable" });
    expect((await client.listThreads()).threads.map(thread => thread.id)).toEqual([original.id]);
    expect(devStore.threads.get(original.id)).toBeDefined();
    const mirrors = existsSync(path.join(dataRoot, "echo")) ? readdirSync(path.join(dataRoot, "echo")) : [];
    expect(mirrors.filter(name => name !== path.basename(threadFileOf(dataRoot, "echo", original.id))), "no target mirror").toEqual([]);
  });

  it("EMPTY-COPY-TARGET-EXISTS (GREEN control) the child's target_exists on a run-less unknown-history copy is refused and nothing is published", async () => {
    const native = nativeClient(async () => Response.json({ error: "thread_copy_target_exists" }, { status: 409 }));
    const { client, devStore } = await serve(NATIVE, native.client);
    const original = await client.createThread({ entryId: "echo" });
    await expect(client.copyThread(original.id)).rejects.toMatchObject({ status: 409, code: "checkpoint_not_forkable" });
    expect(native.copies).toHaveLength(1);
    expect((await client.listThreads()).threads.map(thread => thread.id)).toEqual([original.id]);
    expect(devStore.threads.get(original.id)).toBeDefined();
  });

  it("EMPTY-COPY-NATIVE publishes a run-less copy with the same metadata and entry", async () => {
    const native = nativeClient();
    const { client, devStore } = await serve(NATIVE, native.client);
    const original = await client.createThread({ entryId: "echo", name: "Original", metadata: { keep: true } });
    const copied = await client.copyThread(original.id);
    expect(copied).toMatchObject({ name: "Original (copy)", metadata: { keep: true }, entryId: "echo", runCount: 0, runs: [] });
    expect((await client.copyThread(original.id, { name: "Named" })).name).toBe("Named");
    expect(devStore.threads.get(copied.id)).toBeDefined();
    // History cannot be read for this entry, so each copy asks the child (it may hold state no Studio run records).
    const named = (await client.listThreads()).threads.find(thread => thread.name === "Named")!;
    expect(native.copies).toEqual([
      { entryId: "echo", sourceThreadId: original.id, targetThreadId: copied.id },
      { entryId: "echo", sourceThreadId: original.id, targetThreadId: named.id }]);
  });

  it("EMPTY-COPY-NO-NATIVE-COPY publishes a run-less copy for a bridge that cannot copy natively", async () => {
    const { client } = await serve();
    const original = await client.createThread({ entryId: "echo", name: "Plain" });
    expect(await client.copyThread(original.id)).toMatchObject({ name: "Plain (copy)", runCount: 0, runs: [] });
  });

  it("EMPTY-COPY-MIRROR copies the Studio mirror and keeps source and copy independent", async () => {
    const { client, threads } = await serve(NATIVE, nativeClient().client);
    const original = await client.createThread({ entryId: "echo" });
    threads.write(original.id, 0, { state: "replay", previous: null, history: [{ role: "user", content: "hello" }] });
    const copied = await client.copyThread(original.id);
    expect(threads.read(copied.id)).toEqual(threads.read(original.id));
    const before = threads.read(original.id)!.revision;
    threads.write(copied.id, threads.read(copied.id)!.revision, { state: "replay", previous: null, history: [{ role: "user", content: "later" }] });
    expect(threads.read(original.id)!.revision).toBe(before);
    expect(threads.forgotten()).toEqual([]);
  });

  it("EMPTY-COPY-NATIVE-HISTORY copies native state that has no Studio run through the child", async () => {
    const scripted = historyClient(threadId => checkpoints(threadId, 1));
    const { client } = await serve(REPLAYABLE, scripted.client);
    const original = await client.createThread({ entryId: "echo", name: "Seeded" });
    const copied = await client.copyThread(original.id);
    expect(copied).toMatchObject({ runCount: 0, name: "Seeded (copy)" });
    expect(scripted.copies).toEqual([{ entryId: "echo", sourceThreadId: original.id, targetThreadId: copied.id }]);
  });

  it("EMPTY-COPY-HISTORY-ZERO does not call the child to copy when native history has no checkpoint", async () => {
    const scripted = historyClient(threadId => checkpoints(threadId, 0));
    const { client } = await serve(REPLAYABLE, scripted.client);
    const original = await client.createThread({ entryId: "echo" });
    expect(await client.copyThread(original.id)).toMatchObject({ runCount: 0 });
    expect(scripted.copies).toEqual([]);
  });

  it("EMPTY-COPY-BUSY refuses a busy native history and leaves no thread or mirror behind", async () => {
    const serving = await serve(REPLAYABLE, historyClient(() => Response.json({ error: "thread_busy" }, { status: 409 })).client);
    const { client, devStore, threads } = serving;
    const original = await client.createThread({ entryId: "echo" });
    threads.write(original.id, 0, { state: "replay", previous: null, history: [{ role: "user", content: "busy" }] });
    await expect(client.copyThread(original.id)).rejects.toMatchObject({ status: 409, code: "thread_busy" });
    expect((await client.listThreads()).threads.map(thread => thread.id)).toEqual([original.id]);
    expect(devStore.threads.get(original.id)).toBeDefined();
    expect(threads.forgotten()).toEqual([]);
    const { dataRoot } = serving;
    const left = existsSync(path.join(dataRoot, "echo")) ? readdirSync(path.join(dataRoot, "echo")) : [];
    expect(left.filter(name => name !== path.basename(threadFileOf(dataRoot, "echo", original.id))), "no mirror left behind").toEqual([]);
  });

  it("EMPTY-COPY-INVALID (GREEN control, base also refuses) fails closed on an unreadable native history", async () => {
    const scripted = historyClient(() => Response.json({ nonsense: true }));
    const { client, devStore, threads } = await serve(REPLAYABLE, scripted.client);
    const original = await client.createThread({ entryId: "echo" });
    threads.write(original.id, 0, { state: "replay", previous: null, history: [{ role: "user", content: "invalid" }] });
    await expect(client.copyThread(original.id)).rejects.toMatchObject({ status: 409, code: "checkpoint_not_forkable" });
    expect((await client.listThreads()).threads.map(thread => thread.id)).toEqual([original.id]);
    expect(devStore.threads.get(original.id)).toBeDefined();
    expect(scripted.copies).toEqual([]);
    expect(threads.forgotten()).toEqual([]);
  });

  it("EMPTY-COPY-UNSUPPORTED-HISTORY native copy without history replay still copies native state", async () => {
    // NATIVE describes threadCopy but not checkpointReplay: the bridge answers history `unsupported` without asking the child.
    const native = nativeClient();
    const { client, devStore, threads } = await serve(NATIVE, native.client);
    const original = await client.createThread({ entryId: "echo", name: "Seeded" });
    threads.write(original.id, 0, { state: "native", previous: null, history: [{ role: "user", content: "hello" }] });
    const copied = await client.copyThread(original.id);
    expect(native.copies, "the child must be asked to copy: it may hold native checkpoints no Studio run records").toEqual(
      [{ entryId: "echo", sourceThreadId: original.id, targetThreadId: copied.id }]);
    expect(devStore.threads.get(copied.id)).toBeDefined();
    expect(threads.read(copied.id)).toEqual(threads.read(original.id));
  });

  it("EMPTY-COPY-UNSUPPORTED-HISTORY refuses when the child is busy or its acknowledgement is lost, and publishes mirror-only when it has no native copy", async () => {
    for (const [name, answer, code] of [
      ["busy", () => Response.json({ error: "thread_busy" }, { status: 409 }), "thread_busy"],
      ["ambiguous", () => Response.json({ nonsense: true }), "checkpoint_not_forkable"]
    ] as const) {
      const native = nativeClient(async () => answer());
      const { client, devStore, threads } = await serve(NATIVE, native.client);
      const original = await client.createThread({ entryId: "echo" });
      threads.write(original.id, 0, { state: "native", previous: null, history: [{ role: "user", content: name }] });
      await expect(client.copyThread(original.id), name).rejects.toMatchObject({ status: 409, code });
      expect(native.copies, name).toHaveLength(1);
      expect((await client.listThreads()).threads.map(thread => thread.id), name).toEqual([original.id]);
      expect(devStore.threads.get(original.id)).toBeDefined();
      expect(threads.read(native.copies[0]!.targetThreadId), name).toBeUndefined();
      // A lost acknowledgement may have copied natively, so the target is owed a cleanup; a definite busy refusal is not.
      expect(threads.forgotten(), name).toEqual(name === "busy" ? [] : [native.copies[0]!.targetThreadId]);
    }
    const unsupported = nativeClient(async () => Response.json({ error: "thread_copy_unsupported" }, { status: 409 }));
    const { client, threads } = await serve(NATIVE, unsupported.client);
    const original = await client.createThread({ entryId: "echo" });
    threads.write(original.id, 0, { state: "replay", previous: null, history: [{ role: "user", content: "mirror" }] });
    const copied = await client.copyThread(original.id);
    expect(unsupported.copies).toHaveLength(1);
    expect(threads.read(copied.id)).toEqual(threads.read(original.id));
    expect(threads.forgotten()).toEqual([]);
  });

  it("EMPTY-COPY-ROLLBACK-MIRROR a failed publication removes the mirror-only target and records no native cleanup", async () => {
    const { client, dataRoot, devStore, threads } = await serve();
    const original = await client.createThread({ entryId: "echo" });
    threads.write(original.id, 0, { state: "replay", previous: null, history: [{ role: "user", content: "hello" }] });
    const created = devStore.threads.create.bind(devStore.threads);
    let target = "";
    vi.spyOn(devStore.threads, "create").mockImplementation(input => {
      if (input.id === original.id) return created(input);
      target = input.id;
      throw new Error("publication failure");
    });
    await expect(client.copyThread(original.id)).rejects.toMatchObject({ status: 500 });
    expect(target).not.toBe("");
    expect(existsSync(threadFileOf(dataRoot, "echo", target))).toBe(false);
    expect(threads.read(target)).toBeUndefined();
    expect(devStore.threads.get(target)).toBeUndefined();
    expect((await client.listThreads()).threads.map(thread => thread.id)).toEqual([original.id]);
    expect(threads.forgotten(), "no native thread was ever created, so nothing is owed a cleanup").toEqual([]);
    expect(threads.read(original.id)?.revision).toBe(1);
  });

  it("EMPTY-COPY-ROLLBACK-NATIVE a failed publication after a native empty copy forgets exactly the target", async () => {
    const scripted = historyClient(threadId => checkpoints(threadId, 1));
    const { client, dataRoot, devStore, threads } = await serve(REPLAYABLE, scripted.client);
    const original = await client.createThread({ entryId: "echo" });
    threads.write(original.id, 0, { state: "replay", previous: null, history: [{ role: "user", content: "hello" }] });
    const created = devStore.threads.create.bind(devStore.threads);
    vi.spyOn(devStore.threads, "create").mockImplementation(input => {
      if (input.id === original.id) return created(input);
      throw new Error("publication failure");
    });
    await expect(client.copyThread(original.id)).rejects.toMatchObject({ status: 500 });
    expect(scripted.copies).toHaveLength(1);
    const target = scripted.copies[0]!.targetThreadId;
    expect(existsSync(threadFileOf(dataRoot, "echo", target))).toBe(false);
    expect(devStore.threads.get(target)).toBeUndefined();
    expect((await client.listThreads()).threads.map(thread => thread.id)).toEqual([original.id]);
    expect(threads.forgotten()).toEqual([target]);
    expect(threads.read(original.id)?.revision).toBe(1);
  });

  it("EMPTY-COPY-REGRESSION a bridge thread with runs and no native copy stays append-only", async () => {
    const { client } = await serve();
    const original = await client.createThread({ entryId: "echo" });
    await client.runOnThread(original.id, { input: "one" });
    await expect(client.copyThread(original.id)).rejects.toEqual(appendOnly);
  });
});
