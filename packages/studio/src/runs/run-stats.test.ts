// GET /studio/v1/runs/stats: fixed-size run counts and worker capacity, computed in process, never per-run data.
import { afterEach, describe, expect, it } from "vitest";
import type { StudioRunListItem } from "@omega/studio-protocol";
import { startW5, type W5Server } from "../../e2e/run-protocol-project.js";

const servers: W5Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())); });
async function start(options: Parameters<typeof startW5>[0] = {}): Promise<W5Server> {
  const server = await startW5(options);
  servers.push(server);
  return server;
}
const stats = (w5: W5Server, query = "") => fetch(`${w5.server.url}/studio/v1/runs/stats${query}`, { headers: { authorization: `Bearer ${w5.server.token}` } });
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const running = (w5: W5Server, runId: string) => until(() => w5.client.getRun(runId), (run) => run.status === "running" && run.steps.length > 0, "running");

/** The rule the metrics mount used on the full list: terminal runs with createdAt <= updatedAt feed the lifecycle. */
function aggregate(runs: readonly StudioRunListItem[]) {
  const counts: Record<string, number> = {};
  let count = 0, sumSeconds = 0;
  for (const run of runs) {
    counts[run.status] = (counts[run.status] ?? 0) + 1;
    if (run.status === "succeeded" || run.status === "failed" || run.status === "cancelled") {
      const seconds = (Date.parse(run.updatedAt) - Date.parse(run.createdAt)) / 1000;
      if (Number.isFinite(seconds) && seconds >= 0) { count++; sumSeconds += seconds; }
    }
  }
  return { counts, count, sumSeconds };
}

describe("GET /studio/v1/runs/stats", { timeout: 40_000 }, () => {
  it("counts every status and the lifecycle exactly as the run list does, and holds no per-run data", async () => {
    const w5 = await start({ maxConcurrentRuns: 1 });
    const first = await w5.client.run({ entry: "slow", input: "SECRET-PROMPT-ONE" }, { background: true });
    const second = await w5.client.run({ entry: "slow", input: "SECRET-PROMPT-TWO" }, { background: true });
    const third = await w5.client.run({ entry: "slow", input: "SECRET-PROMPT-THREE" }, { background: true });
    await running(w5, first.id);
    await w5.client.cancel(third.id);
    const answer = await stats(w5);
    expect(answer.status).toBe(200);
    const body = await answer.json();
    const { counts, count, sumSeconds } = aggregate((await w5.client.listRuns()).runs);
    expect(body.runs).toEqual({ succeeded: 0, failed: 0, waiting: 0, running: 0, paused: 0, interrupted: 0, cancelled: 0, queued: 0, refused: 0, ...counts });
    expect(body.runs).toMatchObject({ running: 1, queued: 1, cancelled: 1 });
    expect(body.lifecycle.count).toBe(count);
    expect(body.lifecycle.sumSeconds).toBeCloseTo(sumSeconds, 6);
    expect(body.queue).toEqual({ pending: 1, running: 1 });
    const text = JSON.stringify(body);
    for (const forbidden of [first.id, second.id, third.id, "SECRET-PROMPT", "slow"]) expect(text).not.toContain(forbidden);
    expect(Object.keys(body).sort()).toEqual(["lifecycle", "queue", "runs", "workers"]);
  });

  it("reports worker capacity: --max-concurrent-runs 2 with 3 started runs", async () => {
    const w5 = await start({ maxConcurrentRuns: 2 });
    const started = [];
    for (const input of ["a", "b", "c"]) started.push(await w5.client.run({ entry: "slow", input }, { background: true }));
    await running(w5, started[0]!.id);
    await until(async () => (await (await stats(w5)).json()).runs.running, (value) => value === 2, "two running");
    const body = await (await stats(w5)).json();
    expect(body.workers).toEqual({ max: 2, active: 2, available: 0 });
    expect(body.queue).toEqual({ pending: 1, running: 2 });
  });

  it("an unlimited server has max and available null", async () => {
    const w5 = await start();
    const run = await w5.client.run({ entry: "slow", input: "x" }, { background: true });
    await running(w5, run.id);
    const body = await (await stats(w5)).json();
    expect(body.workers).toEqual({ max: null, active: 1, available: null });
  });

  it("takes no query parameter", async () => {
    const w5 = await start();
    for (const query of ["?limit=1", "?status=running", "?x=1"]) {
      const answer = await stats(w5, query);
      expect(answer.status, query).toBe(400);
      expect((await answer.json()).error.code).toBe("invalid_request");
    }
  });

  it("is a route of its own: `stats` is never read as a run id, and the client reads it", async () => {
    const w5 = await start();
    expect((await w5.client.getRunStats()).runs.queued).toBe(0);
    expect((await fetch(`${w5.server.url}/studio/v1/runs/stats`, { method: "DELETE", headers: { authorization: `Bearer ${w5.server.token}` } })).status).not.toBe(200);
  });
});
