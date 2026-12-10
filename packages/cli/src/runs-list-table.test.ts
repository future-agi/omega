import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileDurableRunStore, type AgentSpec } from "@omega/core";
import { runsCommand } from "./runs-command.js";

// walk-lead's Agents QC, step 5: "bare `omega runs` prints help. `omega runs list` rows wrap and show no status or cost."
// A bare `omega runs` lists recent runs as `omega runs list` does, with one hint line under the table; `omega runs --help`
// keeps the help. A list row fits the terminal width (80 when stdout is not a terminal): id (short), status, agent,
// started, steps and cost, status and cost from the run's record (runRecord), "unknown" when absent; --json keeps every field.

const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-runs-table-token-0123456789";
const LONG_AGENT = "customer-support-escalation-workflow-for-enterprise-accounts-in-the-europe-and-asia-regions";
const record = (runId: string) => ({
  schema: "omega.run-record/v1", runId, kind: "workflow", source: "api", title: "Hello", agent: { id: "agent", name: "agent" },
  status: "done", times: { createdAt: "2026-01-01T00:00:00Z", startedAt: "2026-01-01T00:00:01Z" },
  steps: { total: 3, finished: 3, failed: 0, running: 0, waitingApproval: 0, timedOut: 0 },
  tokens: { input: 1600, output: 300, total: 1900 }, cost: { scope: "run", basis: "live_meter", amount: "0.0048", currency: "USD" }
});
const ID_A = "workflow_run_acb752b9-9ef7-4a7e-8e2f-65853c45fdb7", ID_B = "workflow_run_dcb15801-6f48-4025-be4e-801efb6bb828";
const rowA = { id: ID_A, workflowId: LONG_AGENT, traceId: "trace-a", status: "succeeded", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:09Z",
  lastCheckpointId: null, threadId: null, entryId: "workflow", project: null, runRecord: record(ID_A) };
const rowB = { id: ID_B, workflowId: "demo", traceId: "trace-b", status: "running", createdAt: "2026-01-01T00:10:00Z", updatedAt: "2026-01-01T00:10:01Z",
  lastCheckpointId: null, threadId: null, entryId: "agent", project: null };

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture(): Promise<{ dir: string; url: string; tokenFile: string }> {
  const dir = await mkdtemp(join(tmpdir(), "omega-runs-table-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture.invalid").pathname;
    const ok = req.headers.authorization === `Bearer ${token}` && path === "/studio/v1/runs";
    res.writeHead(ok ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(ok ? { runs: [rowA, rowB], total: 2, nextOffset: null } : { error: { code: "not_found", message: "No run." } }));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  return { dir, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, tokenFile };
}

async function omega(args: string[], columns?: number) {
  let out = "", err = "";
  const code = await runsCommand(args, { stdout: (chunk) => { out += chunk; }, stderr: (chunk) => { err += chunk; }, ...(columns === undefined ? {} : { columns }) } as Parameters<typeof runsCommand>[1]);
  return { code, out, err, lines: out.split("\n").filter((line) => line !== "") };
}

describe("bare omega runs lists recent runs", () => {
  it("lists the runs of the environment's server with the hint line under the table, not the help", async () => {
    const { url, tokenFile } = await fixture();
    vi.stubEnv("OMEGA_RUNS_SERVER", url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", tokenFile);
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-01-01T00:12:00Z"));
    const bare = await omega([]);
    expect(bare.err).toBe("");
    expect(bare.code).toBe(0);
    expect(bare.out).not.toContain("omega runs list [--run-store");
    expect(bare.lines[0]).toMatch(/^ID +STATUS +AGENT +STARTED +STEPS +COST$/u);
    expect(bare.lines.slice(1, 3).map((line) => line.split(/ {2,}/u)[0])).toEqual(["acb752b9", "dcb15801"]);
    expect(bare.lines.at(-1)).toBe("More: omega runs get <runId> · list --json (full ids) · omega runs --help");
    const list = await omega(["list"]);
    expect(list.lines).toEqual(bare.lines.slice(0, -1));
  });

  it("lists a local run store's runs from the working folder when no server is set", async () => {
    const { dir } = await fixture();
    const agent: AgentSpec = { id: "desk", name: "Desk", instructions: "Answer.", model: "echo" };
    await mkdir(join(dir, ".omega"));
    const run = await new FileDurableRunStore(join(dir, ".omega", "runs.json")).create({ agent, input: { input: "hi" }, status: "queued" });
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const bare = await omega([]);
      expect(bare.code).toBe(0);
      expect(bare.lines[0]).toMatch(/^ID +STATUS +AGENT +STARTED +STEPS +COST$/u);
      const cells = bare.lines[1]!.split(/ {2,}/u);
      expect(cells.slice(0, 3)).toEqual([run.id.length <= 12 ? run.id : expect.any(String), "queued", "desk"]);
      expect(cells.at(-1)).toBe("unknown");
      expect(bare.lines.at(-1)).toBe("More: omega runs get <runId> · list --json (full ids) · omega runs --help");
    } finally { process.chdir(cwd); }
  });

  it("omega runs --help and omega runs help keep the help", async () => {
    for (const args of [["--help"], ["help"], ["-h"]]) {
      const help = await omega(args);
      expect(help.code).toBe(0);
      expect(help.out).toContain("omega runs list [--run-store");
      expect(help.out).not.toContain("More: omega runs get <runId>");
    }
  });
});

describe("omega runs list rows fit the terminal width", () => {
  for (const width of [80, 120]) {
    it(`at ${width} columns: id, status, agent, started, steps and cost, each line at most ${width} characters`, async () => {
      const { url, tokenFile } = await fixture();
      vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-01-01T00:12:00Z"));
      const { code, lines } = await omega(["list", "--server", url, "--token-file", tokenFile], width);
      expect(code).toBe(0);
      expect(lines).toHaveLength(3);
      for (const line of lines) expect(line.length).toBeLessThanOrEqual(width);
      expect(lines[0]).toMatch(/^ID +STATUS +AGENT +STARTED +STEPS +COST$/u);
      const [a, b] = [lines[1]!.split(/ {2,}/u), lines[2]!.split(/ {2,}/u)];
      // Status and cost from the run record; the agent cut with "…" where it does not fit.
      expect(a[0]).toBe("acb752b9");
      expect(a[1]).toBe("done");
      expect(a[2]!.endsWith("…")).toBe(true);
      expect(LONG_AGENT.startsWith(a[2]!.slice(0, -1))).toBe(true);
      expect(a.slice(3)).toEqual(["11m ago", "3", "$0.0048"]);
      // A row without a record: its status as served, its steps and cost unknown.
      expect(b).toEqual(["dcb15801", "running", "demo", "2m ago", "unknown", "unknown"]);
    });
  }

  it("80 columns when stdout is not a terminal", async () => {
    const { url, tokenFile } = await fixture();
    const { lines } = await omega(["list", "--server", url, "--token-file", tokenFile]);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(80);
    expect(lines[1]!.split(/ {2,}/u)[2]!.endsWith("…")).toBe(true);
  });

  it("--json keeps the full ids, the agent and the record", async () => {
    const { url, tokenFile } = await fixture();
    const { code, out } = await omega(["list", "--server", url, "--token-file", tokenFile, "--json"], 80);
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as { runs: Array<{ id: string; workflowId: string; runRecord?: unknown }> };
    expect(parsed.runs.map((run) => run.id)).toEqual([ID_A, ID_B]);
    expect(parsed.runs[0]!.workflowId).toBe(LONG_AGENT);
    expect(parsed.runs[0]!.runRecord).toEqual(record(ID_A));
  });
});
