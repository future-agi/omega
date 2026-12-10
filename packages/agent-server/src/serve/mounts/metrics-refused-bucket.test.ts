import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";

// /metrics reads Studio's run stats. A stats upstream older than the refused status sends eight counts: the scrape answers
// 200 with the eight status gauges. A refused run's count is exported beside them while there is one.

const TOKEN = Buffer.alloc(32, 5).toString("base64url");
const PRIVATE = Buffer.alloc(32, 6).toString("base64url");
const EIGHT = { succeeded: 2, failed: 1, waiting: 0, running: 1, paused: 0, interrupted: 0, cancelled: 0, queued: 3 };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function scrapeWith(runs: Record<string, number>) {
  const upstream = createServer((req, res) => {
    req.resume();
    if (req.url !== "/studio/v1/runs/stats") { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ runs, lifecycle: { count: 3, sumSeconds: 4.5 }, queue: { pending: runs.queued, running: runs.running } }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE }, auth: {}, studioPage: false,
    origins: new ServeOriginPolicy([]), draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
  });
  cleanups.push(() => front.close(100));
  const get = (accept: string) => fetch(`http://127.0.0.1:${front.port}/metrics`, { headers: { authorization: `Bearer ${TOKEN}`, accept } });
  return { json: await get("application/json"), text: await get("text/plain") };
}

describe("/metrics and the refused run count", () => {
  it("an upstream without the refused count answers 200 with the eight status gauges", async () => {
    const { json, text } = await scrapeWith(EIGHT);
    expect(json.status).toBe(200);
    expect((await json.json()).omega_runs_retained).toEqual(EIGHT);
    expect(text.status).toBe(200);
    const labels = (await text.text()).match(/omega_runs_retained\{status="[a-z]+"\} \d+/g);
    expect(labels?.sort()).toEqual(Object.entries(EIGHT).map(([status, n]) => `omega_runs_retained{status="${status}"} ${n}`).sort());
  });

  it("an upstream with refused runs exports their count as one more status gauge", async () => {
    const { json, text } = await scrapeWith({ ...EIGHT, refused: 2 });
    expect(json.status).toBe(200);
    expect((await json.json()).omega_runs_retained).toEqual({ ...EIGHT, refused: 2 });
    expect(await text.text()).toContain('omega_runs_retained{status="refused"} 2\n');
  });

  it("an upstream with refused 0 shows the same eight gauges", async () => {
    const { json } = await scrapeWith({ ...EIGHT, refused: 0 });
    expect((await json.json()).omega_runs_retained).toEqual(EIGHT);
  });

  it("an unknown extra status count keeps the scrape unavailable", async () => {
    const { json } = await scrapeWith({ ...EIGHT, refused: 0, archived: 1 });
    expect(json.status).toBe(502);
  });
});
