import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient, parseStudioRunEvaluation, parseStudioRunEvaluationList, STUDIO_RECEIPT_HEADER, withStudioToken } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { STUDIO_ROUTES } from "../routes/index.js";
import { withStudioWriteReceipts } from "../receipts/write-receipts.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const TOKEN = "e".repeat(43);
const judge = { kind: "workflow.status", params: { status: "succeeded" } } as const;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-run-evaluations-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const location = path.join(dir, "studio.sqlite");
  const open = async () => {
    const store = await StudioDevStore.open({ location });
    const server = await startStudioServer({ project, devStore: store, token: TOKEN, maxRequestBodyBytes: 1_048_576 });
    let closed = false;
    const close = async () => { if (!closed) { closed = true; await server.close(); store.close(); } };
    cleanups.push(close);
    const api = new StudioClient({ baseUrl: server.url, token: TOKEN });
    const call = (method: string, route: string, body?: unknown) => fetch(server.url + route, withStudioToken(TOKEN, {
      method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    }));
    return { store, api, call, close };
  };
  const f = await open();
  const run = await f.api.run({ entry: "router", input: { question: "Which lane?" } });
  expect(run.status).toBe("succeeded");
  const root = `/studio/v1/runs/${encodeURIComponent(run.id)}/evaluations`;
  return { ...f, run, root, reopen: open };
}
async function refusal(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  const body = await response.json();
  expect(body).toMatchObject({ error: { code, message: expect.any(String) } });
  return body;
}

