// LGW-BULK-CANCEL: POST /runs/cancel on the LangGraph wire (langgraph_sdk runs.cancel_many) onto Studio's cancelRuns.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import * as translate from "./mounts/langgraph/translate.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-cancel-many-token-00000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve(authModule?: string) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-cancel-many-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  if (authModule !== undefined) {
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [
      { id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" },
      { id: "wait", kind: "workflow", module: "./entries/wait.ts", export: "workflow" }
    ], auth: { path: "./auth.mjs:auth" } }));
    await writeFile(path.join(dir, "auth.mjs"), authModule);
  }
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = { "x-api-key": TOKEN }, raw?: string) => {
    const response = await fetch(server.url + route, {
      method, headers: { ...(body === undefined && raw === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(raw !== undefined ? { body: raw } : body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    const text = await response.text();
    let json: any;
    try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, text, json };
  };
  return { call };
}
/** A running run and a queued one behind it on one thread (the wait entry blocks until cancelled). */
async function twoRuns(call: Awaited<ReturnType<typeof serve>>["call"], thread: string, headers?: Record<string, string>) {
  await call("POST", "/threads", { thread_id: thread }, headers);
  const running = await call("POST", `/threads/${thread}/runs`, { assistant_id: "wait", input: { go: true } }, headers);
  const queued = await call("POST", `/threads/${thread}/runs`, { assistant_id: "wait", input: { go: true }, multitask_strategy: "enqueue" }, headers);
  expect([running.status, queued.status]).toEqual([200, 200]);
  return { running: running.json.run_id as string, queued: queued.json.run_id as string };
}

describe("the translation (pure)", () => {
  const { matchLangGraphRoute, fromLangGraphCancelMany } = translate as unknown as {
    matchLangGraphRoute: typeof translate.matchLangGraphRoute;
    fromLangGraphCancelMany: (body: unknown, search: URLSearchParams) => Record<string, unknown>;
  };
  const none = new URLSearchParams();
  it("allowlists POST /runs/cancel as cancelRuns", () => {
    expect(matchLangGraphRoute("POST", "/runs/cancel")?.route).toMatchObject({ operationId: "cancelRuns", studioPath: "/studio/v1/runs/cancel" });
    expect(matchLangGraphRoute("GET", "/runs/cancel")).toBeUndefined();
  });
  it("maps each selector onto Studio's bulk cancel body", () => {
    expect(fromLangGraphCancelMany({ run_ids: ["a", "b"] }, none)).toEqual({ runIds: ["a", "b"], action: "interrupt" });
    expect(fromLangGraphCancelMany({ thread_id: "t", run_ids: ["a"] }, new URLSearchParams("action=rollback"))).toEqual({ runIds: ["a"], action: "rollback" });
    expect(fromLangGraphCancelMany({ thread_id: "t", status: "pending" }, none)).toEqual({ threadId: "t", status: "pending", action: "interrupt" });
    expect(fromLangGraphCancelMany({ thread_id: "t", status: "all", run_ids: null }, none)).toEqual({ threadId: "t", status: "all", action: "interrupt" });
  });
  it("refuses unknown keys, a bad action, 0 or 101 ids, duplicates, status without a thread and a bare thread_id with 422", () => {
    const refused = (body: unknown, search = none) => { try { fromLangGraphCancelMany(body, search); return "accepted"; } catch (error) { return (error as { status?: number }).status; } };
    expect(refused({ run_ids: ["a"], extra: 1 })).toBe(422);
    expect(refused({ run_ids: ["a"] }, new URLSearchParams("action=nope"))).toBe(422);
    expect(refused({ run_ids: ["a"] }, new URLSearchParams("foo=1"))).toBe(422);
    expect(refused({ run_ids: [] })).toBe(422);
    expect(refused({ run_ids: Array.from({ length: 101 }, (_, i) => `r${i}`) })).toBe(422);
    expect(refused({ run_ids: ["a", "a"] })).toBe(422);
    expect(refused({ status: "pending" })).toBe(422);
    expect(refused({ thread_id: "t" })).toBe(422);
    expect(refused({ thread_id: "t", status: "bogus" })).toBe(422);
    expect(refused({ thread_id: "t", status: "pending", run_ids: ["a"] })).toBe(422);
    expect(refused(undefined)).toBe(422);
  });
});

describe("POST /runs/cancel on a real server", () => {
  it("cancels run_ids with a 204 and no body", { timeout: 120_000 }, async () => {
    const { call } = await serve();
    const { running, queued } = await twoRuns(call, "t-1");
    const answer = await call("POST", "/runs/cancel", { run_ids: [running, queued] });
    expect(answer).toMatchObject({ status: 204, text: "" });
    for (const id of [running, queued]) expect((await call("GET", `/threads/t-1/runs/${id}`)).json.status).toBe("interrupted");
  });

  it("cancels only the queued run for thread_id + status=pending", { timeout: 120_000 }, async () => {
    const { call } = await serve();
    const { running, queued } = await twoRuns(call, "t-1");
    expect((await call("POST", "/runs/cancel", { thread_id: "t-1", status: "pending" })).status).toBe(204);
    expect((await call("GET", `/threads/t-1/runs/${queued}`)).json.status).toBe("interrupted");
    expect((await call("GET", `/threads/t-1/runs/${running}`)).json.status).toBe("running");
    await call("POST", "/runs/cancel", { run_ids: [running] });
  });

  it("accepts ?action=rollback and refuses a bad body: 422 for non-JSON, 413 over the limit", { timeout: 120_000 }, async () => {
    const { call } = await serve();
    const { running, queued } = await twoRuns(call, "t-1");
    expect((await call("POST", "/runs/cancel?action=rollback", { run_ids: [queued] })).status).toBe(204);
    expect(await call("POST", "/runs/cancel", undefined, { "x-api-key": TOKEN }, "{nope")).toMatchObject({ status: 422, json: { detail: expect.any(String) } });
    expect((await call("POST", "/runs/cancel", { run_ids: ["x".repeat(2 * 1024 * 1024)] })).status).toBe(413);
    expect(await call("POST", "/runs/cancel", { status: "pending" })).toMatchObject({ status: 422 });
    await call("POST", "/runs/cancel", { run_ids: [running] });
  });

  it("refuses the whole request, cancelling nothing, when a run id is another thread's, unreadable to the caller, or unknown", { timeout: 180_000 }, async () => {
    // The project policy runs in this process: it refuses cancelRun for the run ids in globalThis.__omegaDenyCancel (another user's runs).
    const denied = new Set<string>();
    (globalThis as Record<string, unknown>).__omegaDenyCancel = denied;
    cleanups.push(() => { delete (globalThis as Record<string, unknown>).__omegaDenyCancel; });
    const { call } = await serve(`
      export const auth = {
        authenticate: ({ headers }) => headers['x-api-key'] === 'alice-key' ? { kind: 'user', id: 'alice' } : undefined,
        auth: { '*': request => request.operationId === 'cancelRun' && [...globalThis.__omegaDenyCancel].some(id => request.pathname.includes('/runs/' + id + '/')) ? { allow: false, status: 403, reason: 'not yours' } : { allow: true } }
      };
    `);
    const alice = { "x-api-key": "alice-key" };
    const mine = await twoRuns(call, "t-alice", alice);
    const other = await twoRuns(call, "t-other", alice);
    const state = async () => [(await call("GET", `/threads/t-alice/runs/${mine.queued}`, undefined, alice)).json.status, (await call("GET", `/threads/t-other/runs/${other.queued}`, undefined, alice)).json.status];
    // thread_id scopes the ids: one of them lives on another thread, so the whole request is a 404.
    expect(await call("POST", "/runs/cancel", { thread_id: "t-alice", run_ids: [mine.queued, other.queued] }, alice)).toMatchObject({ status: 404, json: { detail: expect.any(String) } });
    expect(await state()).toEqual(["pending", "pending"]);
    // A run id nobody has.
    expect((await call("POST", "/runs/cancel", { run_ids: [mine.queued, "no-such-run"] }, alice)).status).toBe(404);
    expect(await state()).toEqual(["pending", "pending"]);
    // A run the policy refuses to alice, mixed with her own: 404 for the whole request, neither cancelled.
    denied.add(other.queued);
    const mixed = await call("POST", "/runs/cancel", { run_ids: [mine.queued, other.queued] }, alice);
    expect(mixed).toMatchObject({ status: 404, json: { detail: expect.any(String) } });
    expect(mixed.text).not.toContain("not yours");
    expect(await state()).toEqual(["pending", "pending"]);
    // Her own alone is fine.
    expect((await call("POST", "/runs/cancel", { run_ids: [mine.queued] }, alice)).status).toBe(204);
    expect(await state()).toEqual(["interrupted", "pending"]);
  });
});
