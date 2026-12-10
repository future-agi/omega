// Real HTTP, runner and SQLite; existing function-model fixtures only, no external providers.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioClient, type StudioReceiptList, type StudioRunView, withStudioToken } from "@omega/studio-protocol";
import { w5Project } from "../../e2e/run-protocol-project.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const ROOT = "/studio/v1/runs/batch";
const item = { entry: "nested", input: { note: "batch fixture" } };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve(maxRequestBodyBytes = 1_048_576) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "runs-batch-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => store.close());
  const { project, gate } = w5Project(dir);
  const server = await startStudioServer({ project, devStore: store, maxRequestBodyBytes });
  cleanups.push(async () => { gate.open(); await server.close(); });
  const api = new StudioClient({ baseUrl: server.url, token: server.token });
  const raw = (body: string, headers: Record<string, string> = {}) => fetch(server.url + ROOT, withStudioToken(server.token, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body, signal: AbortSignal.timeout(15_000)
  }));
  const post = (body: unknown, headers?: Record<string, string>) => raw(JSON.stringify(body), headers);
  const receipts = () => api.send<StudioReceiptList>("GET", "/studio/v1/receipts");
  return { api, store, server, gate, post, raw, receipts };
}

async function refused(response: Response, status = 400, code = "invalid_request") {
  expect(response.status).toBe(status);
  const body = await response.json();
  expect(body).toMatchObject({ error: { code, message: expect.any(String) } });
  return body;
}
async function accepted(response: Response): Promise<StudioRunView[]> {
  expect(response.status).toBe(200);
  const body = await response.json() as { runs: StudioRunView[] };
  expect(body.runs).toHaveLength(2);
  expect(new Set(body.runs.map(run => run.id)).size).toBe(2);
  return body.runs;
}

