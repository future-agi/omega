// Deterministic HTTP/SQLite regressions for the sole review; no live providers.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { agent, createOmega, FileWorkflowRunStore, InMemoryTraceSink } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, withStudioToken, type StudioInterruptEvent } from "@omega/studio-protocol";
import { StudioRunRegistry } from "../active-runs.js";
import { loadChatAgentEntry } from "../chat/agent-kind.js";
import { StudioInterrupts } from "../interrupts/interrupts.js";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { registerLiveStudioServer } from "./interrupted-recovery.js";
import { LegacyStudioRuns } from "./legacy-runs.js";
import * as admission from "../threads/thread-admission.js";
// Under omega serve every run start carries the front's preset decision (presets/decision.ts); these runs use no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const decidedFetch: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...PRESET_DECISION } });

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const runPath = (id: string) => `/studio/v1/runs/${encodeURIComponent(id)}`;
const input = { question: "Which lane?" };
async function fixture(chat = false) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-delete-corrections-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const model = functionModel({ id: "delete-chat-fixture", respond: () => "Local reply" });
  const helper = agent({ id: "helper", name: "Helper", model: model.id, instructions: "Help.", memory: false });
  const app = createOmega({ providers: [model], agents: [helper], trace: new InMemoryTraceSink() });
  const chatProject = { name: "delete-chat", root: dir, source: "manifest" as const, secretValues: [], entries: [{
    id: "helper", kind: "agent", label: "Helper", source: { module: "./helper.ts", export: "helper" },
    body: loadChatAgentEntry(helper, { module: { app }, where: "./helper.ts#helper" })
  }] };
  const store = await StudioDevStore.open({ location: path.join(dir, "runs.sqlite") });
  const legacyFile = new FileWorkflowRunStore(path.join(dir, "legacy.json"));
  const legacyRuns = new LegacyStudioRuns(path.join(dir, "legacy.json"));
  const observe = vi.spyOn(StudioRunRegistry.prototype, "observeRead");
  const sync = vi.spyOn(StudioInterrupts.prototype, "syncRun");
  const server = await startStudioServer({ project: chat ? chatProject : project, devStore: store, legacyRuns,
    identity: { mode: "serve" } });
  cleanups.push(async () => { await server.close(); store.close(); });
  const api = new StudioClient({ baseUrl: server.url, token: server.token, fetch: decidedFetch });
  const call = (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => decidedFetch(server.url + route,
    withStudioToken(server.token, { method, signal: AbortSignal.timeout(5_000), headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  const peer = async () => {
    const peerStore = await StudioDevStore.open({ location: store.location });
    const peerServer = await startStudioServer({ project: chat ? chatProject : project, devStore: peerStore, identity: { mode: "serve" } });
    cleanups.push(async () => { await peerServer.close(); peerStore.close(); });
    return { api: new StudioClient({ baseUrl: peerServer.url, token: peerServer.token, fetch: decidedFetch }),
      deleteRun: (id: string) => decidedFetch(peerServer.url + runPath(id), withStudioToken(peerServer.token, { method: "DELETE" })) };
  };
  return { store, api, call, legacyFile, legacyRuns, observe, sync, peer };
}
async function streamBatch(response: Response, until: string): Promise<string> {
  const reader = response.body!.getReader();
  let text = "";
  try {
    while (!text.includes(until)) {
      const next = await reader.read();
      if (next.done) break;
      text += new TextDecoder().decode(next.value);
    }
    return text;
  } finally { await reader.cancel(); }
}
async function refused(response: Response) {
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: "run_not_deletable", details: { status: expect.any(String) } } });
}

