// Review regressions: deterministic real HTTP/SQLite, with explicit injected cancellation refusals.
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkResponse, StudioProtocolError, studioOpenApiDocument, type StudioReceiptList } from "@omega/studio-protocol";
import { exerciseBulkCancel } from "@omega/studio-protocol";
import { startW5, type W5Server } from "../../e2e/run-protocol-project.js";
import * as cancellation from "./cancel.js";

const servers: W5Server[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(servers.splice(0).map(s => s.close())); });
async function fixture() {
  const f = await startW5({ maxRequestBodyBytes: 4096 }); servers.push(f);
  const thread = await f.client.createThread({ entryId: "slow" });
  const busy = async () => (await f.client.runOnThread(thread.id,
    { input: "hold", afterSeconds: 60, multitaskStrategy: "enqueue" }, { background: true })).id;
  const post = (body: unknown) => fetch(f.server.url + "/studio/v1/runs/cancel", {
    method: "POST", headers: { authorization: `Bearer ${f.server.token}`, "content-type": "application/json" }, body: JSON.stringify(body)
  });
  const receipts = async () => {
    const response = await fetch(f.server.url + "/studio/v1/receipts", { headers: { authorization: `Bearer ${f.server.token}` } });
    return (await response.json() as StudioReceiptList).receipts.filter(r => r.operationId === "cancelRuns");
  };
  return { ...f, thread, busy, post, receipts };
}

describe("bulk cancel review regressions", { timeout: 40_000 }, () => {
  it.each(["interrupt", "rollback"] as const)("receipts each successful %s without a duplicate generic receipt", async action => {
    const f = await fixture(), a = await f.busy(), b = await f.busy();
    const response = await f.post({ runIds: [b, a], action });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cancelled: [b, a], skipped: [], control: expect.objectContaining({ schema: "omega.run-control/v1", action: "cancel" }) });
    const receipts = await f.receipts();
    expect(receipts).toHaveLength(2);
    expect(receipts.map(r => r.runId)).toEqual([a, b]);
    for (const receipt of receipts) expect(receipt).toMatchObject({
      action: "run.cancel", threadId: f.thread.id, detail: { status: "cancelled" }
    });
    expect(response.headers.get("studio-receipt-id")).toBe(receipts[0]!.id);
    if (action === "interrupt") {
      expect((await f.post({ runIds: [a, b] })).status).toBe(200);
      expect(await f.receipts()).toEqual(receipts); // Skips write no new receipts.
    }
  });

  it.each(["interrupt", "rollback"] as const)("keeps the first %s receipt when a later cancellation refuses", async action => {
    const f = await fixture(), a = await f.busy(), b = await f.busy();
    const original = cancellation.cancelStudioRunWith;
    vi.spyOn(cancellation, "cancelStudioRunWith").mockImplementation((state, id, mode) => id === b
      ? Promise.reject(new StudioProtocolError("run_not_cancellable", "injected refusal", 409, { status: "running" }))
      : original(state, id, mode));
    const response = await f.post({ runIds: [a, b], action });
    expect(response.status).toBe(409);
    expect(await f.receipts()).toEqual([expect.objectContaining({
      runId: a, threadId: f.thread.id, action: "run.cancel", detail: { status: "cancelled", control: expect.objectContaining({ scope: "run", target: a, action: "cancel" }) }
    })]);
    expect((await f.client.getRun(b)).status).toBe("queued");
  });

  it("shape-checks every declared bulk status including bounded bodies and injected timeout", async () => {
    const f = await fixture(), id = await f.busy(), refusalId = await f.busy(), timeoutId = await f.busy();
    const original = cancellation.cancelStudioRunWith;
    vi.spyOn(cancellation, "cancelStudioRunWith").mockImplementation((state, target, action) => {
      if (target === refusalId) return Promise.reject(new StudioProtocolError("run_not_cancellable", "injected refusal", 409));
      if (target === timeoutId) return Promise.reject(new StudioProtocolError("run_failed", "injected cancel deadline", 503));
      return original(state, target, action);
    });
    const document = studioOpenApiDocument(), statuses = new Set<number>();
    await exerciseBulkCancel(async (method, path, init = {}) => {
      const response = await fetch(f.server.url + path, { method, headers: {
        authorization: init.token === false ? "" : `Bearer ${f.server.token}`, "content-type": "application/json", ...init.headers
      }, body: JSON.stringify(init.body) });
      const text = await response.text();
      expect(checkResponse(document, "post", path, response.status, response.headers.get("content-type")!, text)).toMatchObject({ ok: true });
      statuses.add(response.status);
      return { status: response.status, body: JSON.parse(text), text, headers: response.headers };
    }, id, refusalId, { timeoutRunId: timeoutId, maxBodyBytes: 4096 });
    expect([...statuses].sort()).toEqual([200, 400, 401, 403, 404, 409, 413, 503]);
    const declared = Object.keys(document.paths["/studio/v1/runs/cancel"]!.post!.responses).map(Number).sort();
    expect([...statuses].sort()).toEqual(declared);
  });
});
