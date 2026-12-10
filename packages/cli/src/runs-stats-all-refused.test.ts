import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runsCommand } from "./runs-command.js";

// `omega runs stats` and `omega runs cost` over a window whose every run's totals the server refuses with 403 (the caller
// has no runs:read): the report holds no data, so both print a refusal (cause, then Next:) on stderr in place of the table
// and exit 1; --json carries `refused`, `code`, `cause` and `next`. A partly refused window keeps its table and exit code,
// marks the refused runs in RUNS as `(n unreadable)` in both commands, and --json carries `refused`. The bearer is a
// synthetic marker word.

const NOW = "2026-11-28T12:00:00.000Z";
const token = "syntheticbearer000allrefused";
const dirs: string[] = [], servers: Server[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(NOW)); });
afterEach(async () => {
  vi.useRealTimers(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

interface Run { id: string; status: string; totals: { status: number; body: unknown } }
const REASON = "carol may not read run details.";
const refused = { status: 403, body: { error: { code: "forbidden", message: REASON, details: { decision: "runs:read" } } } };
const readable = (id: string) => ({ status: 200, body: { runId: id, status: "succeeded", live: false, startedAt: NOW, endedAt: NOW, wallMs: 2000, agentMs: 2000, humanWaitMs: 0, idleMs: 0,
  waits: 0, modelCalls: 1, toolCalls: 0, models: ["m"], tokens: { input: 10, output: 5, reasoning: 0, total: 15, reportedCalls: 1 }, cost: { usd: 0.01, pricedCalls: 1, unpriced: [] }, steps: [] } });

async function omega(action: "stats" | "cost", runs: Run[], ...args: string[]) {
  const root = fileURLToPath(new URL("../../../.omega/runs-stats-all-refused/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture.invalid").pathname;
    const found = runs.find((run) => path === `/studio/v1/runs/${run.id}/totals`);
    const [status, body] = path === "/studio/v1/runs"
      ? [200, { runs: runs.map((run, i) => ({ id: run.id, workflowId: "w", traceId: `t-${run.id}`, status: run.status, createdAt: new Date(Date.parse(NOW) - (i + 1) * 60_000).toISOString(),
        updatedAt: NOW, lastCheckpointId: null, threadId: null, entryId: "greet" })), total: runs.length, nextOffset: null }]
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

const ALL_REFUSED: Run[] = [
  { id: "run-a", status: "succeeded", totals: refused },
  { id: "run-b", status: "failed", totals: refused },
  { id: "run-c", status: "succeeded", totals: refused }
];
const PARTLY_REFUSED: Run[] = [
  { id: "run-ok", status: "succeeded", totals: readable("run-ok") },
  { id: "run-no", status: "succeeded", totals: refused }
];
const CAUSE = "This caller lacks runs:read, so none of the 3 runs in the window could be read.";
const next = (action: string) => `Allow runs:read for this caller in the project's auth policy, then run omega runs ${action} again.`;

describe("a report whose every run the server refuses", () => {
  it.each(["stats", "cost"] as const)("%s prints the refusal in place of the table and exits 1", async (action) => {
    const r = await omega(action, ALL_REFUSED);
    expect(r.code).toBe(1);
    expect(r.text).toBe("");
    expect(r.err).toContain(`3 runs could not be read (HTTP 403, decision runs:read: "${REASON}")`);
    expect(r.err.endsWith(`${CAUSE}\nNext: ${next(action)}\n`)).toBe(true);
    expect(r.err).not.toContain("TOTAL");
  });

  it.each(["stats", "cost"] as const)("%s --json carries refused, code, cause and next, and exits 1", async (action) => {
    const r = await omega(action, ALL_REFUSED, "--json");
    expect(r.code).toBe(1);
    const out = JSON.parse(r.text) as Record<string, unknown>;
    expect(out).toMatchObject({ refused: 3, code: "RUNS_REPORT_UNREADABLE", cause: CAUSE, next: next(action) });
    expect(r.err.endsWith(`${CAUSE}\nNext: ${next(action)}\n`)).toBe(true);
  });

  it.each(["stats", "cost"] as const)("%s --csv prints no rows and exits 1", async (action) => {
    const r = await omega(action, ALL_REFUSED, "--csv");
    expect(r.code).toBe(1);
    expect(r.text).toBe("");
    expect(r.err.endsWith(`${CAUSE}\nNext: ${next(action)}\n`)).toBe(true);
  });

  it.each(["stats", "cost"] as const)("%s says the 1 run when the window holds one run still in progress", async (action) => {
    const r = await omega(action, [{ id: "run-live", status: "running", totals: refused }]);
    expect(r.code).toBe(1);
    expect(r.text).toBe("");
    expect(r.err.endsWith(`This caller lacks runs:read, so the 1 run in the window could not be read.\nNext: ${next(action)}\n`)).toBe(true);
  });
});

describe("a report the server refuses in part", () => {
  it("stats keeps its table, marks the refused run in RUNS as cost does, and exits 0", async () => {
    const r = await omega("stats", PARTLY_REFUSED);
    expect(r.code).toBe(0);
    expect(r.text).toMatch(/^TOTAL\s+2 \(1 unreadable\)\s+2\s+2\s+0\.0%\s/m);
    expect(r.err).not.toContain("Next:");
  });

  it("cost keeps its table with the same marker and exits 0", async () => {
    const r = await omega("cost", PARTLY_REFUSED);
    expect(r.code).toBe(0);
    expect(r.text).toMatch(/^TOTAL\s+2 \(1 unreadable\)\s+10\s+5\s+≥ \$0\.01\s/m);
    expect(r.err).not.toContain("Next:");
  });

  it.each(["stats", "cost"] as const)("%s --json carries refused with no refusal fields", async (action) => {
    const r = await omega(action, PARTLY_REFUSED, "--json");
    expect(r.code).toBe(0);
    const out = JSON.parse(r.text) as Record<string, unknown>;
    expect(out.refused).toBe(1);
    expect(out).not.toHaveProperty("code");
    expect(out).not.toHaveProperty("cause");
    expect(out).not.toHaveProperty("next");
  });
});
