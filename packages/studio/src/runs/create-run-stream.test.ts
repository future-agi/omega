// Deterministic local workflows, real HTTP/runner/SQLite; no external providers.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteOmegaAuditLogStore } from "@omega/core";
import { StudioReceiptLog } from "../receipts/receipt-log.js";
import { admitOnThread } from "../threads/thread-admission.js";
import { StudioClient, StudioSseParser, type StudioReceiptList, type StudioSseFrame, withStudioToken } from "@omega/studio-protocol";
import { w5Project } from "../../e2e/run-protocol-project.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// Hold the actual durable append, inside ReceiptLog's serialization, not its public method.
function holdReceipt() {
  const entered = deferred(), release = deferred();
  const record = SqliteOmegaAuditLogStore.prototype.record;
  vi.spyOn(SqliteOmegaAuditLogStore.prototype, "record").mockImplementationOnce(async function (this: SqliteOmegaAuditLogStore, ...args) {
    entered.resolve();
    await release.promise;
    return record.apply(this, args);
  });
  cleanups.push(() => release.resolve());
  return { entered: entered.promise, release: release.resolve };
}

function nextResponse(f: Awaited<ReturnType<typeof fixture>>) {
  const seen = deferred<import("node:http").ServerResponse>();
  f.server.server.once("request", (_req, res) => seen.resolve(res));
  return seen.promise;
}

async function disconnectBeforeHeaders(res: import("node:http").ServerResponse, controller: AbortController) {
  expect(res.headersSent).toBe(false);
  const closed = new Promise<void>(resolve => res.once("close", resolve));
  controller.abort();
  await closed;
}


async function fixture(maxRequestBodyBytes = 1_048_576) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "create-run-stream-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => store.close());
  const { project, gate } = w5Project(dir);
  const server = await startStudioServer({ project, devStore: store, maxRequestBodyBytes });
  cleanups.push(async () => { gate.open(); await server.close(); });
  const api = new StudioClient({ baseUrl: server.url, token: server.token });
  const raw = (url: string, body: string, headers: Record<string, string> = {}) => fetch(server.url + url, withStudioToken(server.token, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body, signal: AbortSignal.timeout(15_000)
  }));
  const post = (url: string, body: unknown, headers?: Record<string, string>) => raw(url, JSON.stringify(body), headers);
  const receipts = () => api.send<StudioReceiptList>("GET", "/studio/v1/receipts");
  return { api, server, gate, store, post, raw, receipts };
}

async function frames(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const result: StudioSseFrame[] = [];
  new StudioSseParser(frame => result.push(frame)).push(await response.text());
  expect(result.at(-1)?.event).toBe("studio.end");
  return result;
}
const withoutReplay = (items: StudioSseFrame[]) => items.filter(frame => frame.event !== "studio.replayed");
async function refusal(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(response.headers.get("studio-receipt-id")).toBeNull();
  expect(await response.json()).toMatchObject({ error: { code: expect.any(String), message: expect.any(String) } });
}

