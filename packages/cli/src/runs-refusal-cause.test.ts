import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runsCommand } from "./runs-command.js";

// A refused totals read is named the same way for a run still in progress as for a stopped one, a 403 is named before
// other errors, the server's decision is masked for the bearer like its reason, and a model id that cannot be put in
// the price route whole is shown as {model}. The bearer is a synthetic marker word.

const NOW = "2026-11-28T12:00:00.000Z";
const token = "syntheticbearer000causetest";
const dirs: string[] = [], servers: Server[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(NOW)); });
afterEach(async () => {
  vi.useRealTimers(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

interface Run { id: string; status: string; totals: { status: number; body: unknown } }
const refusal = (message: string, decision = "runs:read") => ({ status: 403, body: { error: { code: "forbidden", message, details: { decision } } } });

async function omega(action: "stats" | "cost", runs: Run[], ...args: string[]) {
  const root = fileURLToPath(new URL("../../../.omega/runs-refusal-cause/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture.invalid").pathname;
    const found = runs.find((run) => path === `/studio/v1/runs/${run.id}/totals`);
    const [status, body] = path === "/studio/v1/runs"
      ? [200, { runs: runs.map((run, i) => ({ id: run.id, workflowId: "w", traceId: `t-${run.id}`, status: run.status, createdAt: new Date(Date.parse(NOW) - (i + 1) * 60_000).toISOString(),
        updatedAt: NOW, lastCheckpointId: null, threadId: null, entryId: "triage" })), total: runs.length, nextOffset: null }]
      : found === undefined ? [404, { error: { code: "not_found", message: "No run." } }] : [found.totals.status, found.totals.body];
    res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  let text = "", err = "";
  const code = await runsCommand([action, "--since", "1h", ...args, "--server", `http://127.0.0.1:${(server.address() as AddressInfo).port}`, "--token-file", tokenFile],
    { stdout: (chunk) => { text += chunk; }, stderr: (chunk) => { err += chunk; } });
  return { code, text, err };
}

describe("a refused totals read is named for every run it refuses", () => {
  it.each(["stats", "cost"] as const)("%s names the refusal of a run still in progress", async (action) => {
    const r = await omega(action, [{ id: "run-live", status: "running", totals: refusal("No reading live runs.") }]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('1 run still in progress had no readable totals (HTTP 403, decision runs:read: "No reading live runs."), so their');
    expect(r.err).toContain("Refused runs need runs:read for this caller;");
  });

  it.each(["stats", "cost"] as const)("%s names a 403 even when five other errors come first", async (action) => {
    const others = Array.from({ length: 5 }, (_unused, i) => ({ id: `run-gone-${i}`, status: "succeeded", totals: { status: 404, body: { error: { code: "not_found", message: `Gone ${i}.` } } } }));
    const r = await omega(action, [...others, { id: "run-refused", status: "succeeded", totals: refusal("Not yours.") }]);
    expect(r.err).toMatch(/^1 run could not be read \(HTTP 403, decision runs:read: "Not yours\."\)[;:].*run-refused\.$/m);
  });

  it.each(["stats", "cost"] as const)("%s masks the bearer in a decision the server echoes", async (action) => {
    const r = await omega(action, [{ id: "run-echo", status: "succeeded", totals: refusal("Refused.", `runs:${token}`) }]);
    expect(r.err).toContain('(HTTP 403, decision runs:[redacted]: "Refused.")');
    expect(r.err).not.toContain(token);
  });
});

describe("the price route names only a model id it can show whole", () => {
  it("shows {model} for a model id that cannot be percent-encoded, and still prints the report", async () => {
    const totals = { runId: "run-odd", status: "succeeded", live: false, startedAt: NOW, endedAt: NOW, wallMs: 1000, agentMs: 1000, humanWaitMs: 0, idleMs: 0, waits: 0,
      modelCalls: 1, toolCalls: 0, models: ["m"], tokens: { input: 1, output: 1, reasoning: 0, total: 2, reportedCalls: 1 },
      cost: { usd: null, pricedCalls: 0, unpriced: [{ model: "odd\ud800", calls: 1, reason: "no-price", pricedNow: false }] }, steps: [] };
    const r = await omega("cost", [{ id: "run-odd", status: "succeeded", totals: { status: 200, body: totals } }]);
    expect(r.code).toBe(0);
    expect(r.text).toMatch(/^TOTAL\s+1\s+1\s+1\s+n\/a \(1 unpriced call: odd.*, no-price; set one with PUT \/studio\/v1\/prices\/\{model\}\)\s/m);
  });
});
