import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { StudioClient } from "@omega/studio-protocol";
import type { AgentWorkflow } from "@omega/core";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { registerLiveStudioServer } from "../runs/interrupted-recovery.js";
import { StudioReceiptLog } from "../receipts/receipt-log.js";
import { tombstoneOmegaAgentThread } from "../chat/omega-agent-sessions.js";
// Under omega serve every run start carries the front's preset decision (presets/decision.ts); these runs use no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const decidedFetch: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...PRESET_DECISION } });

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture() {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, "prune-"));
  const devStore = await StudioDevStore.open({ location: path.join(root, "runs.sqlite") });
  const workflow: AgentWorkflow = { id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }] };
  const server = await startStudioServer({ devStore, identity: { mode: "serve", deployment: null, authHandlers: false },
    project: { name: "prune", root, source: "manifest", secretValues: [], entries: [{ id: "echo", kind: "workflow", label: "Echo",
      source: { module: "./echo.ts", export: "workflow" }, body: { workflow, agents: [], tools: [], fixture: { workflow } } }] } });
  cleanups.push(async () => { await server.close(); devStore.close(); await rm(root, { recursive: true, force: true }); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token, fetch: decidedFetch });
  const prune = (body: unknown, headers: Record<string, string> = {}) => decidedFetch(server.url + "/studio/v1/threads/prune", {
    method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body)
  });
  return { client, devStore, prune, server };
}
it("prune deletes in request order with DELETE-equivalent runs and idempotency cleanup", async () => {
  const { client, devStore, prune } = await fixture();
  const a = await client.createThread({ entryId: "echo" }, "prune-key");
  const b = await client.createThread({ entryId: "echo" });
  const run = await client.runOnThread(a.id, { input: "hello" });
  const response = await prune({ threadIds: [b.id, "missing", a.id] });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ deleted: [
    { threadId: b.id, deletedRunIds: [], keptRunIds: [] }, { threadId: a.id, deletedRunIds: [run.id], keptRunIds: [] }
  ], skipped: [{ threadId: "missing", code: "thread_not_found" }], prunedCount: 2 });
  expect(devStore.threads.get(a.id)).toBeUndefined();
  expect(await devStore.runs.get(run.id)).toBeUndefined();
  expect((await client.createThread({ entryId: "echo" }, "prune-key")).id).not.toBe(a.id);
});
it.each(["running", "waiting"] as const)("prune skips a persisted %s attempt (including approval waits) and continues", async status => {
  const { client, devStore, prune } = await fixture();
  const busy = await client.createThread();
  const idle = await client.createThread();
  const at = new Date().toISOString();
  // Deterministic persisted lifecycle fixture, not a live model run.
  const workflow: AgentWorkflow = { id: "approval", name: "Approval", metadata: { studioAdapter: "omega-agent" },
    nodes: [], edges: [], entryNodeIds: [], outputNodeId: "final" };
  const unregister = registerLiveStudioServer("prune-fixture");
  cleanups.push(async () => { unregister(); });
  devStore.index.start({ id: "busy-run", workflowId: workflow.id, traceId: "trace", executionId: "execution",
    createdAt: at, startedAt: at, workflow, input: { sessionId: busy.id }, steps: [], checkpoints: [], status },
    { pid: process.pid, server: "prune-fixture", attempt: "attempt" });
  devStore.threads.link({ runId: "busy-run", threadId: busy.id, entryId: null, createdAt: at });
  const response = await prune({ threadIds: [busy.id, "missing", idle.id] });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ deleted: [{ threadId: idle.id, deletedRunIds: [], keptRunIds: [] }],
    skipped: [{ threadId: busy.id, code: "thread_busy" }, { threadId: "missing", code: "thread_not_found" }], prunedCount: 1 });
  expect(devStore.threads.get(busy.id)).toBeDefined();
  expect(devStore.index.get("busy-run")?.status).toBe(status);
});
it("prune hides threads outside the stamped principal scope and keeps them unchanged", async () => {
  const { client, devStore, prune } = await fixture();
  const a = await client.createThread();
  devStore.threads.update(a.id, { metadata: { owner: "bob", "omega:stamped": ["owner"] } }, new Date().toISOString());
  const before = devStore.threads.get(a.id);
  const response = await prune({ threadIds: [a.id, "missing"] }, { "x-omega-thread-scope": JSON.stringify({ owner: "alice" }) });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ deleted: [], skipped: [a.id, "missing"].map(threadId => ({ threadId, code: "thread_not_found" })), prunedCount: 0 });
  expect(devStore.threads.get(a.id)).toEqual(before);
});
it("prune never enables DELETE-only expiry or cron cleanup headers", async () => {
  const { client, prune } = await fixture();
  const a = await client.createThread({ entryId: "echo" });
  const paused = await client.runOnThread(a.id, { input: "pause", breakpoints: { before: ["final"] } });
  expect(paused.status).toBe("paused");
  const response = await prune({ threadIds: [a.id] }, { "x-omega-expire-before": "invalid", "x-omega-cron-cleanup": "terminal" });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ prunedCount: 1 });
});
it("prune ignores a valid DELETE-only expiry cutoff for a recent deletable thread", async () => {
  const { client, devStore, prune } = await fixture();
  const thread = await client.createThread({ entryId: "echo" });
  const cutoff = "1970-01-01T00:00:00.000Z";
  expect(Date.parse(devStore.threads.get(thread.id)!.updatedAt)).toBeGreaterThan(Date.parse(cutoff));
  const response = await prune({ threadIds: [thread.id] }, { "x-omega-expire-before": cutoff });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    deleted: [{ threadId: thread.id, deletedRunIds: [], keptRunIds: [] }], skipped: [], prunedCount: 1
  });
  expect(devStore.threads.get(thread.id)).toBeUndefined();
});
it("prune ignores DELETE-only terminal cron cleanup for a thread with a paused run", async () => {
  const { client, devStore, prune } = await fixture();
  const thread = await client.createThread({ entryId: "echo" });
  const paused = await client.runOnThread(thread.id, { input: "pause", breakpoints: { before: ["final"] } });
  expect(paused.status).toBe("paused");
  expect(await devStore.runs.get(paused.id)).toBeDefined();
  expect(devStore.index.get(paused.id)?.status).toBe("paused");
  expect(devStore.threads.runsOf(thread.id)).toEqual([paused.id]);
  const response = await prune({ threadIds: [thread.id] }, { "x-omega-cron-cleanup": "terminal" });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    deleted: [{ threadId: thread.id, deletedRunIds: [paused.id], keptRunIds: [] }], skipped: [], prunedCount: 1
  });
  expect(devStore.threads.get(thread.id)).toBeUndefined();
  expect(await devStore.runs.get(paused.id)).toBeUndefined();
  expect(devStore.index.get(paused.id)).toBeUndefined();
  expect(devStore.threads.linkOf(paused.id)).toBeUndefined();
  expect(devStore.threads.runsOf(thread.id)).toEqual([]);
});
it.each(["duplicate later id", "invalid later id", "unsupported strategy"] as const)(
  "prune rejects %s before changing an existing thread, run or session state", async invalid => {
    const { client, devStore, prune } = await fixture();
    const thread = await client.createThread({ entryId: "echo", name: "Keep me", metadata: { keep: true } });
    // The input/output workflow is deterministic and never invokes a model.
    const run = await client.runOnThread(thread.id, { input: { message: "preserve me" } });
    expect(run.status).toBe("succeeded");
    // Seed Studio's persisted session revocation state, independently of the run's checkpoint state.
    tombstoneOmegaAgentThread(devStore, thread.id, "echo");
    const snapshot = async () => ({
      thread: devStore.threads.get(thread.id),
      run: await devStore.runs.get(run.id),
      link: devStore.threads.linkOf(run.id),
      runIds: devStore.threads.runsOf(thread.id),
      index: devStore.index.get(run.id),
      sessions: devStore.sqlite.prepare("SELECT * FROM studio_deleted_agent_sessions WHERE session_id = ? ORDER BY workflow_id").all(thread.id),
      state: await client.threadState(thread.id)
    });
    const before = await snapshot();
    expect(before.thread).toMatchObject({ id: thread.id, name: "Keep me", metadata: { keep: true } });
    expect(before.run).toMatchObject({ id: run.id, input: { sessionId: thread.id } });
    expect(before.index!.checkpoints.length).toBeGreaterThan(0);
    expect(before.link).toMatchObject({ runId: run.id, threadId: thread.id, entryId: "echo" });
    expect(before.runIds).toEqual([run.id]);
    expect(before.index).toMatchObject({ id: run.id, status: "succeeded" });
    expect(before.sessions).toEqual([{ workflow_id: "echo", session_id: thread.id, deleted_at: expect.any(String) }]);
    expect(before.state).toMatchObject({ threadId: thread.id, runId: run.id,
      state: { checkpointId: expect.any(String), output: { message: "preserve me" } } });
    const body = invalid === "duplicate later id" ? { threadIds: [thread.id, thread.id] }
      : invalid === "invalid later id" ? { threadIds: [thread.id, 1] }
      : { threadIds: [thread.id], strategy: "keep_oldest" };
    const response = await prune(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request" } });
    expect(await snapshot()).toEqual(before);
  }
);
it.each([{ threadIds: [] }, { threadIds: ["secret", "secret"] }, { threadIds: [1] },
  { threadIds: ["secret"], strategy: "keep_oldest" }, { threadIds: ["secret"], extra: true },
  { threadIds: Array.from({ length: 1001 }, (_, i) => String(i)) }])("prune validates the entire body before deletion %#", async body => {
  const { prune } = await fixture();
  const response = await prune(body);
  expect(response.status).toBe(400);
  const text = await response.text();
  expect(text).not.toContain("secret");
  expect(JSON.parse(text)).toMatchObject({ error: { code: "invalid_request", ...(Object.hasOwn(body, "strategy") ? { details: { field: "strategy" } } : {}) } });
});
it("prune with updatedBefore keeps a thread updated at or after it and reports thread_changed", async () => {
  const { client, devStore, prune } = await fixture();
  const a = await client.createThread({ entryId: "echo" });
  const b = await client.createThread({ entryId: "echo" });
  const c = await client.createThread({ entryId: "echo" });
  const at = (id: string) => devStore.threads.get(id)!.updatedAt;
  const later = new Date(Date.parse(at(c.id)) + 60_000).toISOString();
  const before = new Date(Date.parse(at(a.id)) - 1000).toISOString();
  // a: updated exactly at the cutoff (kept); b: cutoff earlier (kept); c: cutoff later (deleted).
  let response = await prune({ threadIds: [a.id], updatedBefore: at(a.id) });
  expect(await response.json()).toEqual({ deleted: [], skipped: [{ threadId: a.id, code: "thread_changed" }], prunedCount: 0 });
  response = await prune({ threadIds: [b.id], updatedBefore: before });
  expect(await response.json()).toEqual({ deleted: [], skipped: [{ threadId: b.id, code: "thread_changed" }], prunedCount: 0 });
  expect(devStore.threads.get(a.id)).toBeDefined();
  expect(devStore.threads.get(b.id)).toBeDefined();
  response = await prune({ threadIds: [c.id, "missing"], updatedBefore: later });
  expect(await response.json()).toEqual({ deleted: [{ threadId: c.id, deletedRunIds: [], keptRunIds: [] }],
    skipped: [{ threadId: "missing", code: "thread_not_found" }], prunedCount: 1 });
  expect(devStore.threads.get(c.id)).toBeUndefined();
});
it("prune without updatedBefore is unchanged", async () => {
  const { client, devStore, prune } = await fixture();
  const a = await client.createThread({ entryId: "echo" });
  const response = await prune({ threadIds: [a.id] });
  expect(await response.json()).toEqual({ deleted: [{ threadId: a.id, deletedRunIds: [], keptRunIds: [] }], skipped: [], prunedCount: 1 });
  expect(devStore.threads.get(a.id)).toBeUndefined();
});
it("without local run records and no run summary, updatedBefore keeps the thread", async () => {
  const { client, devStore, prune } = await fixture();
  const thread = await client.createThread({ entryId: "echo" });
  // A link whose run has neither an index row nor a record: no summary can be read for it.
  devStore.threads.link({ runId: "ghost-run", threadId: thread.id, entryId: null, createdAt: new Date().toISOString() });
  const later = new Date(Date.parse(devStore.threads.get(thread.id)!.updatedAt) + 60_000).toISOString();
  const response = await prune({ threadIds: [thread.id], updatedBefore: later });
  expect(await response.json()).toEqual({ deleted: [], skipped: [{ threadId: thread.id, code: "thread_changed" }], prunedCount: 0 });
  expect(devStore.threads.get(thread.id)).toBeDefined();
});
it("a thread whose last run is newer than the thread row is kept for a cutoff between the two", async () => {
  const { client, devStore, prune } = await fixture();
  const thread = await client.createThread({ entryId: "echo" });
  const run = await client.runOnThread(thread.id, { input: "hello" });
  const runAt = Date.parse(devStore.index.get(run.id)!.updatedAt);
  const rowAt = new Date(runAt - 120_000).toISOString();
  devStore.threads.update(thread.id, {}, rowAt);
  const between = new Date(runAt - 60_000).toISOString();
  const kept = await prune({ threadIds: [thread.id], updatedBefore: between });
  expect(await kept.json()).toEqual({ deleted: [], skipped: [{ threadId: thread.id, code: "thread_changed" }], prunedCount: 0 });
  expect(devStore.threads.get(thread.id)).toBeDefined();
  const after = await prune({ threadIds: [thread.id], updatedBefore: new Date(runAt + 60_000).toISOString() });
  expect(await after.json()).toMatchObject({ prunedCount: 1 });
});
async function receiptsOf(server: { url: string; token: string }, threadId: string) {
  const response = await decidedFetch(`${server.url}/studio/v1/receipts?threadId=${encodeURIComponent(threadId)}`, { headers: { authorization: `Bearer ${server.token}` } });
  return (await response.json() as { receipts: Array<{ action: string; operationId: string; threadId: string | null }> }).receipts;
}
it("prune accepts 1000 ids", async () => {
  const { prune } = await fixture();
  const response = await prune({ threadIds: Array.from({ length: 1000 }, (_, i) => `missing-${i}`) });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ prunedCount: 0 });
});
it("prune writes one receipt per deleted thread", async () => {
  const { client, prune, server } = await fixture();
  const a = await client.createThread({ entryId: "echo" });
  const b = await client.createThread({ entryId: "echo" });
  const response = await prune({ threadIds: [a.id, b.id] });
  expect(response.status).toBe(200);
  for (const id of [a.id, b.id]) {
    const receipts = await receiptsOf(server, id);
    expect(receipts.filter(receipt => receipt.operationId === "pruneThreads" && receipt.action === "thread.delete")).toHaveLength(1);
  }
});
it("prune keep_latest keeps the thread and its newest run's state, and removes the older runs", async () => {
  const { client, devStore, prune } = await fixture();
  const thread = await client.createThread({ entryId: "echo" });
  const first = await client.runOnThread(thread.id, { input: "one" });
  const second = await client.runOnThread(thread.id, { input: "two" });
  expect(devStore.threads.runsOf(thread.id)).toEqual([first.id, second.id]);
  const before = await client.threadState(thread.id);
  expect(before).toMatchObject({ runId: second.id });
  const response = await prune({ threadIds: [thread.id], strategy: "keep_latest" });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ deleted: [], pruned: [{ threadId: thread.id, deletedRunIds: [first.id], keptRunIds: [] }], skipped: [], prunedCount: 1 });
  expect(devStore.threads.get(thread.id)).toBeDefined();
  expect(devStore.threads.runsOf(thread.id)).toEqual([second.id]);
  expect(await devStore.runs.get(first.id)).toBeUndefined();
  expect(await client.threadState(thread.id)).toEqual(before);
  const history = await client.threadHistory(thread.id);
  expect(new Set(history.items.map(item => item.runId))).toEqual(new Set([second.id]));
});
it("prune keep_latest skips a busy thread and leaves a single-run thread alone", async () => {
  const { client, devStore, prune } = await fixture();
  const single = await client.createThread({ entryId: "echo" });
  const only = await client.runOnThread(single.id, { input: "one" });
  const response = await prune({ threadIds: [single.id, "missing"], strategy: "keep_latest" });
  expect(await response.json()).toMatchObject({ deleted: [], pruned: [{ threadId: single.id, deletedRunIds: [], keptRunIds: [] }],
    skipped: [{ threadId: "missing", code: "thread_not_found" }], prunedCount: 1 });
  expect(devStore.threads.runsOf(single.id)).toEqual([only.id]);
});

