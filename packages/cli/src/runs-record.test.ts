import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runsCommand } from "./runs-command.js";

// `omega runs list` and `omega runs get` print a run's steps, tokens, cost and status from the server's `runRecord`
// (omega.run-record/v1), as served, with no figure worked out again: the CLI shows the number Studio and the Console show.
// A server without `runRecord` keeps the rows it printed before. Wire fixtures follow Studio run routes; the CLI uses direct
// HTTP without a protocol dependency.

const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-runs-record-token-0123456789";
const record = {
  schema: "omega.run-record/v1", runId: "run-1", kind: "chat-turn", source: "studio", title: "Find the Q3 revenue figure", threadId: "thread-1", turnIndex: 2,
  status: "done", times: { createdAt: "2026-01-01T00:00:00Z", startedAt: "2026-01-01T00:00:01Z", endedAt: "2026-01-01T00:00:09Z", durationMs: 8000 },
  steps: { total: 3, finished: 3, failed: 0, running: 0, waitingApproval: 0, timedOut: 0 },
  tokens: { input: 1600, output: 300, total: 1900 }, cost: { scope: "run", basis: "live_meter", amount: "0.0048", currency: "USD" }
};
const row = { id: "run-1", workflowId: "workflow", traceId: "trace", status: "succeeded", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:09Z",
  lastCheckpointId: null, threadId: "thread-1", entryId: "desk", project: null };
const view = { ...row, startedAt: "2026-01-01T00:00:01Z", endedAt: "2026-01-01T00:00:09Z", output: { answer: "ok" }, supersteps: 1, steps: [], checkpoints: [] };
const totals = { runId: "run-1", status: "succeeded", live: false, startedAt: view.startedAt, endedAt: view.endedAt, wallMs: 8000, agentMs: 8000, humanWaitMs: 0, idleMs: 0, waits: 0,
  modelCalls: 2, toolCalls: 2, models: ["m"], tokens: { input: 1600, output: 250, reasoning: 50, total: 1900, reportedCalls: 2 }, cost: { usd: 0.0048, pricedCalls: 2, unpriced: [] }, steps: [] };

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function omega(runRecord: Record<string, unknown> | undefined, ...args: string[]) {
  const root = fileURLToPath(new URL("../../../.omega/runs-record/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const withRecord = <T extends object>(value: T) => runRecord === undefined ? value : { ...value, runRecord };
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture.invalid").pathname;
    const body = path === "/studio/v1/runs" ? { runs: [withRecord(row)], total: 1, nextOffset: null }
      : path === "/studio/v1/runs/run-1" ? withRecord(view) : path === "/studio/v1/runs/run-1/totals" ? totals : undefined;
    res.writeHead(body === undefined ? 404 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(body ?? { error: { code: "not_found", message: "No run." } }));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let out = "", err = "";
  const code = await runsCommand([...args, "--server", url, "--token-file", tokenFile], { stdout: (chunk) => { out += chunk; }, stderr: (chunk) => { err += chunk; } });
  return { code, out, err };
}

describe("omega runs list/get print from the run record", () => {
  it("a list row says the record's status, steps, tokens and cost for this run", async () => {
    const { code, out, err } = await omega(record, "list");
    expect(err).toBe("");
    expect(code).toBe(0);
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts).
    const line = out.split("\n")[1]!;
    expect(line.startsWith("run-1  done ")).toBe(true);
    expect(line.split(/ {2,}/u).slice(-2)).toEqual(["3", "$0.0048"]);
  });

  it("get prints the record line with the same numbers as the list row", async () => {
    const list = await omega(record, "list");
    const one = await omega(record, "get", "run-1");
    expect(one.code).toBe(0);
    const lines = one.out.split("\n");
    expect(lines[0]!.startsWith("run-1  done ")).toBe(true);
    const shown = lines.find((line) => line.startsWith("record: "));
    expect(shown).toBe("record: done  steps 3 (3 finished)  tokens 1900 (input 1600, output 300)  cost $0.0048 this run (live meter)");
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts).
    expect(list.out.split("\n")[1]!.split(/ {2,}/u).slice(-2)).toEqual(["3", "$0.0048"]);
  });

  it("a record without a cost figure says the cost is unknown, not $0", async () => {
    const { cost: _cost, tokens: _tokens, ...unknown } = record;
    const list = await omega(unknown, "list");
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts).
    expect(list.out.split("\n")[1]!.split(/ {2,}/u).slice(-2)).toEqual(["3", "unknown"]);
    expect(list.out).not.toContain("$0");
    const one = await omega(unknown, "get", "run-1");
    expect(one.out).toContain("record: done  steps 3 (3 finished)  tokens unknown  cost unknown");
  });

  it("a refused or stopped record names its reason, and a terminal record shows no pending word", async () => {
    const refused = { ...record, status: "refused", statusReason: "APPROVAL_DENIED",
      refusal: { kind: "policy", code: "APPROVAL_DENIED", cause: "A person denied the approval this run asked for.", next: "Start the run again." } };
    const { out } = await omega(refused, "get", "run-1");
    expect(out).toContain("record: refused (APPROVAL_DENIED)  steps 3 (3 finished)");
    expect(out).toContain("refusal: APPROVAL_DENIED: A person denied the approval this run asked for. Next: Start the run again.");
    expect(out.toLowerCase()).not.toContain("pending");
  });

  it("--json carries the record as served", async () => {
    const list = JSON.parse((await omega(record, "list", "--json")).out) as { runs: Array<{ runRecord?: unknown }> };
    expect(list.runs[0]!.runRecord).toEqual(record);
    const one = JSON.parse((await omega(record, "get", "run-1", "--json")).out) as { run: { runRecord?: unknown } };
    expect(one.run.runRecord).toEqual(record);
  });

  it("a server without runRecord keeps the row it printed before", async () => {
    const { out } = await omega(undefined, "list");
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts). Without a record: the server's status, steps and cost unknown.
    expect(out.split("\n")[1]!.split(/ {2,}/u)).toEqual(["run-1", "succeeded", "workflow", expect.stringMatching(/^\d+[smhd] ago$/u), "unknown", "unknown"]);
    const one = await omega(undefined, "get", "run-1");
    expect(one.out).not.toContain("record: ");
  });

  it("a malformed runRecord is not printed: the row falls back to the server status", async () => {
    const { out } = await omega({ ...record, schema: "omega.run-record/v9", steps: { total: -1 } }, "list");
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts). Without a valid record: the server's status, steps and cost unknown.
    expect(out.split("\n")[1]!.split(/ {2,}/u)).toEqual(["run-1", "succeeded", "workflow", expect.stringMatching(/^\d+[smhd] ago$/u), "unknown", "unknown"]);
  });
});
