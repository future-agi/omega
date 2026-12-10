// `omega worker` and `omega chat` with promoted context repair policies and context records (R1-core-runtime-b
// verify: HIGH-1, HIGH-2, MEDIUM-1). `--context-store` records each run's context in that file, with or without a
// policy store; the worker applies the policies of the documented default store to the runs it drains; a chat
// runtime applies the policy store it was given, and a retire saved by another store instance (the
// `omega context repair-policy-retire` of another process) reaches its next run; `omega worker --server`
// refuses the flags of a local worker instead of ignoring them.
// Deterministic: the echo model and a function model, temp-dir file stores, in-process commands; no network.
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileContextRepairPolicyStore,
  FileContextVersionRegistry,
  FileMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  agent,
  applyContextVersionRepairPolicy,
  buildContextPack,
  compareContextVersionRepair,
  createContextVersionRepairOptimizationPlan,
  planContextRepairPolicyPromotion,
  rehearseContextVersionRepairOptimizationPlan,
  retireContextRepairPolicy,
  type ContextRepairPolicyRecord,
  type MemoryRecord,
  type ToolApprovalHandler
} from "@omega/core";
import { functionModel, installNetworkGuard } from "@omega/core/testing";

const QUESTION = "How long do refunds take?";
const SPEC = { id: "support", name: "Support", instructions: "Answer from memory.", model: "echo", tools: [], memory: { enabled: true, scopes: ["agent" as const], topK: 1 } };

let tmp: string;
let prevCwd: string;
let m1: MemoryRecord;
let m2: MemoryRecord;

beforeAll(async () => {
  installNetworkGuard();
  await import("./cli-main.js");
}, 60_000);

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-repair-commands-"));
  prevCwd = process.cwd();
  process.chdir(tmp);
  vi.stubEnv("HOME", tmp);
  vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega-home"));
  await writeFile(path.join(tmp, "agent.json"), JSON.stringify(SPEC));
  const memory = new FileMemoryStore(path.join(tmp, ".omega", "memory.json"));
  m1 = await memory.put({ scope: "agent", agentId: "support", kind: "semantic", content: "Refunds take 5 days to arrive.", tags: [], importance: 0.9 });
  m2 = await memory.put({ scope: "agent", agentId: "support", kind: "semantic", content: "Refunds above 500 USD take a manager approval.", tags: [], importance: 0.8 });
});

afterEach(async () => {
  process.chdir(prevCwd);
  process.exitCode = undefined;
  vi.unstubAllEnvs();
  await rm(tmp, { recursive: true, force: true });
});

/** A promoted policy for `support` that pins both records, in the CLI's default stores (or the files named). */
async function promotePolicy(files: { readonly contexts?: string; readonly policies?: string } = {}): Promise<ContextRepairPolicyRecord> {
  const spec = agent({ ...SPEC }).spec;
  const contexts = new FileContextVersionRegistry(path.join(tmp, files.contexts ?? ".omega/contexts.json"));
  const before = await contexts.capture({ pack: buildContextPack([{ record: m1, score: 1 }], { query: QUESTION }), agent: spec, source: "manual" });
  const after = await contexts.capture({ pack: buildContextPack([{ record: m1, score: 1 }, { record: m2, score: 1 }], { query: QUESTION }), agent: spec, source: "manual" });
  const generatedAt = "2030-06-01T00:00:00.000Z";
  const comparison = compareContextVersionRepair(before, after, { maxOmitted: 0, minAddedRefs: 1, generatedAt });
  const plan = createContextVersionRepairOptimizationPlan(comparison, { minScoreToPromote: 0.5, generatedAt });
  const rehearsal = rehearseContextVersionRepairOptimizationPlan(plan, {
    generatedAt,
    reviewedActionIds: plan.actions.filter((action) => action.status === "review_required").map((action) => action.id),
    completedActionIds: plan.actions.filter((action) => action.kind === "rehearse_repair").map((action) => action.id),
    rehearsalEvidenceRefs: ["rehearsal-1"]
  });
  const application = applyContextVersionRepairPolicy(rehearsal, { generatedAt, actorId: "ops", applicationEvidenceRefs: ["review-1"] });
  const promotion = planContextRepairPolicyPromotion({ application, capture: after, status: "promoted", reviewerId: "ops" });
  expect(promotion.ready).toBe(true);
  return new FileContextRepairPolicyStore(path.join(tmp, files.policies ?? ".omega/context-repair-policy-records.json")).save(promotion.createInput!);
}

async function cli(args: string[]): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { stdout += chunk.toString(); return true; });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { stderr += chunk.toString(); return true; });
  process.exitCode = undefined;
  try {
    const { main } = await import("./cli-main.js");
    try {
      await main(args);
    } catch (error) {
      stderr += `${error instanceof Error ? error.message : String(error)}\n`;
      process.exitCode = 1;
    }
    return { stdout, stderr, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    process.exitCode = undefined;
    out.mockRestore();
    err.mockRestore();
  }
}