for (const scope of ["stateless", "thread"] as const) describe(`${scope} create and stream`, { timeout: 30_000 }, () => {
  async function target(f: Awaited<ReturnType<typeof fixture>>, entryId = "nested") {
    const threadId = scope === "thread" ? (await f.api.createThread({ entryId })).id : null;
    const root = threadId === null ? "/studio/v1/runs/stream" : `/studio/v1/threads/${threadId}/runs/stream`;
    return { root, threadId };
  }

  it.each(["", "?streamMode=values,updates,debug&subgraphs=false"])("completes one request with the same stored event frames as GET %s", async query => {
    const f = await fixture();
    const { root, threadId } = await target(f);
    const response = await f.post(root + query, { entry: "nested", input: { note: "one request" } });
    const actual = await frames(response);
    const end = JSON.parse(actual.at(-1)!.data) as { runId: string; status: string };
    expect(end.status).toBe("succeeded");
    expect(response.headers.get("location")).toBe(`/studio/v1/runs/${end.runId}`);
    const run = await f.api.getRun(end.runId);
    expect(run).toMatchObject({ threadId, status: "succeeded", entryId: "nested" });
    expect((await f.api.listRuns()).runs).toHaveLength(1);
    const separate = await fetch(`${f.server.url}/studio/v1/runs/${end.runId}/stream${query}`, withStudioToken(f.server.token));
    expect(withoutReplay(actual)).toEqual(withoutReplay(await frames(separate)));
    const receipts = (await f.receipts()).receipts.filter(receipt => receipt.action === "run.start");
    expect(receipts).toEqual([expect.objectContaining({ id: response.headers.get("studio-receipt-id"), runId: end.runId,
      operationId: scope === "thread" ? "createThreadRunStream" : "createRunStream" })]);
  });

  it("opens SSE and exposes its receipt before a gated run finishes, then replays one run and receipt", async () => {
    const f = await fixture();
    const { root } = await target(f, "slow");
    const body = { entry: "slow", input: "gated", onDisconnect: "continue", durability: "sync" };
    const headers = { "idempotency-key": `stream-${scope}` };
    const response = await f.post(root, body, headers);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const location = response.headers.get("location")!;
    const id = location.split("/").at(-1)!;
    expect(await f.api.getRun(id)).toMatchObject({ status: "running", policy: { onDisconnect: "continue", durability: "sync" } });
    expect((await f.receipts()).receipts.find(receipt => receipt.runId === id)?.id).toBe(response.headers.get("studio-receipt-id"));
    f.gate.open();
    const initial = await frames(response);
    const replay = await f.post(root, body, { ...headers, "last-event-id": "0" });
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(replay.headers.get("location")).toBe(location);
    expect(replay.headers.get("studio-receipt-id")).toBe(response.headers.get("studio-receipt-id"));
    expect(withoutReplay(await frames(replay))).toEqual(withoutReplay(initial));
    expect((await f.api.listRuns()).runs).toHaveLength(1);
    expect((await f.receipts()).receipts.filter(receipt => receipt.action === "run.start")).toHaveLength(1);
    await refusal(await f.post(root, { ...body, input: "different" }, headers), 422);
    const resumed = await f.post(root, body, { ...headers, "last-event-id": "2" });
    expect(withoutReplay(await frames(resumed))).toEqual(withoutReplay(initial).filter(frame => frame.id === undefined || Number(frame.id) > 2));
    await f.server.deploymentStop.stop({ by: "stream-test", reason: "replay cannot bypass stop" });
    const stoppedReceipts = await f.receipts();
    await refusal(await f.post(root, body, headers), 503);
    expect((await f.api.listRuns()).runs).toHaveLength(1);
    expect(await f.receipts()).toEqual(stoppedReceipts);
  });

  it("streams a delayed queued run without dispatching it and follows its cancellation", async () => {
    const f = await fixture();
    const { root } = await target(f);
    const response = await f.post(root, { entry: "nested", input: "later", afterSeconds: 60, durability: "exit" });
    expect(response.status).toBe(200);
    const id = response.headers.get("location")!.split("/").at(-1)!;
    expect(await f.api.getRun(id)).toMatchObject({ status: "queued", policy: { afterSeconds: 60, durability: "exit" } });
    expect(f.store.events.count(id)).toBe(0);
    await f.api.cancel(id);
    expect(JSON.parse((await frames(response)).at(-1)!.data)).toMatchObject({ runId: id, status: "cancelled" });
  });

  it("counts the POST stream as a follower for onDisconnect cancel", async () => {
    const f = await fixture();
    const { root } = await target(f, "slow");
    const response = await f.post(root + "?streamMode=events", { entry: "slow", input: "disconnect", onDisconnect: "cancel" });
    expect(response.status).toBe(200);
    const id = response.headers.get("location")!.split("/").at(-1)!;
    await response.body!.cancel();
    expect((await f.api.join(id)).status).toBe("cancelled");
  });

  it.each(["", "?streamMode=events"])("cancels a client lost during receipt persistence before SSE %s", async query => {
    const f = await fixture();
    const { root } = await target(f, "slow");
    const held = holdReceipt();
    const controller = new AbortController();
    const response = nextResponse(f);
    const request = fetch(f.server.url + root + query, withStudioToken(f.server.token, {
      method: "POST", body: JSON.stringify({ entry: "slow", input: "gone", onDisconnect: "cancel" }), signal: controller.signal
    })).catch(() => undefined);
    await held.entered;
    const id = (await f.api.listRuns()).runs[0]!.id;
    await disconnectBeforeHeaders(await response, controller);
    held.release();
    await request;
    await expect.poll(() => f.store.index.get(id)?.status, { timeout: 1_000 }).toBe("cancelled");
  });

  it("releases creation admission before observing a delayed stream", async () => {
    const f = await fixture();
    const { root } = await target(f);
    const response = await f.post(root, { entry: "nested", input: "later", afterSeconds: 60 });
    // Inspect the admission invariant directly; never wait for the ten-second drain fallback.
    const leases = (f.server.deploymentStop as unknown as { leases: Map<unknown, unknown> }).leases;
    expect(leases.size).toBe(0);
    await f.server.deploymentStop.stop({ by: "stream-test", cancelInFlight: true });
    expect(JSON.parse((await frames(response)).at(-1)!.data).status).toBe("cancelled");
    expect((await f.receipts()).receipts.find(r => r.action === "deployment.stop")?.detail.leasesRevoked).toBe(0);
  });

  it("waits for the single durable receipt on a concurrent replay", async () => {
    const f = await fixture();
    const { root } = await target(f);
    const held = holdReceipt();
    const body = { entry: "nested", input: "same" }, headers = { "idempotency-key": "concurrent-receipt" };
    const first = f.post(root, body, headers);
    await held.entered;
    const observed = deferred();
    const append = StudioReceiptLog.prototype.append, latest = StudioReceiptLog.prototype.latest;
    vi.spyOn(StudioReceiptLog.prototype, "append").mockImplementation(function (this: StudioReceiptLog, ...args) {
      observed.resolve(); return append.apply(this, args);
    });
    vi.spyOn(StudioReceiptLog.prototype, "latest").mockImplementation(function (this: StudioReceiptLog, ...args) {
      observed.resolve(); return latest.apply(this, args);
    });
    const replay = f.post(root, body, headers);
    await observed.promise; // The replay has reached receipt resolution while the first durable append is held.
    await new Promise(resolve => setImmediate(resolve));
    held.release();
    const [one, two] = await Promise.all([first, replay]);
    expect(two.headers.get("studio-receipt-id")).toBe(one.headers.get("studio-receipt-id"));
    expect(two.headers.get("studio-receipt-id")).not.toBeNull();
    await Promise.all([frames(one), frames(two)]);
    expect((await f.api.listRuns()).runs).toHaveLength(1);
    expect((await f.receipts()).receipts.filter(r => r.action === "run.start")).toHaveLength(1);
  });

  it("repairs a failed start receipt on retry without creating another run", async () => {
    const f = await fixture();
    const { root } = await target(f);
    vi.spyOn(SqliteOmegaAuditLogStore.prototype, "record").mockRejectedValueOnce(new Error("deterministic audit failure"));
    const body = { entry: "nested", input: "retry" }, headers = { "idempotency-key": "failed-receipt" };
    await refusal(await f.post(root, body, headers), 500);
    const response = await f.post(root, body, headers);
    expect(response.headers.get("idempotent-replayed")).toBe("true");
    expect(response.headers.get("studio-receipt-id")).not.toBeNull();
    await frames(response);
    expect((await f.api.listRuns()).runs).toHaveLength(1);
    expect((await f.receipts()).receipts.filter(r => r.action === "run.start")).toEqual([
      expect.objectContaining({ id: response.headers.get("studio-receipt-id") })
    ]);
  });

  it.each([
    ["invalid body", "", { entry: "nested", input: 1, bogus: true }, {}],
    ["body modes remain unsupported", "", { entry: "nested", input: 1, streamMode: ["values"] }, {}],
    ["unknown mode", "?streamMode=unknown", { entry: "nested", input: 1 }, {}],
    ["empty mode", "?streamMode=", { entry: "nested", input: 1 }, {}],
    ["invalid subgraphs", "?streamMode=values&subgraphs=maybe", { entry: "nested", input: 1 }, {}],
    ["invalid raw cursor", "", { entry: "nested", input: 1 }, { "last-event-id": "bad" }],
    ["invalid mode cursor", "?streamMode=values", { entry: "nested", input: 1 }, { "last-event-id": "bad" }]
  ])("refuses %s as JSON before starting", async (_name, query, body, headers) => {
    const f = await fixture();
    const { root } = await target(f);
    const before = await f.receipts();
    await refusal(await f.post(root + query, body, headers as Record<string, string>), 400);
    expect((await f.api.listRuns()).runs).toEqual([]);
    expect(await f.receipts()).toEqual(before);
  });

  it("keeps malformed JSON, unknown entry, body limit and deployment stop refusals before SSE", async () => {
    const f = await fixture(256);
    // Unbound threads permit entry selection just like createThreadRun.
    const thread = scope === "thread" ? await f.api.createThread({}) : undefined;
    const root = thread === undefined ? "/studio/v1/runs/stream" : `/studio/v1/threads/${thread.id}/runs/stream`;
    const before = await f.receipts();
    await refusal(await f.raw(root, "{"), 400);
    await refusal(await f.post(root, { entry: "missing", input: 1 }), 404);
    await refusal(await f.post(root, { entry: "nested", input: "x".repeat(512) }), 413);
    expect(await f.receipts()).toEqual(before);
    await f.server.deploymentStop.stop({ by: "stream-test", reason: "maintenance" });
    const stoppedReceipts = await f.receipts();
    await refusal(await f.post(root, { entry: "nested", input: 1 }), 503);
    expect((await f.api.listRuns()).runs).toEqual([]);
    expect(await f.receipts()).toEqual(stoppedReceipts);
  });
});

