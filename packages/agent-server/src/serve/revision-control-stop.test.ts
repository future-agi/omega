// Real loopback HTTP; deterministic authority/control doubles, not Studio persistence proof.
import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startRevisionControlServer, type RevisionControlOptions } from "./revision-control.js";

type Runtime = { deploymentId: string; revision: number; runtimeId: string; incarnation: string };
type Request = { runtime: Runtime; expectedAdmissionGeneration: number; opSeq: number; by: string; reason?: string; cancelInFlight?: boolean };
type StopState = { at: string; by: string; reason?: string; cancelInFlight: boolean } | null;
const runtime: Runtime = { deploymentId: "stop-fixture", revision: 2, runtimeId: "runtime-two", incarnation: "boot-two" };
const request: Request = { runtime, expectedAdmissionGeneration: 8, by: "operator", reason: "maintenance", cancelInFlight: true, opSeq: 1 };
const stopped = { at: "2026-11-16T00:00:00.000Z", by: "operator", reason: "maintenance", cancelInFlight: true };
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture(callbacks: "own" | "absent" | "inherited" = "own") {
  const bearer = randomUUID();
  let current = { protocol: 1 as const, phase: "active" as "active" | "prepared" | "ownership-lost", runtime,
    operationId: "activate-two", committedAdmissionGeneration: 8 };
  let value: StopState = null;
  const stop = vi.fn(async (_request: Request) => { value ??= stopped; return value; });
  const resume = vi.fn(async (_request: Request) => { value = null; return value; });
  const state = vi.fn(async () => current);
  const activate = vi.fn(async () => ({ ...current, phase: "active" as const }));
  const options = { host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(bearer).digest("hex")}`,
    ready: async () => ({ protocol: 1 as const, phase: "prepared" as const, runtime }), activate, state,
    ...(callbacks === "own" ? { stop, resume } : {}) };
  const inheritedRead = vi.fn(() => { throw new Error("inherited callback read"); });
  if (callbacks === "inherited") Object.setPrototypeOf(options, Object.defineProperties({}, {
    stop: { get: inheritedRead }, resume: { get: inheritedRead }
  }));
  const server = await startRevisionControlServer(options as RevisionControlOptions);
  cleanups.push(() => server.close(20));
  const post = (action: "stop" | "resume", body: unknown = action === "stop" ? request : { runtime, expectedAdmissionGeneration: 8, by: "operator", opSeq: 2 },
    headers: Record<string, string> = { authorization: `Bearer ${bearer}` }, method = "POST") =>
    fetch(`http://127.0.0.1:${server.port}/revision/${action}`, { method, headers: { "content-type": "application/json", ...headers },
      ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
  return { post, stop, resume, state, activate, inheritedRead, bearer, value: () => value,
    phase: (phase: typeof current.phase) => { current = { ...current, phase }; } };
}

