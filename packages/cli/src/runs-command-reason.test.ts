import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileDurableRunStore, type AgentSpec, type DurableRunPatch, type JsonObject } from "@omega/core";
import { runsCommand } from "./runs-command.js";
import { shortRunId } from "./runs-list-table.js";

/**
 * `omega runs list` names why each durable run that did not succeed stopped where it is (a closed reason code), and
 * `omega runs get` prints the stored retry policy, the attempts used and each retry refusal with its reason. The
 * records are seeded through the file store with the retry state core writes (runs.ts `durableRunRetry`).
 */

const agent: AgentSpec = { id: "desk", name: "Desk", instructions: "Answer.", model: "echo" };
const RETRY_KEY = "durableRunRetry";
const policy = { maxAttempts: 3, backoffMs: 1000, backoffFactor: 2, maxBackoffMs: 60_000, predicateRequired: false };
const SPEND = "Another attempt would open a fresh spend ledger and could exceed the run's spend budget (maxRunUsd 0.5).";
const LIMIT = "Another attempt would count model and tool calls from 0 again and could exceed the run's call limits (maxModelCalls 4).";

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-runs-reason-"));
  file = path.join(dir, "runs.json");
  vi.stubEnv("OMEGA_HOME", path.join(dir, "home"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

type Seed = { readonly name: string; readonly patch: DurableRunPatch; readonly retry?: JsonObject };

/** One run per seed, created a millisecond apart so the newest-first list order is the reverse of the seeds. */
async function seed(seeds: readonly Seed[]): Promise<Map<string, string>> {
  const store = new FileDurableRunStore(file);
  const ids = new Map<string, string>();
  for (const { name, patch, retry } of seeds) {
    const created = await store.create({ agent, input: { input: name }, status: "queued", ...(retry === undefined ? {} : { metadata: { [RETRY_KEY]: retry } }) });
    if (Object.keys(patch).length > 0) await store.update(created.id, patch);
    ids.set(name, created.id);
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  return ids;
}

function capture() {
  let text = "";
  return { io: { stdout: (chunk: string) => { text += chunk; }, stderr: () => {} }, text: () => text };
}

const failed = (error: string): DurableRunPatch => ({ status: "failed", startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), error });

const SEEDS: readonly Seed[] = [
  { name: "ok", patch: { status: "succeeded", startedAt: new Date().toISOString() } },
  { name: "plain-failure", patch: failed("Agent contract blocked: no provider.") },
  { name: "exhausted", patch: failed("HTTP 503"), retry: { ...policy, attempt: 3 } },
  { name: "not-retryable", patch: failed("Agent contract blocked: no provider."), retry: { ...policy, attempt: 1 } },
  { name: "remote-effects", patch: failed("HTTP 503"), retry: { ...policy, attempt: 1, retryRefused: "remote-effects-possible" } },
  { name: "spend", patch: failed("HTTP 503"), retry: { ...policy, attempt: 2, spendRetryRefused: SPEND } },
  { name: "limit", patch: failed("HTTP 503"), retry: { ...policy, attempt: 1, limitRetryRefused: LIMIT } },
  { name: "no-mcp", patch: { ...failed("Agent contract blocked:\n$.tools[0]: No tool is registered for 'orders_lookup'."), metadata: { omegaRunMcpMode: "off" } } },
  { name: "cancelled", patch: { status: "cancelled", endedAt: new Date().toISOString() } },
  { name: "paused", patch: { status: "paused" } },
  { name: "waiting", patch: { status: "waiting_for_input" } },
  { name: "scheduled", patch: { startedAt: new Date().toISOString() }, retry: { ...policy, attempt: 2, notBefore: "2099-01-01T00:00:00.000Z" } },
  { name: "fresh", patch: {} }
];

const EXPECTED: Readonly<Record<string, string | null>> = {
  ok: null,
  "plain-failure": "RUN_ERROR",
  exhausted: "RETRIES_EXHAUSTED",
  "not-retryable": "NOT_RETRYABLE",
  "remote-effects": "RETRY_REFUSED",
  spend: "SPEND_RETRY_REFUSED",
  limit: "LIMIT_RETRY_REFUSED",
  "no-mcp": "NO_MCP_TOOL_MISSING",
  cancelled: "CANCELLED",
  paused: "PAUSED",
  waiting: "WAITING_FOR_INPUT",
  scheduled: "RETRY_SCHEDULED",
  fresh: null
};

describe("omega runs list shows a reason code for each run that did not succeed", () => {
  it("each human row ends with reason <CODE> for a run that did not succeed and carries no reason for a success or a fresh queued run", async () => {
    const ids = await seed(SEEDS);
    const list = capture();
    expect(await runsCommand(["list", "--run-store", file], list.io)).toBe(0);
    const rows = list.text().split("\n");
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts). The reason goes on the line under its row.
    for (const [name, code] of Object.entries(EXPECTED)) {
      const index = rows.findIndex((text) => text.startsWith(`${shortRunId(ids.get(name)!)}  `));
      expect(index, name).toBeGreaterThan(0);
      if (code === null) expect(rows[index + 1] ?? "", name).not.toContain("reason ");
      else expect(rows[index + 1], name).toBe(`  reason ${code}`);
    }
  });

  it("each --json row carries reason: the same code, or null for a success or a fresh queued run", async () => {
    const ids = await seed(SEEDS);
    const list = capture();
    expect(await runsCommand(["list", "--run-store", file, "--json"], list.io)).toBe(0);
    const runs = (JSON.parse(list.text()) as { runs: { id: string; reason?: unknown }[] }).runs;
    for (const [name, code] of Object.entries(EXPECTED)) {
      const row = runs.find((run) => run.id === ids.get(name));
      expect(row, name).toBeDefined();
      expect(Object.hasOwn(row!, "reason"), name).toBe(true);
      expect(row!.reason, name).toBe(code);
    }
  });
});

describe("omega runs get prints the retry policy, the attempts used and each retry refusal", () => {
  it("a run whose retry was refused for remote effects: policy, attempts used, retryRefused and its reason code", async () => {
    const ids = await seed(SEEDS);
    const got = capture();
    expect(await runsCommand(["get", ids.get("remote-effects")!, "--run-store", file], got.io)).toBe(0);
    const text = got.text();
    expect(text).toContain("reason: RETRY_REFUSED\n");
    expect(text).toContain("error: HTTP 503\n");
    expect(text).toContain("retry policy: max 3 attempts, backoff 1000 ms x2 up to 60000 ms\n");
    expect(text).toContain("attempts used: 1 of 3\n");
    expect(text).toContain("retry refused: remote-effects-possible\n");
  });

  it("spend and call-limit refusals print with the reason core stored", async () => {
    const ids = await seed(SEEDS);
    const spend = capture();
    expect(await runsCommand(["get", ids.get("spend")!, "--run-store", file], spend.io)).toBe(0);
    expect(spend.text()).toContain("attempts used: 2 of 3\n");
    expect(spend.text()).toContain(`spend retry refused: ${SPEND}\n`);
    const limit = capture();
    expect(await runsCommand(["get", ids.get("limit")!, "--run-store", file], limit.io)).toBe(0);
    expect(limit.text()).toContain(`limit retry refused: ${LIMIT}\n`);
  });

  it("a run stored without a retry policy says so and counts its one attempt", async () => {
    const ids = await seed(SEEDS);
    const got = capture();
    expect(await runsCommand(["get", ids.get("plain-failure")!, "--run-store", file], got.io)).toBe(0);
    expect(got.text()).toContain("reason: RUN_ERROR\n");
    expect(got.text()).toContain("retry policy: none\n");
    expect(got.text()).toContain("attempts used: 1\n");
  });

  it("a run waiting for its next attempt names the time and counts only the attempts that ran", async () => {
    const ids = await seed(SEEDS);
    const got = capture();
    expect(await runsCommand(["get", ids.get("scheduled")!, "--run-store", file], got.io)).toBe(0);
    expect(got.text()).toContain("reason: RETRY_SCHEDULED\n");
    expect(got.text()).toContain("attempts used: 1 of 3\n");
    expect(got.text()).toContain("next attempt after: 2099-01-01T00:00:00.000Z\n");
  });

  it("--json carries reason and retry with the policy, attempts used and all three refusals", async () => {
    const ids = await seed(SEEDS);
    const got = capture();
    expect(await runsCommand(["get", ids.get("spend")!, "--run-store", file, "--json"], got.io)).toBe(0);
    const run = (JSON.parse(got.text()) as { run: Record<string, unknown> }).run;
    expect(run.reason).toBe("SPEND_RETRY_REFUSED");
    expect(run.retry).toEqual({
      maxAttempts: 3, backoffMs: 1000, backoffFactor: 2, maxBackoffMs: 60_000, attemptsUsed: 2, notBefore: null,
      retryRefused: null, spendRetryRefused: SPEND, limitRetryRefused: null
    });
    const plain = capture();
    expect(await runsCommand(["get", ids.get("plain-failure")!, "--run-store", file, "--json"], plain.io)).toBe(0);
    const plainRun = (JSON.parse(plain.text()) as { run: Record<string, unknown> }).run;
    expect(plainRun.reason).toBe("RUN_ERROR");
    expect(Object.hasOwn(plainRun, "retry")).toBe(true);
    expect(plainRun.retry).toBeNull();
  });
});
