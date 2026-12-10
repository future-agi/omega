import { readFile } from "node:fs/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import * as protocol from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startW5, type W5Server } from "../../e2e/run-protocol-project.js";
import * as stats from "./run-stats.js";

const servers: W5Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) await server.close();
});

async function start() {
  const w5 = await startW5();
  servers.push(w5);
  return w5;
}

function get(w5: W5Server, search = "") {
  return fetch(`${w5.server.url}/studio/v1/runs/analytics${search}`, {
    headers: { authorization: `Bearer ${w5.server.token}` }
  });
}

async function analytics(w5: W5Server, search = "") {
  const response = await get(w5, search);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toMatch(/^application\/json\b/);
  return protocol.parseStudioRunAnalytics(await response.json());
}

const run = (w5: W5Server, entry: string) => w5.client.run({ entry, input: {} });

describe("GET /studio/v1/runs/analytics", { timeout: 40_000 }, () => {
  it("serves the protocol fixture's window and includes its empty day buckets", async () => {
    const w5 = await start();
    await analytics(w5); // Gate the fixture read: the literal route does not exist at BASE.
    const fixtureUrl = new URL("../../../studio-protocol/fixtures/run-analytics.json", import.meta.url);
    const fixture = protocol.parseStudioRunAnalytics(JSON.parse(await readFile(fixtureUrl, "utf8")));
    const { since, until, bucket, by } = fixture.window;
    const answer = await analytics(w5, `?${new URLSearchParams({ since, until, bucket, by: by! })}`);
    expect(answer).toMatchObject({ window: fixture.window, read: 0, unreadable: 0, truncated: false, total: { runs: 0 } });
    expect(answer.buckets.map(({ start, end, total, groups }) => ({ start, end, runs: total.runs, groups })))
      .toEqual(fixture.buckets.map(({ start, end }) => ({ start, end, runs: 0, groups: [] })));
  });

  it("agrees with the public list, per-run totals and feedback reads, and with the stats status counts", async () => {
    const w5 = await start();
    const first = await run(w5, "talk");
    const second = await run(w5, "nested");
    await w5.client.addRunFeedback(first.id, { key: "quality", score: -3 });
    await w5.client.addRunFeedback(second.id, { key: "quality", score: true });
    const runs = (await w5.client.listRuns()).runs;
    expect(runs).toHaveLength(2);
    const times = runs.map((item) => Date.parse(item.createdAt));
    const query = { since: new Date(Math.min(...times)).toISOString(), until: new Date(Math.max(...times) + 1).toISOString(),
      bucket: "hour", by: "model" } as const;
    const answer = await analytics(w5, `?${new URLSearchParams(query)}`);
    const talk = (await protocol.getRunTotals(w5.client, first.id)).byModel ?? [];
    expect((await protocol.getRunTotals(w5.client, second.id)).byModel).toEqual([]);
    expect(talk.map(({ model }) => model)).toEqual(["w5-talk-function-deterministic"]);
    const groups = answer.buckets.flatMap(({ groups }) => groups);
    expect(groups.map(({ key, runs }) => ({ key, runs })).sort((a, b) => a.key.localeCompare(b.key)))
      .toEqual([{ key: "(none)", runs: 1 }, { key: "w5-talk-function-deterministic", runs: 1 }]);
    const [share] = talk, model = groups.find(({ key }) => key === share!.model)!;
    const tokens = ({ input, output, reasoning, total }: protocol.StudioTokenTotals) => ({ input, output, reasoning, total });
    expect(model.tokens).toEqual(tokens(share!.tokens));
    expect(model.cost).toEqual({ usd: share!.cost.usd, pricedCalls: share!.cost.pricedCalls,
      unpricedCalls: share!.cost.unpriced.reduce((sum, { calls }) => sum + calls, 0),
      unpriced: share!.cost.unpriced.map(({ model, reason, calls }) => ({ model, reason, calls })) });
    expect(answer.total.tokens).toEqual(tokens(share!.tokens));
    expect(answer).toMatchObject({ read: 2, unreadable: 0, truncated: false, total: { runs: 2 } });
    expect(answer.total.feedback).toEqual([{ key: "quality", count: 2, mean: -1 }]);
    expect(answer.total.statuses).toEqual((await w5.client.getRunStats()).runs);
  });

  it("rejects a bad bucket with a field error instead of looking up run id analytics", async () => {
    const response = await get(await start(), "?bucket=week");
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { details: { field: "bucket" } } });
  });

  it("lists the run-analytics capability", async () => {
    expect((await (await start()).client.info()).capabilities).toContain("run-analytics");
  });

  it("applies the window before the cut, reading only the newest two in-window runs", async () => {
    expect(stats.runAnalyticsLimit).toEqual({ maxRuns: protocol.STUDIO_RUN_ANALYTICS_MAX_RUNS, budgetMs: 10_000, concurrency: 8 });
    const w5 = await start();
    for (let i = 0; i < 4; i++) await run(w5, "flaky");
    const runs = (await w5.client.listRuns()).runs;
    const search = `?${new URLSearchParams({ since: runs[3]!.createdAt, until: runs[0]!.createdAt })}`;
    const events = vi.spyOn(w5.devStore.runStore.events, "list");
    const original = stats.runAnalyticsLimit.maxRuns;
    try {
      stats.runAnalyticsLimit.maxRuns = 2;
      const answer = await analytics(w5, search);
      expect(answer).toMatchObject({ truncated: true, maxRuns: 2, read: 2, total: { runs: 2 } });
      expect(new Set(events.mock.calls.map(([id]) => id))).toEqual(new Set(runs.slice(1, 3).map(({ id }) => id)));
      stats.runAnalyticsLimit.maxRuns = 3;
      expect(await analytics(w5, search)).toMatchObject({ truncated: false, read: 3 });
    } finally { stats.runAnalyticsLimit.maxRuns = original; }
  });

  it("keeps a listed run's status when the per-id stores no longer have the run", async () => {
    const w5 = await start();
    const listed = await run(w5, "talk");
    // list() still sees the original snapshot; both backing sources miss on get().
    vi.spyOn(w5.devStore.runs, "get").mockResolvedValue(undefined);
    vi.spyOn(w5.devStore.runStore.index, "get").mockResolvedValue(undefined);
    const answer = await analytics(w5, "?by=model");
    expect(answer).toMatchObject({ unreadable: 1, total: { runs: 1, statuses: { [listed.status]: 1 } } });
    expect(answer.buckets.flatMap(({ groups }) => groups)).toMatchObject([{ key: "(unknown)", runs: 1 }]);
  });

  it("counts a held run and leaves out a run deleted through the route", async () => {
    const w5 = await start();
    const held = await w5.client.run({ entry: "slow", input: "go" }, { background: true });
    const gone = await run(w5, "talk");
    expect(await w5.client.deleteRun(gone.id)).toEqual({ deleted: gone.id });
    const answer = await analytics(w5, "?by=status");
    expect(answer).toMatchObject({ read: 1, unreadable: 0, truncated: false,
      total: { runs: 1, statuses: { running: 1 }, finished: 0, latency: { timed: 0 } } });
    expect(answer.buckets.flatMap(({ groups }) => groups)).toMatchObject([{ key: "running", runs: 1 }]);
    expect((await w5.client.getRun(held.id)).status).toBe("running");
    w5.gate.open();
  });

  it("propagates event log errors other than not found", async () => {
    const w5 = await start();
    await run(w5, "flaky");
    vi.spyOn(w5.devStore.runStore.events, "list").mockRejectedValue(new Error("log read failed"));
    expect((await get(w5)).status).toBe(500);
  });

  it("bounds simultaneous event log reads", async () => {
    const w5 = await start();
    const ids = new Set<string>();
    for (let i = 0; i < 9; i++) ids.add((await run(w5, "flaky")).id);
    const events = w5.devStore.runStore.events, list = events.list.bind(events);
    let active = 0, peak = 0;
    const reads = vi.spyOn(events, "list").mockImplementation(async (...args) => {
      peak = Math.max(peak, ++active);
      try {
        // Hold the read across an event-loop turn so a Promise.all fan-out is observable.
        await nextTurn();
        return await list(...args);
      } finally { --active; }
    });
    expect((await analytics(w5)).read).toBe(ids.size);
    expect(new Set(reads.mock.calls.map(([id]) => id))).toEqual(ids);
    expect(peak).toBeLessThanOrEqual(8);
  });
});