describe("stateless run batches", { timeout: 30_000 }, () => {
  it("returns two background views in input order, persists each and receipts each run once", async () => {
    const f = await serve();
    const runs = await accepted(await f.post({ runs: [{ entry: "slow", input: "first" }, item] }));
    expect(runs.map(run => run.entryId)).toEqual(["slow", "nested"]);
    // No Prefer header: batch submission itself must not wait for the gated model to finish.
    expect(runs[0]!.status).toBe("running");
    for (const run of runs) {
      expect(run.id).toEqual(expect.any(String));
      expect(run.threadId).toBeNull();
      expect(await f.api.getRun(run.id)).toMatchObject({ id: run.id, entryId: run.entryId, threadId: null });
    }
    const receipts = await f.receipts();
    expect(receipts.total).toBe(2);
    expect(receipts.receipts.map(receipt => receipt.runId).sort()).toEqual(runs.map(run => run.id).sort());
    expect(receipts.receipts.every(receipt => receipt.action === "run.start")).toBe(true);
    f.gate.open();
    for (const run of runs) expect((await f.api.join(run.id)).status).toBe("succeeded");
    expect((await f.api.listRuns()).runs.map(run => run.id).sort()).toEqual(runs.map(run => run.id).sort());
  });

  it("prevalidates the second item's entry type with an indexed path before creating anything", async () => {
    const f = await serve();
    const before = await f.api.listRuns();
    const receipts = await f.receipts();
    const body = await refused(await f.post({ runs: [item, { ...item, entry: 42 }] }));
    expect(body.error.details.path).toBe("$.runs[1].entry");
    expect(await f.api.listRuns()).toEqual(before);
    expect(await f.receipts()).toEqual(receipts);
  });

  it("refuses a chat turn in the second item before starting the first run or creating its thread", async () => {
    const f = await serve();
    const input = { message: "forged", history: [], chat: { turn: "chat_turn_forged", after: null } };
    const runs = await f.api.listRuns();
    const threads = await f.api.listThreads();
    const body = await refused(await f.post({ runs: [{ ...item, onCompletion: "keep" }, { ...item, input }] }));
    expect(await f.api.listRuns()).toEqual(runs);
    expect(await f.api.listThreads()).toEqual(threads);
    expect((await f.receipts()).total).toBe(0);
    expect(body.error.details).toMatchObject({ field: "input", path: "$.runs[1].input" });
  });

  it.each([
    ["empty", { runs: [] }], ["101 items", { runs: Array.from({ length: 101 }, () => item) }],
    ["null envelope", null], ["array envelope", [item]], ["missing runs", {}], ["nonarray runs", { runs: {} }]
  ])("refuses %s before creating any runs", async (_label, body) => {
    const f = await serve();
    const before = await f.api.listRuns();
    await refused(await f.post(body));
    expect(await f.api.listRuns()).toEqual(before);
    expect((await f.receipts()).total).toBe(0);
  });

  it("refuses malformed JSON without creating runs", async () => {
    const f = await serve();
    await refused(await f.raw('{"runs":['));
    expect((await f.api.listRuns()).runs).toEqual([]);
  });

  it("refuses a stopped deployment with 503 and leaves runs and receipts unchanged", async () => {
    const f = await serve();
    await f.server.deploymentStop.stop({ by: "batch-test", reason: "maintenance" });
    const before = await f.api.listRuns();
    const receipts = await f.receipts();
    await refused(await f.post({ runs: [item, item] }), 503, "deployment_stopped");
    expect(await f.api.listRuns()).toEqual(before);
    expect(await f.receipts()).toEqual(receipts);
  });

  it("applies the configured body limit before dispatching any item", async () => {
    const f = await serve(256);
    await refused(await f.post({ runs: [item, { ...item, input: "x".repeat(512) }] }), 413, "body_too_large");
    expect((await f.api.listRuns()).runs).toEqual([]);
    expect((await f.receipts()).total).toBe(0);
  });

  it("keeps each delayed item queued with its own policy and no execution events", async () => {
    const f = await serve();
    const runs = await accepted(await f.post({ runs: [60, 120].map(afterSeconds => ({ ...item, afterSeconds })) }));
    for (const [index, run] of runs.entries()) {
      expect(run).toMatchObject({ status: "queued", threadId: null, policy: { afterSeconds: [60, 120][index] } });
      expect(await f.api.getRun(run.id)).toMatchObject({ id: run.id, status: "queued", steps: [] });
      expect(f.store.events.count(run.id)).toBe(0);
      await f.api.cancel(run.id);
    }
  });

  it.each([undefined, "partial-batch"])("receipts admitted runs after a later admission refusal (key %s)", async key => {
    const f = await serve();
    const body = { runs: [{ ...item, afterSeconds: 60 }, { ...item, entry: "no-such-entry" }] };
    const headers = key === undefined ? {} : { "Idempotency-Key": key };
    await refused(await f.post(body, headers), 404, "entry_not_found");
    const before = await f.api.listRuns();
    expect(before.runs).toHaveLength(1);
    const receipt = await f.receipts();
    expect(receipt.receipts).toEqual([expect.objectContaining({ runId: before.runs[0]!.id, action: "run.start" })]);
    if (key !== undefined) {
      await refused(await f.post(body, headers), 404, "entry_not_found");
      expect(await f.api.listRuns()).toEqual(before);
      expect(await f.receipts()).toEqual(receipt);
      await refused(await f.post({ runs: [body.runs[0]] }, headers), 422, "idempotency_conflict");
      expect(await f.api.listRuns()).toEqual(before);
    }
    await f.api.cancel(before.runs[0]!.id);
  });

  it("does not collapse identical items when the enclosing request has an Idempotency-Key", async () => {
    const f = await serve();
    const delayed = { ...item, afterSeconds: 60 };
    const runs = await accepted(await f.post({ runs: [delayed, delayed] }, { "Idempotency-Key": "batch-identical-items" }));
    expect((await f.api.listRuns()).runs.map(run => run.id).sort()).toEqual(runs.map(run => run.id).sort());
    expect((await f.receipts()).receipts.map(receipt => receipt.runId).sort()).toEqual(runs.map(run => run.id).sort());
    const replay = await accepted(await f.post({ runs: [delayed, delayed] }, { "Idempotency-Key": "batch-identical-items" }));
    expect(replay.map(run => run.id)).toEqual(runs.map(run => run.id));
    expect((await f.receipts()).total).toBe(2);
    for (const run of runs) await f.api.cancel(run.id);
  });
});
