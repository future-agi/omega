// Real HTTP, runner and SQLite; deterministic function models, no provider calls.
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioProtocolError } from "@omega/studio-protocol";
import { checkResponse, studioOpenApiDocument } from "@omega/studio-protocol";
import { startW5, type W5Server } from "../../e2e/run-protocol-project.js";
import * as cancellation from "./cancel.js";

const servers: W5Server[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(servers.splice(0).map(s => s.close())); });
async function fixture() {
  const s = await startW5(); servers.push(s);
  const post = (body: unknown, headers: Record<string, string> = {}) => fetch(`${s.server.url}/studio/v1/runs/cancel`, {
    method: "POST", headers: { authorization: `Bearer ${s.server.token}`, "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
  const busy = async () => {
    const run = await s.client.run({ entry: "slow", input: "hold" }, { background: true });
    await expect.poll(async () => (await s.client.getRun(run.id)).steps.length).toBeGreaterThan(0);
    return run.id;
  };
  return { ...s, post, busy };
}
async function answer(response: Response, status: number) {
  const text = await response.text(); expect(response.status, text).toBe(status);
  expect(checkResponse(studioOpenApiDocument(), "post", "/studio/v1/runs/cancel", status, response.headers.get("content-type")!, text)).toMatchObject({ ok: true });
  return JSON.parse(text);
}

describe("bulk cancel (deterministic integration)", { timeout: 40_000 }, () => {
  it.each(["interrupt", "rollback"] as const)("cancels two busy runs in request order with %s", async action => {
    const f = await fixture(), a = await f.busy(), b = await f.busy();
    expect(await answer(await f.post({ runIds: [b, a], action }), 200)).toEqual({ cancelled: [b, a], skipped: [], control: expect.objectContaining({ schema: "omega.run-control/v1", action: "cancel" }) });
    for (const id of [a, b]) {
      if (action === "interrupt") expect((await f.client.getRun(id)).status).toBe("cancelled");
      else {
        await expect(f.client.getRun(id)).rejects.toMatchObject({ status: 404, details: { rolledBack: true } });
        expect(f.devStore.policies.tombstoneOf(id)).toBeDefined();
      }
    }
  });
  it.each(["interrupt", "rollback"] as const)("looks up ALL ids before %s", async action => {
    const f = await fixture(), a = await f.busy();
    expect(await answer(await f.post({ runIds: [a, "no-such-run"], action }), 404)).toEqual({ error: { code: "not_found", message: "run no-such-run was not found" } });
    expect((await f.client.getRun(a)).status).toBe("running");
    expect(f.devStore.policies.tombstoneOf(a)).toBeUndefined();
  });
  it.each(["pending", "running", "all"] as const)("selects thread %s runs in thread run order", async status => {
    const f = await fixture(), thread = await f.client.createThread({ entryId: "slow" });
    const active = await f.client.runOnThread(thread.id, { input: "active" }, { background: true });
    const pending = await f.client.runOnThread(thread.id, { input: "pending", afterSeconds: 60, multitaskStrategy: "enqueue" }, { background: true });
    const unrelated = await f.busy();
    const order = (await f.client.threadRuns(thread.id)).runs.filter(r => status === "all" || r.status === (status === "pending" ? "queued" : "running")).map(r => r.id);
    expect(await answer(await f.post({ threadId: thread.id, status }), 200)).toEqual({ cancelled: order, skipped: [], control: expect.objectContaining({ schema: "omega.run-control/v1", action: "cancel" }) });
    expect((await f.client.getRun(active.id)).status).toBe(status === "pending" ? "running" : "cancelled");
    expect((await f.client.getRun(pending.id)).status).toBe(status === "running" ? "queued" : "cancelled");
    expect((await f.client.getRun(unrelated)).status).toBe("running");
  });
  it("skips succeeded, failed and already cancelled runs even for rollback", async () => {
    const f = await fixture();
    const succeeded = await f.client.run({ entry: "talk", input: "done" });
    const failed = await f.client.run({ entry: "flaky", input: { decline: true } });
    const stopped = await f.client.cancel(await f.busy());
    const busy = await f.busy(), ended = [succeeded.id, failed.id, stopped.id];
    expect(await answer(await f.post({ runIds: [ended[0], busy, ...ended.slice(1)], action: "rollback" }), 200)).toEqual({ cancelled: [busy], skipped: ended, control: expect.objectContaining({ schema: "omega.run-control/v1", action: "cancel" }) });
    for (const run of [succeeded, failed, stopped]) expect((await f.client.getRun(run.id)).status).toBe(run.status);
  });
  it("skips a run ending during cancel without swallowing real refusal or deadline errors", async () => {
    const f = await fixture(), id = await f.busy();
    vi.spyOn(cancellation, "cancelStudioRunWith").mockImplementationOnce(async () => {
      f.gate.open(); await f.client.join(id);
      throw new StudioProtocolError("run_not_cancellable", "ended first", 409, { status: "succeeded" });
    });
    expect(await answer(await f.post({ runIds: [id], action: "rollback" }), 200)).toEqual({ cancelled: [], skipped: [id], control: expect.objectContaining({ schema: "omega.run-control/v1", action: "cancel" }) });
    expect((await f.client.getRun(id)).status).toBe("succeeded");
    for (const [status, code, details] of [[409, "run_not_cancellable", { status: "running" }], [409, "run_not_cancellable", { status: "cancelled", rolledBack: false }], [503, "run_failed", {}]] as const) {
      const other = await f.busy();
      vi.spyOn(cancellation, "cancelStudioRunWith").mockRejectedValueOnce(new StudioProtocolError(code, "real refusal", status, details));
      const response = await f.post({ runIds: [other], action: "rollback" });
      expect(response.status).toBe(status); expect(await response.json()).toMatchObject({ error: { code, message: "real refusal" } });
    }
  });
  it("validates the full body with paths before mutation", async () => {
    const f = await fixture(), id = await f.busy();
    const cases: Array<[unknown, string]> = [
      [null, "$"], [[], "$"], [{}, "$"], [{ runIds: [] }, "$.runIds"], [{ runIds: "x" }, "$.runIds"],
      [{ runIds: [id, id] }, "$.runIds[1]"], [{ runIds: [id, " "] }, "$.runIds[1]"], [{ runIds: [id, 1] }, "$.runIds[1]"],
      [{ runIds: Array.from({ length: 101 }, (_, i) => String(i)) }, "$.runIds"],
      [{ runIds: [id], action: "bad" }, "$.action"], [{ runIds: [id], action: null }, "$.action"],
      [{ runIds: [id], status: "all" }, "$.status"], [{ runIds: [id], threadId: "x" }, "$"],
      [{ runIds: [id], unexpected: true }, "$.unexpected"], [{ threadId: " " }, "$.threadId"],
      [{ threadId: "x" }, "$.status"], [{ threadId: "x", status: "waiting" }, "$.status"]
    ];
    for (const [body, path] of cases) expect(await answer(await f.post(body), 400)).toMatchObject({ error: { code: "invalid_request", details: { path } } });
    expect((await f.post("{")).status).toBe(400);
    expect((await f.client.getRun(id)).status).toBe("running");
  });
  it("exercises every declared response status through the shape pass", async () => {
    const f = await fixture(), id = await f.busy(), refusalId = await f.busy();
    const original = cancellation.cancelStudioRunWith;
    vi.spyOn(cancellation, "cancelStudioRunWith").mockImplementation((state, target, action) => target === refusalId
      ? Promise.reject(new StudioProtocolError("run_not_cancellable", "owned by another process", 409, { status: "running" }))
      : original(state, target, action));
    const { exerciseBulkCancel } = await import("@omega/studio-protocol");
    const statuses = new Set<number>();
    await exerciseBulkCancel(async (method, path, init = {}) => {
      const response = await fetch(f.server.url + path, { method, headers: {
        authorization: init.token === false ? "" : `Bearer ${f.server.token}`, "content-type": "application/json", ...init.headers
      }, body: JSON.stringify(init.body) });
      const body = await answer(response, response.status); statuses.add(response.status);
      return { status: response.status, body, text: JSON.stringify(body), headers: response.headers };
    }, id, refusalId);
    expect([...statuses].sort()).toEqual([200, 400, 401, 403, 404, 409]);
  });
  it("handles missing and empty threads and token/origin guards", async () => {
    const f = await fixture(), thread = await f.client.createThread({ entryId: "slow" });
    expect(await answer(await f.post({ threadId: thread.id, status: "all" }), 200)).toEqual({ cancelled: [], skipped: [], control: expect.objectContaining({ schema: "omega.run-control/v1", action: "cancel" }) });
    await answer(await f.post({ threadId: "missing", status: "all" }), 404);
    await answer(await f.post({ runIds: ["missing"] }, { authorization: "" }), 401);
    await answer(await f.post({ runIds: ["missing"] }, { origin: "https://foreign.invalid" }), 403);
  });
});