it("refuses deleting ancestry while a native Chat send awaits admission before its row", async () => {
  const f = await fixture(true), thread = await f.api.createThread({ entryId: "helper" });
  const a = await f.api.sendChatMessage(thread.id, { message: "A" });
  const release = await admission.admitOnThread(f.store, thread.id);
  const entering = vi.spyOn(admission, "admitOnThread");
  const pending = f.api.sendChatMessage(thread.id, { message: "B", after: a.id });
  try {
    await vi.waitFor(() => expect(entering).toHaveBeenCalled());
    expect(f.store.threads.runsOf(thread.id)).toEqual([a.id]);
    await refused(await f.call("DELETE", runPath(a.id)));
  } finally { release(); await pending; }
  expect((await f.api.chat(thread.id)).transcript).toHaveLength(4);
});

it("protects pending chat ancestry from a second server sharing the SQLite file", async () => {
  const f = await fixture(true), peer = await f.peer(), thread = await f.api.createThread({ entryId: "helper" });
  const a = await f.api.sendChatMessage(thread.id, { message: "A" });
  const release = await admission.admitOnThread(f.store, thread.id);
  const entering = vi.spyOn(admission, "admitOnThread");
  const pending = f.api.sendChatMessage(thread.id, { message: "B", after: a.id });
  try {
    await vi.waitFor(() => expect(entering).toHaveBeenCalled());
    expect(f.store.threads.runsOf(thread.id)).toEqual([a.id]);
    await refused(await peer.deleteRun(a.id));
    await expect(peer.api.sendChatMessage(thread.id, { message: "C", after: a.id })).rejects.toMatchObject({ status: 409, code: "thread_busy" });
  } finally { release(); await pending; }
  expect((await peer.api.chat(thread.id)).transcript).toHaveLength(4);
});

it("releases failed chat reservations and replaces a simulated gone server's reservation", async () => {
  const f = await fixture(true), thread = await f.api.createThread({ entryId: "helper" });
  const a = await f.api.sendChatMessage(thread.id, { message: "A" });
  await expect(f.api.sendChatMessage(thread.id, { message: "bad", after: "missing" })).rejects.toMatchObject({ status: 404 });
  expect(f.store.sqlite.prepare("SELECT * FROM studio_chat_starts").all()).toEqual([]);
  f.store.sqlite.prepare("INSERT INTO studio_chat_starts (thread_id, pid, server) VALUES (?, ?, ?)")
    .run(thread.id, process.pid, "simulated-closed-server");
  const b = await f.api.sendChatMessage(thread.id, { message: "B", after: a.id });
  expect(f.store.sqlite.prepare("SELECT * FROM studio_chat_starts").all()).toEqual([]);
  f.store.sqlite.prepare("INSERT INTO studio_chat_starts (thread_id, pid, server) VALUES (?, ?, ?)")
    .run(thread.id, process.pid, "simulated-closed-server");
  expect((await f.call("DELETE", runPath(b.id))).status).toBe(200);
});

it.each([
  { chat: { after: "parent" } },
  { message: "ordinary", history: [], chat: { turn: "", after: "parent" } },
  { message: "ordinary", history: [{ role: "system", content: "not chat history" }], chat: { turn: "turn", after: "parent" } }
])("ignores workflow input that resembles ancestry but is not a chat turn (%j)", async shaped => {
  const f = await fixture(), run = await f.api.run({ entry: "router", input });
  const other = await f.api.run({ entry: "router", input });
  const row = f.store.index.get(other.id)!;
  f.store.sqlite.prepare("UPDATE studio_runs SET input_json = ? WHERE id = ?")
    .run(JSON.stringify({ ...row.input, input: { ...shaped, chat: { ...shaped.chat, after: run.id } } }), other.id);
  const list = vi.spyOn(f.store.index, "list");
  expect((await f.call("DELETE", runPath(run.id))).status).toBe(200);
  expect(list).not.toHaveBeenCalled();
  expect(await f.api.getRun(other.id)).toBeDefined();
});

