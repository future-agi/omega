import { setTimeout as sleep } from "node:timers/promises";
import { parseStudioRunAnalytics } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startW5, type W5Server } from "../../e2e/run-protocol-project.js";
import { runAnalyticsLimit } from "./run-stats.js";

const servers: W5Server[] = [];
const seam = { ...runAnalyticsLimit };
afterEach(async () => {
  vi.restoreAllMocks();
  Object.assign(runAnalyticsLimit, seam);
  for (const server of servers.splice(0)) await server.close();
});

/** Three finished runs; one totals read at a time, so each stop is observable between reads. */
async function threeRuns() {
  const w5 = await startW5();
  servers.push(w5);
  for (let i = 0; i < 3; i++) await w5.client.run({ entry: "flaky", input: {} });
  Object.assign(runAnalyticsLimit, { concurrency: 1 });
  return { w5, runs: (await w5.client.listRuns()).runs };
}

const url = (w5: W5Server) => `${w5.server.url}/studio/v1/runs/analytics`;
const headers = (w5: W5Server) => ({ authorization: `Bearer ${w5.server.token}` });

describe("run analytics stops reading totals early", { timeout: 40_000 }, () => {
  it("starts no further totals read once the client is gone", async () => {
    const { w5 } = await threeRuns();
    const closed = new Promise<void>((resolve) => w5.server.server.on("request", (req, res) => {
      if (req.url?.startsWith("/studio/v1/runs/analytics")) res.once("close", resolve);
    }));
    const client = new AbortController();
    const events = w5.devStore.runStore.events, list = events.list.bind(events);
    const reads = vi.spyOn(events, "list").mockImplementation(async (...args) => {
      if (reads.mock.calls.length === 1) { client.abort(); await closed; }
      return list(...args);
    });
    await expect(fetch(url(w5), { headers: headers(w5), signal: client.signal })).rejects.toThrow();
    await closed;
    await sleep(200); // Room for any read the handler would still start.
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("answers the newest prefix read within the time budget as truncated", async () => {
    const { w5, runs } = await threeRuns();
    Object.assign(runAnalyticsLimit, { budgetMs: 1_000 });
    const real = Date.now.bind(Date);
    let skew = 0;
    vi.spyOn(Date, "now").mockImplementation(() => real() + skew);
    const events = w5.devStore.runStore.events, list = events.list.bind(events);
    // The first read spends the whole budget.
    const reads = vi.spyOn(events, "list").mockImplementation(async (...args) => { skew += 1_000; return list(...args); });
    const response = await fetch(url(w5), { headers: headers(w5) });
    expect(response.status).toBe(200);
    const answer = parseStudioRunAnalytics(await response.json());
    expect(answer).toMatchObject({ truncated: true, read: 1, unreadable: 0, total: { runs: 1 } });
    expect(reads.mock.calls.map(([id]) => id)).toEqual([runs[0]!.id]);
  });
});