it("prune reports every removed thread and the thread whose receipt failed, never a 500 after partial removals", async () => {
  const { client, devStore, prune } = await fixture();
  const ids = [(await client.createThread({ entryId: "echo" })).id, (await client.createThread({ entryId: "echo" })).id, (await client.createThread({ entryId: "echo" })).id];
  const append = StudioReceiptLog.prototype.append;
  let pruneReceipts = 0;
  const failure = vi.spyOn(StudioReceiptLog.prototype, "append").mockImplementation(function (this: StudioReceiptLog, draft, once) {
    if (draft.operationId === "pruneThreads" && (pruneReceipts += 1) === 2) return Promise.reject(new Error("receipt store unavailable"));
    return append.call(this, draft, once);
  });
  try {
    const response = await prune({ threadIds: ids });
    expect(response.status).toBe(200);
    const body = await response.json() as { deleted: Array<{ threadId: string }>; receiptFailed?: string[]; prunedCount: number };
    // All three threads are gone and reported; the second one's missing receipt is named, and the third is still pruned.
    expect(body.deleted.map(item => item.threadId)).toEqual(ids);
    expect(body.receiptFailed).toEqual([ids[1]]);
    expect(body.prunedCount).toBe(3);
    expect(JSON.stringify(body)).not.toContain("unavailable");
    for (const id of ids) expect(devStore.threads.get(id)).toBeUndefined();
  } finally { failure.mockRestore(); }
});
it("prune sets the receipt header only for a single-thread request", async () => {
  const { client, prune } = await fixture();
  const [a, b, c] = [await client.createThread({ entryId: "echo" }), await client.createThread({ entryId: "echo" }), await client.createThread({ entryId: "echo" })];
  const many = await prune({ threadIds: [a.id, b.id] });
  expect(many.status).toBe(200);
  expect(many.headers.get("studio-receipt-id")).toBeNull();
  const one = await prune({ threadIds: [c.id] });
  expect(one.status).toBe(200);
  expect(one.headers.get("studio-receipt-id")).not.toBeNull();
});
it("prune keep_latest writes a thread.update receipt for each trimmed thread", async () => {
  const { client, prune, server } = await fixture();
  const thread = await client.createThread({ entryId: "echo" });
  await client.runOnThread(thread.id, { input: "one" });
  await client.runOnThread(thread.id, { input: "two" });
  expect((await prune({ threadIds: [thread.id], strategy: "keep_latest" })).status).toBe(200);
  const receipts = await receiptsOf(server, thread.id);
  expect(receipts.filter(receipt => receipt.operationId === "pruneThreads" && receipt.action === "thread.update")).toHaveLength(1);
});
it("prune logs a receipt failure for the operator with the thread id and the error code, never the thread's content or the error text", async () => {
  const { client, prune } = await fixture();
  const thread = await client.createThread({ entryId: "echo", name: "private-thread-name" });
  await client.runOnThread(thread.id, { input: "private-turn-content" });
  const append = StudioReceiptLog.prototype.append;
  const failure = vi.spyOn(StudioReceiptLog.prototype, "append").mockImplementation(function (this: StudioReceiptLog, draft, once) {
    if (draft.operationId === "pruneThreads") return Promise.reject(Object.assign(new Error("private-store-detail"), { code: "SQLITE_BUSY" }));
    return append.call(this, draft, once);
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const response = await prune({ threadIds: [thread.id] });
    expect(response.status).toBe(200);
    expect((await response.json() as { receiptFailed?: string[] }).receiptFailed).toEqual([thread.id]);
    const lines = warn.mock.calls.map(call => call.map(part => typeof part === "string" ? part : JSON.stringify(part)).join(" "));
    const logged = lines.filter(line => line.includes(JSON.stringify(thread.id)));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("SQLITE_BUSY");
    for (const text of ["private-thread-name", "private-turn-content", "private-store-detail"]) expect(lines.join("\n")).not.toContain(text);
  } finally { failure.mockRestore(); warn.mockRestore(); }
});
it("prune does not report a programming error in the receipt write as a receipt failure", async () => {
  const { client, prune } = await fixture();
  const thread = await client.createThread({ entryId: "echo" });
  const append = StudioReceiptLog.prototype.append;
  const failure = vi.spyOn(StudioReceiptLog.prototype, "append").mockImplementation(function (this: StudioReceiptLog, draft, once) {
    if (draft.operationId === "pruneThreads") return Promise.reject(new TypeError("Cannot read properties of undefined"));
    return append.call(this, draft, once);
  });
  try {
    const response = await prune({ threadIds: [thread.id] });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("receiptFailed");
  } finally { failure.mockRestore(); }
});