it("keeps a terminal withdrawal synced before deletion replayable with its original sequence", async () => {
  const f = await fixture(), thread = await f.api.createThread({ entryId: "review-gate" });
  const run = await f.api.runOnThread(thread.id, { input });
  const interrupts = f.sync.mock.contexts.at(-1)!;
  const after = interrupts.store.lastEventSeq();
  expect(interrupts.store.forRun(run.id).some(row => row.status === "pending")).toBe(true);
  f.store.sqlite.prepare("UPDATE studio_runs SET status = 'cancelled' WHERE id = ?").run(run.id);
  f.store.sqlite.prepare("UPDATE omega_workflow_runs SET payload_json = json_set(payload_json, '$.run.status', 'cancelled') WHERE id = ?").run(run.id);
  const emitted: number[] = [];
  cleanups.push(interrupts.subscribe((seq, event) => { if (event.kind === "interrupt.withdrawn") emitted.push(seq); }));
  expect((await f.call("DELETE", runPath(run.id))).status).toBe(200);
  expect(emitted).toHaveLength(1);
  const replay = interrupts.store.eventsAfter(after, () => ({ threadId: null, entryId: null }));
  expect(replay).toEqual([expect.objectContaining({ seq: emitted[0], event: expect.objectContaining({
    kind: "interrupt.withdrawn", interrupt: expect.objectContaining({ runId: run.id, threadId: thread.id })
  }) })]);
  const text = await streamBatch(await f.call("GET", "/studio/v1/interrupts/stream", undefined,
    { "last-event-id": String(after) }), "studio.replayed");
  expect(text).toContain("interrupt.withdrawn");
  expect(text).toContain(`id: ${emitted[0]}`);
});

it("checks chat dependencies without hydrating the whole run index", async () => {
  const f = await fixture(), run = await f.api.run({ entry: "router", input });
  const list = vi.spyOn(f.store.index, "list");
  expect((await f.call("DELETE", runPath(run.id))).status).toBe(200);
  expect(list).not.toHaveBeenCalled();
});

it("refuses persisted import provenance even when the legacy source is absent", async () => {
  const f = await fixture(), run = await f.api.run({ entry: "router", input });
  f.store.sqlite.prepare("UPDATE omega_workflow_runs SET payload_json = json_set(payload_json, '$.metadata.importedFrom', 'legacy-studio-runs-json') WHERE id = ?").run(run.id);
  await refused(await f.call("DELETE", runPath(run.id)));
});

it("keeps deletion receipts visible only through the surviving stamped thread", async () => {
  const f = await fixture();
  const thread = await (await f.call("POST", "/studio/v1/threads", { entryId: "router" },
    { "x-omega-thread-stamp": JSON.stringify({ owner: "alice" }) })).json() as { id: string };
  const run = await f.api.runOnThread(thread.id, { input });
  const deleted = await f.call("DELETE", runPath(run.id));
  expect(deleted.status).toBe(200);
  for (const owner of ["alice", "bob"]) {
    const result = await (await f.call("GET", `/studio/v1/receipts?runId=${run.id}`, undefined,
      { "x-omega-thread-scope": JSON.stringify({ owner }) })).json() as { receipts: Array<{ id: string }> };
    expect(result.receipts.some(r => r.id === deleted.headers.get("studio-receipt-id"))).toBe(owner === "alice");
  }
});