describe("generation-fenced emergency stop transport", () => {
  it("returns injected stop/resume state and definitively refuses equal-sequence replays", async () => {
    const f = await fixture();
    for (const [index, action] of (["stop", "resume"] as const).entries()) {
      const body = { ...request, opSeq: index + 1 };
      const response = await f.post(action, body);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ stopped: action === "stop" ? stopped : null });
      const replay = await f.post(action, body);
      expect(replay.status).toBe(409);
      expect(await replay.json()).toEqual({ error: "stale_operation" });
    }
    expect(f.stop).toHaveBeenCalledExactlyOnceWith(request);
    expect(f.resume).toHaveBeenCalledExactlyOnceWith({ runtime, expectedAdmissionGeneration: 8, by: "operator", opSeq: 2 });
    expect(f.state).toHaveBeenCalledTimes(4);
    expect(f.activate).not.toHaveBeenCalled();
  });

  it("refuses wrong/missing bearer, stale generation and each wrong runtime field without invoking control", async () => {
    const f = await fixture();
    for (const action of ["stop", "resume"] as const) {
      for (const headers of [{}, { authorization: "Bearer wrong-fixture" }]) expect((await f.post(action, request, headers)).status).toBe(401);
      for (const generation of [7, 9]) expect((await f.post(action, { ...request, expectedAdmissionGeneration: generation })).status).toBe(409);
      for (const [field, value] of Object.entries({ deploymentId: "other", revision: 3, runtimeId: "other", incarnation: "other" })) {
        expect((await f.post(action, { ...request, runtime: { ...runtime, [field]: value } })).status).toBe(409);
      }
      for (const phase of ["prepared", "ownership-lost"] as const) {
        f.phase(phase);
        expect((await f.post(action)).status).toBe(409);
      }
      f.phase("active");
    }
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.value()).toBeNull();
  });

  it("requires own callbacks and POST, and validates the actor, reason, flag and fence", async () => {
    for (const callbacks of ["absent", "inherited"] as const) {
      const f = await fixture(callbacks);
      for (const action of ["stop", "resume"] as const) expect((await f.post(action)).status).toBe(404);
      expect(f.inheritedRead).not.toHaveBeenCalled();
      expect(f.state).not.toHaveBeenCalled();
    }
    const f = await fixture();
    for (const action of ["stop", "resume"] as const) {
      for (const body of [null, {}, { ...request, by: "" }, { ...request, by: "x".repeat(257) },
        { ...request, expectedAdmissionGeneration: -1 }, { ...request, expectedAdmissionGeneration: 1.5 },
        { ...request, expectedAdmissionGeneration: Number.MAX_SAFE_INTEGER }, { ...request, runtime: {} },
        { runtime, expectedAdmissionGeneration: 8, opSeq: 1, __proto__: { by: "inherited" } }]) {
        expect((await f.post(action, body)).status).toBe(400);
      }
      expect((await f.post(action, request, undefined, "GET")).status).toBe(405);
      expect((await f.post(action, request, { authorization: `Bearer ${f.bearer}`, origin: "https://browser.invalid" })).status).toBe(403);
    }
    for (const fields of [{ reason: "x".repeat(281) }, { reason: "line\nbreak" }, { reason: 1 }, { cancelInFlight: "true" }]) {
      expect((await f.post("stop", { ...request, ...fields })).status).toBe(400);
    }
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.resume).not.toHaveBeenCalled();
    expect((await f.post("stop", { ...request, reason: "é".repeat(280), cancelInFlight: false })).status).toBe(200);
    expect((await f.post("stop", { runtime, expectedAdmissionGeneration: 8, by: "operator", opSeq: 2 })).status).toBe(200);
    expect(f.stop).toHaveBeenLastCalledWith({ runtime, expectedAdmissionGeneration: 8, by: "operator", opSeq: 2 });
  });

  it("refuses an actor or reason that Studio would refuse with a fixed 400, before any opSeq is consumed", async () => {
    // Studio's deployment-stop rule: non-blank, at most 205 characters as recorded ("revision-control:" + by), and no
    // Cc/Cf/Cs/Zl/Zp character; a reason at most 280 characters under the same character rule.
    const f = await fixture();
    const fixed = { error: "invalid_stop_request", message: "The stop actor and reason must be bounded printable text" };
    const bad = ["x".repeat(189), "zero\u200bwidth", "bidi\u202eoverride", "tab\there", "   ", "line\u2028break", "lone\ud800half"];
    for (const action of ["stop", "resume"] as const) {
      for (const by of bad) {
        const response = await f.post(action, { ...request, by, opSeq: 1 });
        expect(response.status, `${action} ${JSON.stringify(by)}`).toBe(400);
        expect(await response.json()).toEqual(fixed); // Fixed text: the refused value is never echoed.
      }
    }
    for (const reason of ["zero\u200bwidth", "para\u2029sep", "bom\ufeff"]) {
      const response = await f.post("stop", { ...request, reason, opSeq: 1 });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(fixed);
    }
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.state).not.toHaveBeenCalled();
    // None of the refused calls consumed opSeq 1: the longest accepted actor still gets it.
    expect((await f.post("stop", { ...request, by: "x".repeat(188), opSeq: 1 })).status).toBe(200);
    expect(f.stop).toHaveBeenCalledExactlyOnceWith({ ...request, by: "x".repeat(188), opSeq: 1 });
  });

  it("does not disclose callback errors and permits a fresh sequence after failure", async () => {
    const f = await fixture();
    f.stop.mockRejectedValueOnce(new Error(f.bearer));
    const refused = await f.post("stop");
    expect(refused.status).toBe(409);
    expect(await refused.text()).not.toContain(f.bearer);
    expect((await f.post("stop", { ...request, opSeq: 2 })).status).toBe(200);
    expect(f.stop).toHaveBeenCalledTimes(2);
  });
});

// Fake timeout scheduling only; loopback I/O and state completion remain real.
describe("emergency stop deferred-state deadline", () => {
  for (const action of ["stop", "resume"] as const) {
    it(`${action} does not invoke control when state resolves after the 408 deadline`, async () => {
      const f = await fixture();
      if (action === "resume") await f.stop(request);
      f.stop.mockClear();
      const initial = f.value();
      const current = await f.state();
      f.state.mockClear();
      let releaseState!: () => void;
      const pendingState = new Promise<typeof current>(resolve => { releaseState = () => resolve(current); });
      let enteredState!: () => void;
      const stateEntered = new Promise<void>(resolve => { enteredState = resolve; });
      f.state.mockImplementationOnce(() => { enteredState(); return pendingState; });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const responsePending = f.post(action);
        await Promise.race([stateEntered, responsePending.then(response => {
          throw new Error(`Control responded ${response.status} before awaiting state`);
        })]);
        expect(f.state).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(5_000);
        const response = await responsePending;
        expect(response.status).toBe(408);
        expect(await response.json()).toEqual({ error: "request_timeout" });
        expect(f.stop).not.toHaveBeenCalled();
        expect(f.resume).not.toHaveBeenCalled();
        expect(f.value()).toBe(initial);
        releaseState();
        await pendingState;
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(f.stop).not.toHaveBeenCalled();
        expect(f.resume).not.toHaveBeenCalled();
        expect(f.activate).not.toHaveBeenCalled();
        expect(f.value()).toBe(initial);
      } finally {
        vi.useRealTimers();
        releaseState();
      }
    });
  }
});
