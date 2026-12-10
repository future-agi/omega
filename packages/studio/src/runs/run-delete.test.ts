// Deterministic local fixtures, real HTTP and SQLite; no provider or production calls.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { STUDIO_RECEIPT_HEADER, StudioClient, withStudioToken } from "@omega/studio-protocol";
import { exerciseRunModel, type StudioShapeCall } from "@omega/studio-protocol";
import { studioOpenApiDocument } from "@omega/studio-protocol";
import { checkResponse } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { registerLiveStudioServer } from "./interrupted-recovery.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const input = { question: "Which lane?" };
const runPath = (id: string) => `/studio/v1/runs/${encodeURIComponent(id)}`;
async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-delete-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "runs.sqlite"),
    runEvents: { environment: "fixture", revision: 1, held: "local fixture: never sent" } });
  const server = await startStudioServer({ project, devStore: store });
  cleanups.push(async () => { await server.close(); store.close(); });
  const api = new StudioClient({ baseUrl: server.url, token: server.token });
  const call = (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => fetch(server.url + route,
    withStudioToken(server.token, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  return { store, api, call, server, project };
}
async function refusal(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get(STUDIO_RECEIPT_HEADER)).toBeNull();
  const body = await response.json();
  expect(body).toMatchObject({ error: { code, message: expect.any(String) } });
  return body;
}

it("deletes one ended thread run whole, retains other run order, and receipts/replays the delete", async () => {
  const f = await fixture(), thread = await f.api.createThread({ entryId: "router" });
  const first = await f.api.runOnThread(thread.id, { input });
  const selected = await f.api.runOnThread(thread.id, { input });
  const last = await f.api.runOnThread(thread.id, { input });
  await f.api.runs.evaluate(selected.id, { evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }] });
  expect(selected.checkpoints.length).toBeGreaterThan(0);
  expect(f.store.events.list(selected.id).length).toBeGreaterThan(0);
  expect(f.store.notices.forRun(selected.id).length).toBeGreaterThan(0);
  expect(f.store.policies.get(selected.id)).toBeDefined();
  // Runtime memories are session/tenant-scoped, not run-owned: deleting a turn must not erase its siblings' memory.
  const remembered = await f.call("POST", runPath(selected.id) + "/memory", { content: "Keep the shared conversation preference" });
  expect(remembered.status).toBe(201);
  const sharedMemory = await (await f.call("GET", runPath(first.id) + "/memory")).json();
  expect(sharedMemory.available).toBe(true);
  expect(sharedMemory.records.length).toBeGreaterThan(0);
  const before = (await (await f.call("GET", `/studio/v1/threads/${thread.id}/runs`)).json()).runs.map((run: { id: string }) => run.id);
  const deletion = vi.spyOn(f.store, "deleteRuns");
  const headers = { "idempotency-key": "delete-one-run" };
  const response = await f.call("DELETE", runPath(selected.id), undefined, headers);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ deleted: selected.id });
  expect(deletion).toHaveBeenCalled();
  const receiptId = response.headers.get(STUDIO_RECEIPT_HEADER);
  expect(receiptId).toBeTruthy();
  const replay = await f.call("DELETE", runPath(selected.id), undefined, headers);
  expect(replay.status).toBe(200);
  expect(replay.headers.get(STUDIO_RECEIPT_HEADER)).toBe(receiptId);
  expect(await replay.json()).toEqual({ deleted: selected.id });
  expect(deletion).toHaveBeenCalledTimes(1);
  for (const suffix of ["", "/checkpoints", "/evaluations", "/memory"]) await refusal(await f.call("GET", runPath(selected.id) + suffix), 404, "not_found");
  expect(await f.store.runs.get(selected.id)).toBeUndefined();
  expect(f.store.index.get(selected.id)).toBeUndefined();
  expect(f.store.events.list(selected.id)).toEqual([]);
  expect(f.store.threads.linkOf(selected.id)).toBeUndefined();
  expect(f.store.policies.get(selected.id)).toBeUndefined();
  expect(f.store.notices.forRun(selected.id)).toEqual([]);
  expect(f.store.sqlite.prepare("SELECT * FROM studio_run_evaluations WHERE run_id = ?").all(selected.id)).toEqual([]);
  expect(f.store.threads.runsOf(thread.id)).toEqual([first.id, last.id]);
  expect(await (await f.call("GET", runPath(first.id) + "/memory")).json()).toEqual(sharedMemory);
  expect((await (await f.call("GET", `/studio/v1/threads/${thread.id}/runs`)).json()).runs.map((run: { id: string }) => run.id))
    .toEqual(before.filter((id: string) => id !== selected.id));
  expect((await f.call("GET", `/studio/v1/threads/${thread.id}`)).status).toBe(200);
  const receipts = await (await f.call("GET", "/studio/v1/receipts")).json();
  expect(receipts.receipts.filter((receipt: { operationId: string }) => receipt.operationId === "deleteRun"))
    .toEqual([expect.objectContaining({ id: receiptId, runId: selected.id, threadId: thread.id, summary: "Deleted the turn" })]);
  await refusal(await f.call("DELETE", runPath(selected.id)), 404, "not_found");
}, 30_000);

