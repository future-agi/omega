// Revision overlap routes on the revision control server (the EE CoreOverlapTransport contract, on by default): GET
// /revision/overlap and POST /revision/overlap/{eligibility,tickets,tickets/cancel,barrier/close,barrier/release,commit,
// admission,drained}, behind the same control credential as /revision/activate. Without an overlap controller every overlap
// route is 404, exactly as before. Bodies are copied as typed own fields; any other key is 400. Commit is the existing
// admission CAS: it goes through activate() with the old runtime as the expected owner.
import { createHash, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { startRevisionControlServer } from "./revision-control.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const old = { deploymentId: "dep-1", revision: 1, runtimeId: "rt-old", incarnation: "boot-1" };
const candidate = { deploymentId: "dep-1", revision: 2, runtimeId: "rt-new", incarnation: "boot-2" };

async function fixture(withOverlap = true) {
  const token = randomUUID();
  const prepared = { protocol: 1, phase: "prepared", runtime: candidate } as const;
  const activate = vi.fn(async (request: { operationId: string }) => ({ protocol: 1, phase: "active", runtime: candidate, operationId: request.operationId, committedAdmissionGeneration: 4 }) as const);
  const overlap = {
    capability: vi.fn(async () => ({ present: true, store: { kind: "sqlite" as const, id: "store-1" } })),
    eligibility: vi.fn(async (_deploymentId: string) => ({ eligible: true as const, generation: 3 })),
    issueTicket: vi.fn(async (_given: unknown) => ({ issued: true as const, switchGeneration: 3, deadlineAt: 1 })),
    cancelTicket: vi.fn(async (_given: unknown) => true),
    closeBarrier: vi.fn(async (_given: unknown) => ({ closed: true as const, pendingTickets: 0 })),
    releaseBarrier: vi.fn(async (_given: unknown) => true),
    admission: vi.fn(async (_deploymentId: string) => ({ generation: 3, identity: "owner-key" })),
    drained: vi.fn(async (_deploymentId: string, _runtime: unknown) => true),
  };
  const server = await startRevisionControlServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    ready: async () => prepared, activate: activate as never, state: async () => prepared, ...(withOverlap ? { overlap } : {}) } as never);
  cleanups.push(() => server.close(50));
  const url = `http://127.0.0.1:${server.port}`;
  const post = (route: string, body: unknown, auth = true) => fetch(url + route, { method: "POST",
    headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const get = (route: string, auth = true) => fetch(url + route, { headers: auth ? { authorization: `Bearer ${token}` } : {} });
  return { overlap, activate, post, get };
}

it("overlap: GET /revision/overlap reports the capability; without an overlap controller it is 404; unauthenticated is 401", async () => {
  const f = await fixture();
  const res = await f.get("/revision/overlap");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ protocol: "b8a-revision-overlap", version: 1, present: true, store: { kind: "sqlite", id: "store-1" } });
  expect((await f.get("/revision/overlap", false)).status).toBe(401);
  const none = await fixture(false);
  expect((await none.get("/revision/overlap")).status).toBe(404);
  expect((await none.post("/revision/overlap/tickets", { deploymentId: "dep-1" })).status).toBe(404);
});

it("overlap: tickets, cancel, barrier close and release copy Core's shapes exactly and pass the controller's reply through", async () => {
  const f = await fixture();
  const issue = { deploymentId: "dep-1", requestId: "req-1", runtime: old, bodyTimeoutMs: 30_000 };
  const r1 = await f.post("/revision/overlap/tickets", issue);
  expect(r1.status).toBe(200);
  expect(await r1.json()).toEqual({ issued: true, switchGeneration: 3, deadlineAt: 1 });
  expect(f.overlap.issueTicket).toHaveBeenLastCalledWith(issue);
  expect(await (await f.post("/revision/overlap/tickets/cancel", { deploymentId: "dep-1", requestId: "req-1" })).json()).toEqual({ cancelled: true });
  const close = { deploymentId: "dep-1", switchId: "sw-1", expectedGeneration: 3, oldRuntime: old };
  expect(await (await f.post("/revision/overlap/barrier/close", close)).json()).toEqual({ closed: true, pendingTickets: 0 });
  expect(f.overlap.closeBarrier).toHaveBeenLastCalledWith(close);
  expect(await (await f.post("/revision/overlap/barrier/release", { deploymentId: "dep-1", switchId: "sw-1" })).json()).toEqual({ released: true });
});

it("overlap: eligibility, admission and drained answer value-free shapes", async () => {
  const f = await fixture();
  expect(await (await f.post("/revision/overlap/eligibility", { deploymentId: "dep-1" })).json()).toEqual({ eligible: true, generation: 3 });
  expect(await (await f.post("/revision/overlap/admission", { deploymentId: "dep-1" })).json()).toEqual({ generation: 3, identity: "owner-key" });
  expect(await (await f.post("/revision/overlap/drained", { deploymentId: "dep-1", runtime: old })).json()).toEqual({ drained: true });
  expect(f.overlap.drained).toHaveBeenLastCalledWith("dep-1", old);
});

it("overlap: commit is the admission CAS through activate (switchId as the operation, the old runtime as the expected owner)", async () => {
  const f = await fixture();
  const commit = { deploymentId: "dep-1", switchId: "sw-1", expectedGeneration: 3, oldRuntime: old, candidate };
  const res = await f.post("/revision/overlap/commit", commit);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ committed: true, generation: 4 });
  expect(f.activate).toHaveBeenLastCalledWith({ operationId: "sw-1", runtime: candidate, expectedAdmissionGeneration: 3, expectedOwner: old });
  f.activate.mockRejectedValueOnce(new Error("lost the CAS"));
  expect(await (await f.post("/revision/overlap/commit", commit)).json()).toEqual({ committed: false, reason: "conflict" });
});

it("overlap: an unknown key, a bad field, a wrong method or media type is refused before the controller runs; a controller failure is 409", async () => {
  const f = await fixture();
  const issue = { deploymentId: "dep-1", requestId: "req-1", runtime: old, bodyTimeoutMs: 30_000 };
  for (const bad of [{ ...issue, extra: 1 }, { ...issue, runtime: { ...old, revision: 0 } }, { ...issue, bodyTimeoutMs: 0 }, { ...issue, requestId: "" }]) {
    expect((await f.post("/revision/overlap/tickets", bad)).status, JSON.stringify(bad)).toBe(400);
  }
  expect((await f.post("/revision/overlap/commit", { deploymentId: "dep-1", switchId: "sw-1", expectedGeneration: -1, oldRuntime: old, candidate })).status).toBe(400);
  expect(f.overlap.issueTicket).not.toHaveBeenCalled();
  expect((await f.get("/revision/overlap/tickets")).status).toBe(405);
  expect((await f.post("/revision/overlap/nope", {})).status).toBe(404);
  f.overlap.closeBarrier.mockRejectedValueOnce(new Error("store busy"));
  expect((await f.post("/revision/overlap/barrier/close", { deploymentId: "dep-1", switchId: "sw-1", expectedGeneration: 3, oldRuntime: old })).status).toBe(409);
});