it("replays withdrawal after deletion with scope checked against the current thread stamp", async () => {
  const f = await fixture();
  const thread = await (await f.call("POST", "/studio/v1/threads", { entryId: "review-gate" },
    { "x-omega-thread-stamp": JSON.stringify({ owner: "alice" }) })).json() as { id: string };
  const run = await f.api.runOnThread(thread.id, { input });
  const interrupts = f.sync.mock.contexts.at(-1)!;
  const after = interrupts.store.lastEventSeq();
  const headers = { "x-omega-thread-scope": JSON.stringify({ owner: "alice" }), "last-event-id": String(after) };
  const live = await f.call("GET", "/studio/v1/interrupts/stream", undefined, headers);
  const liveText = streamBatch(live, "interrupt.withdrawn").catch(() => "stream timed out");
  f.store.sqlite.prepare("UPDATE studio_runs SET status = 'interrupted' WHERE id = ?").run(run.id);
  expect((await f.call("DELETE", runPath(run.id))).status).toBe(200);
  const replay = interrupts.store.eventsAfter(after, () => ({ threadId: null, entryId: null }));
  expect(replay).toEqual([expect.objectContaining({ event: expect.objectContaining({ kind: "interrupt.withdrawn",
    interrupt: expect.objectContaining({ threadId: thread.id }) }) })]);
  expect(await liveText).toContain("interrupt.withdrawn");
  for (const owner of ["alice", "bob"]) {
    const text = await streamBatch(await f.call("GET", "/studio/v1/interrupts/stream", undefined,
      { ...headers, "x-omega-thread-scope": JSON.stringify({ owner }) }), "studio.replayed");
    expect(text.includes("interrupt.withdrawn")).toBe(owner === "alice");
  }
  f.store.sqlite.prepare("UPDATE studio_threads SET metadata_json = ? WHERE id = ?")
    .run(JSON.stringify({ owner: "bob", "omega:stamped": ["owner"] }), thread.id);
  for (const owner of ["alice", "bob"]) {
    const text = await streamBatch(await f.call("GET", "/studio/v1/interrupts/stream", undefined,
      { ...headers, "x-omega-thread-scope": JSON.stringify({ owner }) }), "studio.replayed");
    expect(text.includes("interrupt.withdrawn")).toBe(owner === "bob");
  }
}, 10_000);

it("refuses an interior chat reply without truncating ancestry; a leaf can still be deleted", async () => {
  const f = await fixture(true), thread = await f.api.createThread({ entryId: "helper" });
  const a = await f.api.sendChatMessage(thread.id, { message: "A" });
  const b = await f.api.sendChatMessage(thread.id, { message: "B" });
  const c = await f.api.sendChatMessage(thread.id, { message: "C" });
  expect(f.store.index.get(c.id)?.input.input).toMatchObject({ chat: { after: b.id } });
  const before = await f.api.chat(thread.id);
  await refused(await f.call("DELETE", runPath(b.id)));
  expect((await f.api.chat(thread.id)).transcript).toEqual(before.transcript);
  expect((await f.call("DELETE", runPath(c.id))).status).toBe(200);
  expect(f.store.threads.runsOf(thread.id)).toEqual([a.id, b.id]);
  expect((await f.api.chat(thread.id)).transcript).toHaveLength(4);
}, 30_000);

it.each(["omega-agent", "bridge"])("refuses stored %s append-only session turns", async adapter => {
  const f = await fixture(), run = await f.api.run({ entry: "router", input });
  const row = f.store.index.get(run.id)!;
  // Simulate the persisted adapter identity; no external harness/process is invoked.
  f.store.sqlite.prepare("UPDATE studio_runs SET workflow_json = ? WHERE id = ?")
    .run(JSON.stringify({ ...row.workflow, metadata: { studioAdapter: adapter } }), run.id);
  await refused(await f.call("DELETE", runPath(run.id)));
  expect(await f.store.runs.get(run.id)).toBeDefined();
  expect(f.store.index.get(run.id)).toBeDefined();
});

it("refuses an imported and continued legacy run rather than resurrecting the original file", async () => {
  const f = await fixture();
  const paused = await f.api.run({ entry: "router", input, breakpoints: { before: ["route"] } });
  const record = (await f.store.runs.get(paused.id))!;
  await f.legacyFile.save({ workflow: record.workflow, input: record.input, run: record.run,
    streamEvents: record.streamEvents, createdAt: record.createdAt });
  f.store.deleteRuns([paused.id]);
  expect((await f.api.getRun(paused.id)).origin).toBe("legacy");
  const continued = await f.call("POST", runPath(paused.id) + "/continue", { breakpoints: {} });
  expect(continued.status).toBe(200);
  expect(await continued.json()).toMatchObject({ id: paused.id, status: "succeeded" });
  expect((await f.api.getRun(paused.id)).origin).not.toBe("legacy");
  await refused(await f.call("DELETE", runPath(paused.id)));
  expect(await f.store.runs.get(paused.id)).toBeDefined();
  expect(await f.legacyRuns.get(paused.id)).toBeDefined();
}, 15_000);

