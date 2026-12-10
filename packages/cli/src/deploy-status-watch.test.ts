import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, parseDeployArgs } from "./deploy-command.js";
import { deployRemoteCommand } from "./deploy-remote.js";

const BASE = "https://cp.example/omega/api";
const COLLECTION = `${BASE}/workspace/deployments`;
const ENDPOINT = `${COLLECTION}/dep-123`;
const ENV = { OMEGA_CONTROL_PLANE_TOKEN: "fixture" };
const VIEW = {
  id: "dep-123", name: "sample", revision: 2, status: "building", url: null,
  studioUrl: null, message: null, liveRevision: null as number | null,
  urlReach: null, urlNote: null
};
const LIVE = { ...VIEW, status: "live", liveRevision: 2 };
const ARGS = ["status", "--control-plane", BASE, "--name", "sample"];
function json(value: unknown) {
  return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
}
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { env: ENV, print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); } } };
}
function transport(sequence: readonly (typeof VIEW)[]) {
  let index = 0;
  const times: number[] = [];
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    if (String(input) === COLLECTION) return json({ deployments: [VIEW] });
    if (String(input) === ENDPOINT) {
      times.push(Date.now());
      return json(sequence[Math.min(index++, sequence.length - 1)]);
    }
    throw new Error("Unexpected fixture request");
  });
  return { times, fetchSpy };
}
function start(extra: string[] = [], signal?: AbortSignal) {
  const run = capture();
  // Exercise the remote seam independently of the separately owned parser handoff.
  const parsed = { ...parseDeployArgs([...ARGS, ...extra], "/", ENV), watch: true };
  return { ...run, result: deployRemoteCommand(parsed, run.io, undefined, signal) };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("remote deployment status watch", () => {
  it("prints building then live, returns zero, and polls only the selected detail", async () => {
    const client = transport([VIEW, LIVE]);
    const run = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(run.out).toEqual(["sample: revision 2 building"]);
    await vi.advanceTimersByTimeAsync(1999);
    expect(client.times).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await run.result).toBe(0);
    expect(run.out).toEqual(["sample: revision 2 building", "sample: revision 2 live"]);
    expect(client.fetchSpy.mock.calls.map(([url]) => String(url))).toEqual([COLLECTION, ENDPOINT, ENDPOINT]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("prints failure once and returns one without another poll", async () => {
    const client = transport([{ ...VIEW, status: "failed" }]);
    const run = start();
    expect(await run.result).toBe(1);
    expect(run.out).toEqual(["sample: revision 2 failed"]);
    expect(client.times).toEqual([0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds the entire watch by --timeout and returns 124", async () => {
    transport([VIEW]);
    const run = start(["--timeout", "3"]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await run.result).toBe(124);
    expect(run.out).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("defaults to a 600-second total deadline", async () => {
    transport([VIEW]);
    const run = start();
    let finished = false;
    void run.result.then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(599999);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await run.result).toBe(124);
  });

  it("prints one compact JSON object per change", async () => {
    transport([VIEW, LIVE]);
    const run = start(["--json"]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await run.result).toBe(0);
    expect(run.out).toHaveLength(2);
    for (const line of run.out) expect(line).not.toContain("\n");
    expect(run.out.map((line) => JSON.parse(line))).toMatchObject([
      { deployment: { status: "building", revision: 2 } },
      { deployment: { status: "live", revision: 2 } }
    ]);
  });

  it("suppresses unchanged polls but prints revision changes", async () => {
    transport([VIEW, VIEW, { ...VIEW, revision: 3 }, { ...LIVE, revision: 3, liveRevision: 3 }]);
    const run = start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(run.out).toEqual(["sample: revision 2 building"]);
    await vi.advanceTimersByTimeAsync(4000);
    expect(run.out).toEqual(["sample: revision 2 building", "sample: revision 3 building"]);
    await vi.advanceTimersByTimeAsync(8000);
    expect(await run.result).toBe(0);
    expect(run.out).toHaveLength(3);
  });

  it("backs off 2, 4, 8, 10 seconds and stays capped at 10", async () => {
    const client = transport([VIEW, VIEW, VIEW, VIEW, VIEW, LIVE]);
    const run = start();
    await vi.advanceTimersByTimeAsync(34000);
    expect(await run.result).toBe(0);
    expect(client.times).toEqual([0, 2000, 6000, 14000, 24000, 34000]);
    expect(run.out).toHaveLength(2);
  });

  it("aborts a sleeping watch with 130 and removes timers and listeners", async () => {
    const client = transport([VIEW]);
    const controller = new AbortController();
    const listeners = process.listenerCount("SIGINT");
    const run = start([], controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect(await run.result).toBe(130);
    expect(vi.getTimerCount()).toBe(0);
    expect(process.listenerCount("SIGINT")).toBe(listeners);
    await vi.advanceTimersByTimeAsync(10000);
    expect(client.times).toEqual([0]);
  });

  it("does not request anything for an already aborted signal", async () => {
    const client = transport([VIEW]);
    const controller = new AbortController();
    controller.abort();
    expect(await start([], controller.signal).result).toBe(130);
    expect(client.fetchSpy).not.toHaveBeenCalled();
  });

  it("maps Ctrl+C to an abort and removes its own SIGINT listener", async () => {
    transport([VIEW]);
    const before = process.listeners("SIGINT");
    const run = start();
    await vi.advanceTimersByTimeAsync(0);
    const listener = process.listeners("SIGINT").find((item) => !before.includes(item));
    expect(listener).toBeDefined();
    listener!.call(process, "SIGINT");
    expect(await run.result).toBe(130);
    expect(process.listeners("SIGINT")).toEqual(before);
  });

  it.each(["timeout", "abort"])("stops an in-flight lookup on %s", async (mode) => {
    let signal: AbortSignal | null | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      signal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        signal!.addEventListener("abort", () => reject(new Error("fixture interrupted")), { once: true });
      });
    });
    const controller = new AbortController();
    const run = start(["--timeout", "1"], controller.signal);
    if (mode === "timeout") await vi.advanceTimersByTimeAsync(1000);
    else controller.abort();
    expect(await run.result).toBe(mode === "timeout" ? 124 : 130);
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not retry a refused request and cleans up after errors", async () => {
    const client = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 429 }));
    const before = process.listenerCount("SIGINT");
    await expect(start().result).rejects.toThrow("(429)");
    expect(client).toHaveBeenCalledTimes(1);
    expect(process.listenerCount("SIGINT")).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("status watch parser handoff", () => {
  it("accepts remote watch with JSON through the public command", async () => {
    transport([VIEW, LIVE]);
    const run = capture();
    const result = deployCommand([...ARGS, "--watch", "--json"], run.io);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await result).toBe(0);
    expect(run.out).toHaveLength(2);
    expect(run.err).toEqual([]);
  });

  it("refuses local status watch before any transport", async () => {
    const client = transport([VIEW]);
    expect(() => parseDeployArgs(["status", "--local-docker", "--watch"], "/", {})).toThrow("--watch");
    const run = capture();
    expect(await deployCommand(["status", "--local-docker", "--watch"], run.io)).not.toBe(0);
    expect(run.err.join("\n")).toContain("--watch");
    expect(client.fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps the existing local deploy watch restrictions", () => {
    // composed-after: M1
    expect(parseDeployArgs(["--local-docker", "--unmanaged", "--watch"], "/", {}).watch).toBe(true);
    expect(() => parseDeployArgs(["--local-docker", "--watch", "--json"], "/", {})).toThrow("--watch");
    expect(() => parseDeployArgs(["teardown", "--local-docker", "--watch"], "/", {})).toThrow("--watch");
    expect(() => parseDeployArgs(["--control-plane", BASE, "--watch"], "/", ENV)).toThrow("--watch");
  });

  it("preserves one-shot detail plus health output when watch is absent", async () => {
    const health = { health: { status: "ok", httpStatus: 200, revision: 2, checkedAt: "2026-11-16T00:00:00Z" }, liveRevision: 2 };
    const client = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === COLLECTION) return json({ deployments: [LIVE] });
      if (String(input) === ENDPOINT) return json(LIVE);
      if (String(input) === `${ENDPOINT}/health`) return json(health);
      throw new Error("Unexpected fixture request");
    });
    const run = capture();
    expect(await deployCommand([...ARGS, "--json"], run.io)).toBe(0);
    expect(run.out).toHaveLength(1);
    expect(JSON.parse(run.out[0]!)).toMatchObject({ deployment: LIVE, ...health });
    expect(client).toHaveBeenCalledTimes(3);
  });
});