it("remembers a disconnect while waiting for thread admission, before the run has an id", async () => {
  const f = await fixture();
  const thread = await f.api.createThread({ entryId: "slow" });
  const release = await admitOnThread(f.store, thread.id);
  cleanups.push(release);
  const begun = deferred();
  const begin = f.store.idempotency.begin.bind(f.store.idempotency);
  vi.spyOn(f.store.idempotency, "begin").mockImplementation((...args) => { const result = begin(...args); begun.resolve(); return result; });
  const controller = new AbortController(), response = nextResponse(f);
  const request = fetch(`${f.server.url}/studio/v1/threads/${thread.id}/runs/stream`, withStudioToken(f.server.token, {
    method: "POST", headers: { "idempotency-key": "gone-during-admission" },
    body: JSON.stringify({ input: "gone", onDisconnect: "cancel" }), signal: controller.signal
  })).catch(() => undefined);
  await begun.promise;
  await disconnectBeforeHeaders(await response, controller);
  expect((await f.api.listRuns()).runs).toHaveLength(0);
  release();
  await request;
  await expect.poll(() => f.store.index.list()[0]?.status, { timeout: 1_000 }).toBe("cancelled");
});

it("ordinary background creation does not become an onDisconnect follower", async () => {
  const f = await fixture();
  const run = await f.api.run({ entry: "slow", input: "background", onDisconnect: "cancel" }, { background: true });
  expect((await f.api.getRun(run.id)).status).toBe("running");
  f.gate.open();
  expect((await f.api.join(run.id)).status).toBe("succeeded");
});

it("refuses a missing thread and a busy reject without starting another run", async () => {
  const f = await fixture();
  await refusal(await f.post("/studio/v1/threads/missing/runs/stream", { input: 1 }), 404);
  const thread = await f.api.createThread({ entryId: "slow" });
  const first = await f.api.runOnThread(thread.id, { input: "first" }, { background: true });
  const before = await f.receipts();
  await refusal(await f.post(`/studio/v1/threads/${thread.id}/runs/stream`, { input: "second", multitaskStrategy: "reject" }), 409);
  await refusal(await f.post(`/studio/v1/threads/${thread.id}/runs/stream?streamMode=unknown`, { input: "second", multitaskStrategy: "interrupt" }), 400);
  expect((await f.api.listRuns()).runs.map(run => run.id)).toEqual([first.id]);
  expect((await f.api.getRun(first.id)).status).toBe("running");
  expect(await f.receipts()).toEqual(before);
  f.gate.open();
  await f.api.join(first.id);
});
