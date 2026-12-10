// Real loopback listener, deterministic authority/control doubles; cloud-only execution.
import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startRevisionControlServer, type StopState } from "./revision-control.js";

const runtime = { deploymentId: "sequence-fixture", revision: 1, runtimeId: "runtime-one", incarnation: "boot-one" };
const request = { runtime, expectedAdmissionGeneration: 3, by: "operator", opSeq: 1 };
const stopped = { at: "2026-11-16T00:00:00.000Z", by: "operator", cancelInFlight: false };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
async function fixture(generation = 3) {
  const bearer = randomUUID();
  let value: StopState = null;
  const stop = vi.fn(async () => { value = stopped; return value; });
  const resume = vi.fn(async () => { value = null; return value; });
  const current = { protocol: 1 as const, phase: "active" as const, runtime,
    operationId: "bootstrap-boot-one", committedAdmissionGeneration: generation };
  const state = vi.fn(async () => current);
  const server = await startRevisionControlServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(bearer).digest("hex")}`,
    ready: async () => ({ protocol: 1, phase: "prepared", runtime }),
    activate: async () => current, state, stop, resume });
  cleanups.push(() => server.close(0));
  const post = (action: "stop" | "resume", body: unknown, credential = bearer) =>
    fetch(`http://127.0.0.1:${server.port}/revision/${action}`, { method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { post, stop, resume, state, value: () => value,
    requestSeen: () => new Promise<void>(resolve => server.server.once("request", () => resolve())) };
}

describe("runtime operation-sequence fence", () => {
  it("accepts increasing operations and refuses stale/equal operations across both verbs", async () => {
    const f = await fixture();
    expect((await f.post("resume", { ...request, opSeq: 2 })).status).toBe(200);
    expect((await f.post("stop", { ...request, opSeq: 4 })).status).toBe(200);
    for (const action of ["stop", "resume"] as const) for (const opSeq of [1, 2, 3, 4]) {
      const response = await f.post(action, { ...request, opSeq });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "stale_operation" });
    }
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(f.resume).toHaveBeenCalledTimes(1);
    expect(f.value()).toEqual(stopped);
    expect((await f.post("resume", { ...request, opSeq: 5 })).status).toBe(200);
    expect(f.value()).toBeNull();
  });

  it("requires a positive safe integer and does not consume sequences before authentication/generation checks", async () => {
    const f = await fixture();
    for (const opSeq of [undefined, null, 0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
      expect((await f.post("stop", { ...request, opSeq })).status).toBe(400);
    }
    expect((await f.post("stop", { ...request, opSeq: 100 }, "wrong-fixture")).status).toBe(401);
    for (const expectedAdmissionGeneration of [2, 4]) {
      expect((await f.post("stop", { ...request, opSeq: 100, expectedAdmissionGeneration })).status).toBe(409);
    }
    expect((await f.post("stop", { ...request, opSeq: 100, runtime: { ...runtime, incarnation: "other" } })).status).toBe(409);
    expect(f.stop).not.toHaveBeenCalled();
    expect((await f.post("stop", request)).status).toBe(200);
    expect((await f.post("resume", { ...request, opSeq: Number.MAX_SAFE_INTEGER })).status).toBe(200);
  });

  it("a restarted listener resets its sequence while the new generation rejects old deliveries", async () => {
    const old = await fixture();
    expect((await old.post("stop", { ...request, opSeq: 50 })).status).toBe(200);
    const restarted = await fixture(4);
    const oldDelivery = await restarted.post("resume", { ...request, opSeq: 51 });
    expect(oldDelivery.status).toBe(409);
    expect(await oldDelivery.json()).toEqual({ error: "activation_conflict" });
    expect(restarted.resume).not.toHaveBeenCalled();
    expect((await restarted.post("stop", { ...request, expectedAdmissionGeneration: 4 })).status).toBe(200);
    expect(restarted.stop).toHaveBeenCalledTimes(1);
  });

  it("does not reuse a sequence after an uncertain callback failure", async () => {
    const f = await fixture();
    f.stop.mockRejectedValueOnce(new Error("fixture failure"));
    expect((await f.post("stop", request)).status).toBe(409);
    const replay = await f.post("stop", request);
    expect(await replay.json()).toEqual({ error: "stale_operation" });
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect((await f.post("stop", { ...request, opSeq: 2 })).status).toBe(200);
  });

  it.each(["stop", "resume"] as const)("releases a timed-out %s authority read that never settles", async action => {
    const f = await fixture(), entered = barrier();
    f.state.mockImplementationOnce(() => { entered.release(); return new Promise(() => undefined); });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const first = f.post(action, request);
      await entered.promise;
      await vi.advanceTimersByTimeAsync(5_000);
      const expired = await first;
      expect(expired.status).toBe(408);
      expect(await expired.json()).toEqual({ error: "request_timeout" });
      expect(f.stop).not.toHaveBeenCalled();
      expect(f.resume).not.toHaveBeenCalled();
      expect((await f.post("stop", { ...request, opSeq: 2 })).status).toBe(200);
      expect(f.state).toHaveBeenCalledTimes(2);
      expect(f.stop).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("keeps serialization after an already-started callback's response expires", async () => {
    const f = await fixture(), entered = barrier(), release = barrier();
    const resume = f.resume.getMockImplementation()!;
    f.resume.mockImplementationOnce(async () => { entered.release(); await release.promise; return resume(); });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const older = f.post("resume", request);
      await entered.promise;
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await older).status).toBe(408);
      const seen = f.requestSeen(), newer = f.post("stop", { ...request, opSeq: 2 });
      await seen;
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.state).toHaveBeenCalledTimes(1);
      expect(f.stop).not.toHaveBeenCalled();
      release.release();
      expect((await newer).status).toBe(200);
      expect(f.value()).toEqual(stopped);
    } finally { release.release(); vi.useRealTimers(); }
  });

  it("serializes callbacks so an already-running older resume cannot finish after a newer stop", async () => {
    const f = await fixture(), entered = barrier(), release = barrier();
    const resume = f.resume.getMockImplementation()!;
    f.resume.mockImplementationOnce(async () => { entered.release(); await release.promise; return resume(); });
    const older = f.post("resume", request);
    await entered.promise;
    const seen = f.requestSeen(), newer = f.post("stop", { ...request, opSeq: 2 });
    try {
      await seen;
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.stop).not.toHaveBeenCalled();
      release.release();
      expect((await older).status).toBe(200);
      expect((await newer).status).toBe(200);
      expect(f.value()).toEqual(stopped);
    } finally { release.release(); await older; await newer; }
  });
});