it.each(["failed", "cancelled", "interrupted"])("deletes stored %s lifecycle evidence", async status => {
  const f = await fixture(), run = await f.api.run({ entry: "router", input });
  // Simulate persisted lifecycle evidence, not a live provider failure or a process crash.
  f.store.sqlite.prepare("UPDATE studio_runs SET status = ? WHERE id = ?").run(status, run.id);
  const response = await f.call("DELETE", runPath(run.id));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ deleted: run.id });
  await refusal(await f.call("GET", runPath(run.id)), 404, "not_found");
}, 15_000);

it.each(["queued", "running", "waiting", "paused"] as const)("refuses a real %s run without deleting its rows", async status => {
  const f = await fixture();
  const entry = status === "waiting" ? "review-gate" : status === "running" ? "slow-steps" : "router";
  const response = await f.call("POST", "/studio/v1/runs", { entry, input,
    ...(status === "queued" ? { afterSeconds: 3600 } : {}), ...(status === "paused" ? { breakpoints: { before: ["route"] } } : {}) },
    status === "running" || status === "queued" ? { prefer: "respond-async" } : {});
  expect([200, 202]).toContain(response.status);
  const run = await response.json();
  expect(run.status).toBe(status);
  const deletion = vi.spyOn(f.store, "deleteRuns");
  const body = await refusal(await f.call("DELETE", runPath(run.id)), 409, "run_not_deletable");
  expect(body.error.details.status).toBe(status);
  expect(deletion).not.toHaveBeenCalled();
  expect(f.store.index.get(run.id)).toBeDefined();
  expect(f.store.threads.linkOf(run.id)).toBeDefined();
  expect((await f.call("GET", runPath(run.id))).status).toBe(200);
  await f.call("POST", runPath(run.id) + "/cancel");
}, 15_000);

it("refuses newer nonterminal index evidence over an older succeeded core record", async () => {
  const f = await fixture(), run = await f.api.run({ entry: "router", input });
  cleanups.push(registerLiveStudioServer("synthetic-live-delete-test"));
  for (const status of ["queued", "running", "waiting", "paused"]) {
    f.store.sqlite.prepare("UPDATE studio_runs SET status = ?, owner_pid = ?, owner_server = ?, owner_attempt = ? WHERE id = ?")
      .run(status, process.pid, "synthetic-live-delete-test", "attempt", run.id);
    const body = await refusal(await f.call("DELETE", runPath(run.id)), 409, "run_not_deletable");
    expect(body.error.details.status).toBe(status);
    expect(await f.store.runs.get(run.id)).toBeDefined();
  }
}, 15_000);