async function runtimeRecords(file: string): Promise<any[]> {
  return (JSON.parse(await readFile(path.join(tmp, file), "utf8")).contextVersions as any[]).filter((record) => record.source === "runtime");
}

async function queueAndDrain(workerArgs: string[]): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
  const queued = await cli(["run", "--spec", "agent.json", "--input", QUESTION, "--durable", "--queued", "--run-store", "runs.json"]);
  expect(queued.code, queued.stderr).toBeUndefined();
  return cli(["worker", "--run-store", "runs.json", "--max-runs", "1", "--memory-store", ".omega/memory.json", ...workerArgs, "--json"]);
}

describe("omega worker", { timeout: 120_000 }, () => {
  it("records each drained run's context in --context-store, with no policy store in effect", async () => {
    const worker = await queueAndDrain(["--context-store", "worker-ctx.json"]);
    expect(worker.code ?? 0, worker.stderr).toBe(0);
    const [record, ...rest] = await runtimeRecords("worker-ctx.json");
    expect(rest).toHaveLength(0);
    expect(record).toMatchObject({ agentId: "support" });
    expect(record.repairPolicy).toBeUndefined();
    expect(record.version.refs.map((ref: any) => ref.id)).toEqual([m1.id]);
  });

  it("applies the policies of the default policy store to the run it drains, and records its context in .omega/contexts.json", async () => {
    const policy = await promotePolicy();
    const worker = await queueAndDrain([]);
    expect(worker.code ?? 0, worker.stderr).toBe(0);
    const [record, ...rest] = await runtimeRecords(".omega/contexts.json");
    expect(rest).toHaveLength(0);
    expect(record.repairPolicy).toMatchObject({ policyRecordId: policy.id, missingRefs: 0 });
    expect(record.version.refs.map((ref: any) => ref.id)).toEqual([m1.id, m2.id]);
    // --no-context-repair-policy consults none.
    const plain = await queueAndDrain(["--no-context-repair-policy", "--context-store", "plain.json"]);
    expect(plain.code ?? 0, plain.stderr).toBe(0);
    expect((await runtimeRecords("plain.json"))[0].repairPolicy).toBeUndefined();
  });

  it("--server refuses the flags of a worker on a local run store, before it claims anything", async () => {
    for (const flag of ["--memory-store", "--context-store", "--context-repair-policy-record-store"]) {
      // The network guard throws on any connection, so a claim attempt would show as a different error.
      const result = await cli(["worker", "--server", "http://127.0.0.1:9", flag, "x.json", "--json"]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`${flag} applies to a worker that drains a local run store (--run-store), not to omega worker --server`);
    }
  });
});

describe("omega chat's runtime", { timeout: 120_000 }, () => {
  const model = functionModel({ id: "chat-recorder", respond: () => "Noted." });
  const approveTool: ToolApprovalHandler = async () => ({ approved: true });
  const spec = { ...SPEC, model: "chat-recorder", sandbox: { mode: "none" as const } };

  async function chatRuntime(args: string[]) {
    const { createChatOmegaRuntime } = await import("./chat/omega-runtime.js");
    return createChatOmegaRuntime({
      args, cfgArgs: [], provider: model, model: model.id, tools: [], memory: new FileMemoryStore(path.join(tmp, ".omega", "memory.json")),
      approveTool, sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(), isTty: false, json: true, io: {}
    });
  }

  it("records each run's context in --context-store, with no policy store in effect", async () => {
    const chat = await chatRuntime(["--context-store", "chat-ctx.json"]);
    const output = await chat.app.runtime.run(spec, { input: QUESTION });
    const records = await runtimeRecords("chat-ctx.json");
    expect(records.map((record) => record.runId)).toContain(output.id);
    expect(existsSync(path.join(tmp, ".omega", "contexts.json"))).toBe(false);
  });

  it("applies its policy store, and a retire another process saves reaches its next run", async () => {
    const policy = await promotePolicy({ contexts: "contexts.json", policies: "policies.json" });
    const chat = await chatRuntime(["--context-repair-policy-record-store", "policies.json", "--context-store", "contexts.json"]);
    // Past a file store's 2 s window for a just-changed file: the first read keeps the file's signature, so only
    // the retire's change makes the session read the file again.
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    const shaped = await chat.app.runtime.run(spec, { input: QUESTION });
    const shapedRecord = (await runtimeRecords("contexts.json")).find((record) => record.runId === shaped.id);
    expect(shapedRecord?.repairPolicy).toMatchObject({ policyRecordId: policy.id });

    await retireContextRepairPolicy(new FileContextRepairPolicyStore(path.join(tmp, "policies.json")), { policyRecordId: policy.id, actorId: "ops" });
    const after = await chat.app.runtime.run(spec, { input: QUESTION });
    const afterRecord = (await runtimeRecords("contexts.json")).find((record) => record.runId === after.id);
    expect(afterRecord).toBeDefined();
    expect(afterRecord?.repairPolicy).toBeUndefined();
    expect(afterRecord?.version.refs.map((ref: any) => ref.id)).toEqual([m1.id]);
  });
});