it("says of a run in an old run file that Studio only reads that file", async () => {
  const f = await fixture(), run = await f.api.run({ entry: "router", input }), record = (await f.store.runs.get(run.id))!;
  await f.legacyFile.save({ workflow: record.workflow, input: record.input, run: record.run, streamEvents: record.streamEvents, createdAt: record.createdAt });
  f.store.deleteRuns([run.id]);
  const answer = await f.call("DELETE", runPath(run.id));
  expect(answer.status).toBe(409);
  expect(await answer.json()).toMatchObject({ error: { code: "run_not_deletable", message: "This run is in an old run file, which Studio only reads, so Studio can't delete it" } });
  expect(await f.legacyRuns.get(run.id)).toBeDefined();
}, 15_000);

it.each(["interrupted", "cancelled"])("deletes durable %s evidence despite a cached finalization failure", async status => {
  const f = await fixture(), run = await f.api.run({ entry: "router", input });
  await f.api.getRun(run.id);
  const registry = f.observe.mock.contexts.at(-1)!;
  f.store.sqlite.prepare("UPDATE studio_runs SET status = ? WHERE id = ?").run(status, run.id);
  registry.failures.set(run.id, new Error("simulated finalization failure"));
  expect((await f.call("GET", runPath(run.id))).status).toBe(500);
  expect((await f.call("DELETE", runPath(run.id))).status).toBe(200);
  expect(registry.failures.has(run.id)).toBe(false);
  expect((await f.call("GET", runPath(run.id))).status).toBe(404);
});

it("does not let cached failures authorize stale running evidence or fabricate an absent run", async () => {
  const f = await fixture(), run = await f.api.run({ entry: "router", input });
  await f.api.getRun(run.id);
  const registry = f.observe.mock.contexts.at(-1)!;
  registry.failures.set(run.id, new Error("simulated failure"));
  cleanups.push(registerLiveStudioServer("delete-correction-live"));
  f.store.sqlite.prepare("UPDATE studio_runs SET status = 'running', owner_pid = ?, owner_server = ?, owner_attempt = ? WHERE id = ?")
    .run(process.pid, "delete-correction-live", "attempt", run.id);
  await refused(await f.call("DELETE", runPath(run.id)));
  expect(await f.store.runs.get(run.id)).toBeDefined();
  registry.failures.set("missing", new Error("diagnostic without durable evidence"));
  const missing = await f.call("DELETE", runPath("missing"));
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ error: { code: "not_found" } });
});

it.each([false, true])("withdraws pending interrupted rows only after committed deletion (rollback=%s)", async rollback => {
  const f = await fixture(), thread = await f.api.createThread({ entryId: "review-gate" });
  const run = await f.api.runOnThread(thread.id, { input });
  expect(run.status).toBe("waiting");
  const interrupts = f.sync.mock.contexts.at(-1)!;
  expect(interrupts.store.forRun(run.id).some(row => row.status === "pending")).toBe(true);
  f.store.sqlite.prepare("UPDATE studio_runs SET status = 'interrupted' WHERE id = ?").run(run.id);
  const events: StudioInterruptEvent[] = [];
  const stop = interrupts.subscribe((_seq, event) => events.push(event));
  cleanups.push(stop);
  if (rollback) f.store.sqlite.exec("CREATE TRIGGER refuse_run_delete BEFORE DELETE ON studio_runs BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  const response = await f.call("DELETE", runPath(run.id));
  expect(response.status).toBe(rollback ? 500 : 200);
  if (rollback) {
    expect(events).toEqual([]);
    expect(interrupts.store.forRun(run.id).some(row => row.status === "pending")).toBe(true);
  } else {
    expect(events).toEqual([expect.objectContaining({ kind: "interrupt.withdrawn", interrupt: expect.objectContaining({
      runId: run.id, threadId: thread.id, status: "withdrawn"
    }) })]);
    expect(interrupts.store.forRun(run.id)).toEqual([]);
  }
});