it("returns getRun's unknown shape and permits deletion while deployment is stopped", async () => {
  const f = await fixture(), run = await f.api.run({ entry: "router", input });
  const get = await f.call("GET", runPath("missing"));
  const missing = await refusal(await f.call("DELETE", runPath("missing")), 404, "not_found");
  expect(missing.error).toEqual((await get.json()).error);
  expect((await f.call("POST", "/studio/v1/deployment/stop", {})).status).toBe(200);
  expect((await f.call("DELETE", runPath(run.id))).status).toBe(200);
  await refusal(await f.call("GET", runPath(run.id)), 404, "not_found");
}, 15_000);

it("does not claim deletion of an externally owned record", async () => {
  const f = await fixture(), run = await f.api.run({ entry: "router", input });
  vi.spyOn(f.store, "ownsCoreRecords", "get").mockReturnValue(false);
  await refusal(await f.call("DELETE", runPath(run.id)), 409, "run_not_deletable");
  expect(await f.store.runs.get(run.id)).toBeDefined();
  expect(f.store.index.get(run.id)).toBeDefined();
}, 15_000);

it("rolls back every deletion if notice cleanup fails", async () => {
  const f = await fixture(), run = await f.api.run({ entry: "router", input });
  await f.api.runs.evaluate(run.id, { evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }] });
  f.store.sqlite.exec("CREATE TRIGGER refuse_notice_delete BEFORE DELETE ON studio_run_notices BEGIN SELECT RAISE(ABORT, 'fixture cleanup failure'); END");
  const response = await f.call("DELETE", runPath(run.id));
  expect(response.status).toBe(500);
  expect(response.headers.get(STUDIO_RECEIPT_HEADER)).toBeNull();
  expect(await f.store.runs.get(run.id)).toBeDefined();
  expect(f.store.index.get(run.id)).toBeDefined();
  expect(f.store.events.list(run.id).length).toBeGreaterThan(0);
  expect(f.store.threads.linkOf(run.id)).toBeDefined();
  expect(f.store.notices.forRun(run.id).length).toBeGreaterThan(0);
  expect(f.store.sqlite.prepare("SELECT * FROM studio_run_evaluations WHERE run_id = ?").all(run.id)).toHaveLength(1);
}, 15_000);

it("run-model shape pass exercises every declared delete status, including guards", async () => {
  const f = await fixture(), statuses = new Set<number>();
  const document = studioOpenApiDocument();
  const call: StudioShapeCall = async (method, route, init = {}) => {
    const response = await fetch(f.server.url + route, { method, headers: {
      ...(init.token === false ? {} : { authorization: `Bearer ${f.server.token}` }), ...init.headers,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
    // The run-model pass opens streams too; deletion coverage does not need their payloads.
    if (response.headers.get("content-type")?.includes("text/event-stream")) {
      await response.body?.cancel(); return { status: response.status, body: undefined, text: "", headers: response.headers };
    }
    const text = await response.text();
    if (method === "DELETE" && /^\/studio\/v1\/runs\/[^/]+$/.test(route)) {
      const checked = checkResponse(document, "delete", route, response.status, response.headers.get("content-type") ?? "", text);
      expect(checked.operationId).toBe("deleteRun"); expect(checked.violations).toEqual([]); statuses.add(response.status);
    }
    return { status: response.status, body: JSON.parse(text), text, headers: response.headers };
  };
  const sample = await exerciseRunModel(call, { entryId: "router", input });
  await call("DELETE", runPath(sample.runId!), { token: false });
  await call("DELETE", runPath(sample.runId!), { headers: { origin: "https://elsewhere.invalid" } });
  const operation = (document.paths as Record<string, { delete?: { operationId: string; responses: Record<string, unknown> } }>)["/studio/v1/runs/{runId}"]?.delete;
  expect(operation?.operationId).toBe("deleteRun");
  expect([...statuses].sort()).toEqual(Object.keys(operation!.responses).map(Number).sort());
  expect(statuses).toEqual(new Set([200, 400, 401, 403, 404, 409, 422]));
}, 60_000);