describe("online evaluation of stored runs", () => {
  it("scores the stored workflow output with inline judges and receipts the create", async () => {
    const f = await serve();
    const stored = await f.store.runs.get(f.run.id);
    expect(stored).toBeDefined();
    expect(JSON.stringify(stored!.run.output)).toContain("fast");
    const evaluators = [judge, { kind: "output.contains", params: { text: "fast" } }];
    const response = await f.call("POST", f.root, { evaluators });
    expect(response.status).toBe(201);
    const evaluation = parseStudioRunEvaluation(await response.json());
    expect(evaluation).toMatchObject({ runId: f.run.id, evaluators, score: 1, passed: true });
    expect(evaluation.judges).toHaveLength(2);
    expect(evaluation.judges.every((result) => result.passed)).toBe(true);
    const receipt = response.headers.get(STUDIO_RECEIPT_HEADER);
    expect(receipt).toBeTruthy();
    const receipts = await (await f.call("GET", "/studio/v1/receipts")).text();
    expect(receipts).toContain(receipt!);
    expect(receipts).toContain('"operationId":"evaluateRun"');
    const routes = STUDIO_ROUTES.filter((route) => route.operationId === "evaluateRun");
    expect(routes).toHaveLength(1);
    expect(withStudioWriteReceipts(routes)[0]!.handle).not.toBe(routes[0]!.handle);
  }, 30_000);

  it("pins latest and explicit registry versions and keeps newest-first history across reopen", async () => {
    const f = await serve();
    const create = async (body: unknown) => { const r = await f.call("POST", "/studio/v1/evaluators", body); expect(r.status).toBe(201); };
    await create({ name: "quality", judge: { ...judge, params: { status: "failed" } } });
    await create({ name: "quality", judge });
    const latest = await f.api.runs.evaluate(f.run.id, { evaluators: [{ ref: "quality" }] });
    expect(latest).toMatchObject({ score: 1, passed: true, evaluators: [{ ...judge, id: "quality", source: { name: "quality", version: 2 } }] });
    const pinned = await f.api.runs.evaluate(f.run.id, { evaluators: [{ ref: "quality@1" }] });
    expect(pinned).toMatchObject({ score: 0, passed: false, evaluators: [{ id: "quality", source: { name: "quality", version: 1 } }] });
    expect((await f.api.runs.listEvaluations(f.run.id)).evaluations).toEqual([pinned, latest]);
    await f.call("DELETE", "/studio/v1/evaluators/quality");
    await f.close();
    const reopened = await f.reopen();
    expect((await reopened.api.runs.listEvaluations(f.run.id)).evaluations).toEqual([pinned, latest]);
  }, 30_000);

  it("refuses every nonterminal indexed run even when an older terminal core record exists", async () => {
    const f = await serve();
    for (const status of ["queued", "running", "waiting", "paused", "interrupted"]) {
      f.store.sqlite.prepare("UPDATE studio_runs SET status = ? WHERE id = ?").run(status, f.run.id);
      await refusal(await f.call("POST", f.root, { evaluators: [judge] }), 409, "run_not_terminal");
    }
    expect(parseStudioRunEvaluationList(await (await f.call("GET", f.root)).json()).evaluations).toEqual([]);
  }, 30_000);

  it("refuses a stale nonterminal core record even when the indexed run is already terminal", async () => {
    const f = await serve();
    const stored = await f.store.runs.get(f.run.id);
    expect(stored?.status).toBe("succeeded");
    // A continuation can finish while an earlier waiting snapshot is being read; that snapshot must not be scored.
    const waiting = { ...stored!, status: "waiting" as const };
    vi.spyOn(f.store.runs, "get").mockImplementation(async () => waiting);
    await refusal(await f.call("POST", f.root, { evaluators: [judge] }), 409, "run_not_terminal");
    expect(parseStudioRunEvaluationList(await (await f.call("GET", f.root)).json()).evaluations).toEqual([]);
  }, 30_000);

  it("returns existing not_found for unknown runs on create and list", async () => {
    const f = await serve();
    for (const method of ["POST", "GET"]) await refusal(await f.call(method, "/studio/v1/runs/absent/evaluations", method === "POST" ? { evaluators: [judge] } : undefined), 404, "not_found");
  });

  it("refuses unknown refs, missing versions, duplicate resolved ids and invalid settings before storing", async () => {
    const f = await serve();
    expect((await f.call("POST", "/studio/v1/evaluators", { name: "quality", judge })).status).toBe(201);
    for (const [evaluators, at] of [
      [[{ ref: "missing" }], "$.evaluators[0].ref"], [[{ ref: "quality@99" }], "$.evaluators[0].ref"],
      [[{ ref: "quality" }, { ref: "quality@1" }], "$.evaluators[1].id"],
      [[{ kind: "output.exact" }], "$.evaluators[0].params"]
    ] as const) {
      const body = await refusal(await f.call("POST", f.root, { evaluators }), 422, "invalid_experiment");
      expect(body.error.details.path).toBe(at);
    }
    expect((await f.api.runs.listEvaluations(f.run.id)).evaluations).toEqual([]);
  }, 30_000);

  it("refuses terminal runs with unavailable workflow or missing stored output with a reason", async () => {
    const f = await serve();
    f.store.sqlite.prepare("UPDATE studio_run_links SET entry_id = ? WHERE run_id = ?").run("unavailable-entry", f.run.id);
    let body = await refusal(await f.call("POST", f.root, { evaluators: [judge] }), 409, "run_not_scorable");
    expect(body.error.message).toContain("workflow");
    f.store.sqlite.prepare("UPDATE studio_run_links SET entry_id = ? WHERE run_id = ?").run("router", f.run.id);
    vi.spyOn(f.store.runs, "get").mockResolvedValue(undefined);
    body = await refusal(await f.call("POST", f.root, { evaluators: [judge] }), 409, "run_not_scorable");
    expect(body.error.message).toContain("stored");
  }, 30_000);

  it("physically cascades evaluations when a run is deleted", async () => {
    const f = await serve();
    await f.api.runs.evaluate(f.run.id, { evaluators: [judge] });
    expect(f.store.sqlite.prepare("SELECT id FROM studio_run_evaluations WHERE run_id = ?").all(f.run.id)).toHaveLength(1);
    expect(f.store.deleteRuns([f.run.id]).deleted).toEqual([f.run.id]);
    expect(f.store.sqlite.prepare("SELECT id FROM studio_run_evaluations WHERE run_id = ?").all(f.run.id)).toEqual([]);
    await refusal(await f.call("GET", f.root), 404, "not_found");
  }, 30_000);
});
