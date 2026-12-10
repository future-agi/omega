import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "wait-token-1234567890";
const experiment = (status: string, done: number) => ({ protocol: "studio-experiments/1", id: "exp-1", name: "n", status, total: 3, done, results: [] });
interface Wait { wait(id: unknown, options?: Record<string, unknown>): Promise<Record<string, unknown>> }

function recorder(answers: { status: number; body: unknown }[]) {
  const calls: { url: string; method: string; auth: string | null; signal: unknown }[] = [];
  const client = connect(BASE, { token: TOKEN, fetch: async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", auth: new Headers(init?.headers).get("authorization"), signal: init?.signal });
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)]!;
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  } });
  return { calls, experiments: (client as unknown as { experiments: Wait }).experiments };
}

describe("experiments.wait", () => {
  it("reads the experiment and returns it once its status is not running", async () => {
    const { calls, experiments } = recorder([{ status: 200, body: experiment("running", 0) }, { status: 200, body: experiment("running", 2) }, { status: 200, body: experiment("completed", 3) }]);
    expect(await experiments.wait("exp /1", { intervalMs: 1 })).toEqual(experiment("completed", 3));
    expect(calls.map((call) => [call.method, call.url, call.auth])).toEqual(Array.from({ length: 3 }, () => ["GET", `${BASE}/studio/v1/experiments/exp%20%2F1`, `Bearer ${TOKEN}`]));
  });

  it("returns an interrupted experiment too, and one that is already finished after one read", async () => {
    expect((await recorder([{ status: 200, body: experiment("interrupted", 1) }]).experiments.wait("exp-1", { intervalMs: 1 })).status).toBe("interrupted");
    const { calls, experiments } = recorder([{ status: 200, body: experiment("completed", 3) }]);
    await experiments.wait("exp-1");
    expect(calls).toHaveLength(1);
  });

  it("waits longer between reads each time, up to a ceiling", async () => {
    const stamps: number[] = [];
    const client = connect(BASE, { token: TOKEN, fetch: async () => { stamps.push(Date.now()); return new Response(JSON.stringify(experiment(stamps.length < 5 ? "running" : "completed", 0)), { status: 200, headers: { "content-type": "application/json" } }); } });
    await (client as unknown as { experiments: Wait }).experiments.wait("exp-1", { intervalMs: 20, maxIntervalMs: 40 });
    const gaps = stamps.slice(1).map((stamp, index) => stamp - stamps[index]!);
    expect(gaps[0]!).toBeGreaterThanOrEqual(15);
    expect(gaps[2]!).toBeGreaterThanOrEqual(gaps[0]!);
    expect(Math.max(...gaps)).toBeLessThan(150);
  });

  it("raises wait_timeout naming the experiment and its progress when time runs out", async () => {
    const { experiments } = recorder([{ status: 200, body: experiment("running", 1) }]);
    const error = await experiments.wait("exp-1", { timeoutMs: 40, intervalMs: 5 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RemoteAgentError);
    expect([(error as RemoteAgentError).status, (error as RemoteAgentError).code]).toEqual([null, "wait_timeout"]);
    expect((error as Error).message).toMatch(/exp-1.*1 of 3/);
  });

  it("stops at once when the signal aborts, and passes it to each read", async () => {
    const { calls, experiments } = recorder([{ status: 200, body: experiment("running", 0) }]);
    const controller = new AbortController();
    const waiting = experiments.wait("exp-1", { intervalMs: 1000, signal: controller.signal });
    setTimeout(() => controller.abort(new Error("enough")), 20);
    await expect(waiting).rejects.toThrow("enough");
    expect(calls[0]!.signal).toBe(controller.signal);
    await expect(experiments.wait("exp-1", { signal: controller.signal })).rejects.toThrow("enough");
  });

  it.each([[401, "unauthorized"], [403, "forbidden"], [404, "experiment_not_found"]] as const)("raises the client's typed error for %i without the token, after one read", async (status, code) => {
    const { calls, experiments } = recorder([{ status, body: { error: { code, message: `refused ${TOKEN}` } } }]);
    const error = await experiments.wait("exp-1", { intervalMs: 1 }).catch((caught: unknown) => caught);
    expect([(error as RemoteAgentError).status, (error as RemoteAgentError).code]).toEqual([status, code]);
    expect(String((error as Error).message)).not.toContain(TOKEN);
    expect(calls).toHaveLength(1);
  });

  it("refuses a bad id or option before any request", async () => {
    const { calls, experiments } = recorder([{ status: 200, body: experiment("completed", 3) }]);
    for (const [id, options] of [["", {}], [5, {}], ["exp-1", { timeoutMs: 0 }], ["exp-1", { timeoutMs: "1" }], ["exp-1", { intervalMs: -1 }], ["exp-1", { intervalMs: 50, maxIntervalMs: 10 }]] as const) {
      await expect(experiments.wait(id, options)).rejects.toMatchObject({ code: "invalid_request" });
    }
    expect(calls).toHaveLength(0);
  });
});

describe("experiments.wait timing", () => {
  it("does not poll in a loop when an interval is longer than a timer can hold", async () => {
    const { calls, experiments } = recorder([{ status: 200, body: experiment("running", 0) }]);
    await experiments.wait("exp-1", { timeoutMs: 150, intervalMs: 3e9, maxIntervalMs: 3e9 }).catch(() => undefined);
    expect(calls.length).toBeLessThan(5);
  });

  it("stops at once when the signal is already aborted after a read", async () => {
    const controller = new AbortController();
    const client = connect(BASE, { token: TOKEN, fetch: async () => { queueMicrotask(() => controller.abort(new Error("late stop"))); return new Response(JSON.stringify(experiment("running", 0)), { status: 200, headers: { "content-type": "application/json" } }); } });
    const began = Date.now();
    await expect((client as unknown as { experiments: Wait }).experiments.wait("exp-1", { intervalMs: 1500, signal: controller.signal })).rejects.toThrow("late stop");
    expect(Date.now() - began).toBeLessThan(1000);
  });
});
