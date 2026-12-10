import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runsCommand } from "./runs-command.js";

// `omega runs cost` prints a cost unrounded, to the picodollar, and a cost cell with unpriced calls names their count,
// each model and why it was not priced, and the route that sets a price: "n/a (2 unpriced calls: model-b, no-price; set
// one with PUT /studio/v1/prices/model-b)" when nothing in it was priced, and "≥ $0.00024 (…)" when some calls were.

const NOW = "2026-11-28T12:00:00.000Z";
const token = "SYNTHETICcostUnpriced000TEST"; // gitleaks:allow synthetic test token
const dirs: string[] = [], servers: Server[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(NOW)); });
afterEach(async () => {
  vi.useRealTimers(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

interface Unpriced { model: string; calls: number; reason: "no-price" | "no-usage"; pricedNow: boolean }
interface Run { id: string; entry: string; usd: number | null; unpriced: Unpriced[] }
const totals = (run: Run) => ({
  runId: run.id, status: "succeeded", live: false, startedAt: "2026-11-28T10:00:00.000Z", endedAt: "2026-11-28T10:00:01.000Z", wallMs: 1000, agentMs: 1000,
  humanWaitMs: 0, idleMs: 0, waits: 0, modelCalls: 2, toolCalls: 0, models: ["model-a"], tokens: { input: 100, output: 20, reasoning: 0, total: 120, reportedCalls: 2 },
  cost: { usd: run.usd, pricedCalls: run.usd === null ? 0 : 2, unpriced: run.unpriced }, steps: []
});

async function cost(runs: Run[], ...args: string[]) {
  const root = fileURLToPath(new URL("../../../.omega/runs-cost-unpriced/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture.invalid").pathname;
    const found = runs.find((run) => path === `/studio/v1/runs/${run.id}/totals`);
    const body = path === "/studio/v1/runs"
      ? { runs: runs.map((run, i) => ({ id: run.id, workflowId: "w", traceId: `t-${run.id}`, status: "succeeded", createdAt: new Date(Date.parse(NOW) - (i + 1) * 60_000).toISOString(),
        updatedAt: NOW, lastCheckpointId: null, threadId: null, entryId: run.entry })), total: runs.length, nextOffset: null }
      : found === undefined ? undefined : totals(found);
    res.writeHead(body === undefined ? 404 : 200, { "content-type": "application/json" }); res.end(JSON.stringify(body ?? { error: { code: "not_found", message: "No run." } }));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  let text = "", err = "";
  const code = await runsCommand(["cost", "--since", "1h", ...args, "--server", `http://127.0.0.1:${(server.address() as AddressInfo).port}`, "--token-file", tokenFile],
    { stdout: (chunk) => { text += chunk; }, stderr: (chunk) => { err += chunk; } });
  return { code, text, err };
}

const NO_PRICE_B: Unpriced = { model: "model-b", calls: 2, reason: "no-price", pricedNow: false };

describe("omega runs cost prints costs unrounded and names unpriced calls", () => {
  it("names the count, the model, the reason and the price route, and prints $0.00024 unrounded", async () => {
    const r = await cost([{ id: "run-a", entry: "triage", usd: 0.00024, unpriced: [] }, { id: "run-b", entry: "summarize", usd: null, unpriced: [NO_PRICE_B] }]);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.text).toMatch(/^triage\s+1\s+100\s+20\s+\$0\.00024\s/m);
    expect(r.text).toMatch(/^summarize\s+1\s+100\s+20\s+n\/a \(2 unpriced calls: model-b, no-price; set one with PUT \/studio\/v1\/prices\/model-b\)\s/m);
    expect(r.text).toMatch(/^TOTAL\s+2\s+200\s+40\s+≥ \$0\.00024 \(2 unpriced calls: model-b, no-price; set one with PUT \/studio\/v1\/prices\/model-b\)\s/m);
  });

  it("gives no price route for calls that reported no token counts, and says when a price came after the calls", async () => {
    const usage = await cost([{ id: "run-c", entry: "triage", usd: null, unpriced: [{ model: "model-c", calls: 1, reason: "no-usage", pricedNow: false }] }]);
    expect(usage.text).toMatch(/^TOTAL\s+1\s+100\s+20\s+n\/a \(1 unpriced call: model-c, no-usage\)\s/m);
    const later = await cost([{ id: "run-d", entry: "triage", usd: null, unpriced: [{ ...NO_PRICE_B, pricedNow: true }] }]);
    expect(later.text).toMatch(/^TOTAL\s+1\s+100\s+20\s+n\/a \(2 unpriced calls: model-b, no-price, priced after these calls\)\s/m);
  });

  it("adds up the unpriced calls of several runs and models, naming the first model that has no price", async () => {
    const r = await cost([
      { id: "run-e", entry: "triage", usd: 1.5, unpriced: [{ model: "model-c", calls: 1, reason: "no-usage", pricedNow: false }] },
      { id: "run-f", entry: "triage", usd: 0.25, unpriced: [NO_PRICE_B] },
      { id: "run-g", entry: "triage", usd: null, unpriced: [NO_PRICE_B] }
    ]);
    expect(r.text).toMatch(/^TOTAL\s+3\s+300\s+60\s+≥ \$1\.75 \(5 unpriced calls: model-b, no-price; model-c, no-usage; set one with PUT \/studio\/v1\/prices\/model-b\)\s/m);
  });
});
