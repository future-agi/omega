// The CLI half of promoted context repair policies: a policy promoted with `omega context
// repair-policy-promote` (in the documented default store, or the one --context-repair-policy-record-store
// names) shapes a later `omega run`, whose context record cites it in repairPolicy; the governed
// repair-policy-retire of the only version gives the baseline context hash back, and repair-policy-rollback
// of v2 gives v1's exact context version id back. A quarantined (unbound) policy shapes no run, and both the
// run (stderr) and the record list name the exact command that re-promotes it. A capture with --org-id binds the
// policy promoted from it to that org, and an executed rollback to a quarantined version is refused.
// Deterministic: the echo model, temp-dir file stores, in-process commands; no network, no model call.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore } from "@omega/core";
import { installNetworkGuard } from "@omega/core/testing";
import { contextCommand, type ContextCommandIo } from "./context-command.js";

const QUESTION = "How long do refunds take?";

describe("omega run applies promoted context repair policies", { timeout: 60_000 }, () => {
  let tmp: string;
  let prevCwd: string;
  let prevExit: typeof process.exitCode;

  beforeAll(async () => {
    // No network: an attempt to reach any host throws.
    installNetworkGuard();
    await import("./cli-main.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-repair-policy-"));
    prevCwd = process.cwd();
    process.chdir(tmp);
    prevExit = process.exitCode;
    process.exitCode = undefined;
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega-home"));
    const spec = (topK: number) => JSON.stringify({
      id: "support", name: "Support", instructions: "Answer from memory.", model: "echo", tools: [],
      memory: { enabled: true, scopes: ["agent"], topK }
    });
    await writeFile(path.join(tmp, "agent.json"), spec(1));
    await writeFile(path.join(tmp, "wide2.json"), spec(2));
    await writeFile(path.join(tmp, "wide3.json"), spec(3));
    const memory = new FileMemoryStore(path.join(tmp, ".omega", "memory.json"));
    for (const [content, importance] of [
      ["Refunds take 5 days to arrive.", 0.9],
      ["Refunds above 500 USD take a manager approval.", 0.8],
      ["Refunds of chargebacks take a finance review.", 0.7]
    ] as const) {
      await memory.put({ scope: "agent", agentId: "support", kind: "semantic", content, tags: [], importance });
    }
  });

  afterEach(async () => {
    process.chdir(prevCwd);
    process.exitCode = prevExit;
    vi.unstubAllEnvs();
    await rm(tmp, { recursive: true, force: true });
  });

  it("a policy promoted with the CLI shapes a later omega run; retiring the only version gives the baseline context hash", async () => {
    const baseline = await cliRunRecord(["--context-store", ".omega/contexts.json"]);
    expect(baseline.repairPolicy).toBeUndefined();

    const wide = await capture("wide2.json");
    const v1 = await promoteRepair(baseline.id, wide.id);
    expect(v1).toMatchObject({ status: "promoted", version: 1 });

    // The documented default store (.omega/context-repair-policy-records.json) is read with no flag.
    const shaped = await cliRunRecord([]);
    expect(shaped.repairPolicy).toMatchObject({ policyRecordId: v1.id, version: 1, preferredContextRecordId: wide.id, missingRefs: 0 });
    expect(shaped.version.refs.map((ref: any) => ref.id)).toEqual(wide.version.refs.map((ref: any) => ref.id));
    expect(shaped.contextVersionId).not.toBe(baseline.contextVersionId);
    // The baseline recalled the top record only (--memory-store), the policy pins the reviewed two.
    expect(baseline.version.refs).toHaveLength(1);
    expect(shaped.version.refs).toHaveLength(2);
    // The promotion bound the policy to its capture: no org and no user, as these commands run.
    expect(v1.binding).toEqual({ orgId: null, contextRecordId: wide.id, boundAt: wide.capturedAt });
    // --no-context-repair-policy consults none.
    expect((await cliRunRecord(["--context-store", ".omega/contexts.json", "--no-context-repair-policy"])).repairPolicy).toBeUndefined();

    // A first version has nothing to roll back to; the error names the retire command.
    await expect(contextCommand(["repair-policy-rollback", "--current", v1.id, "--execute", "--approved", "--approved-by", "ops"], silentIo()))
      .rejects.toThrow(`omega context repair-policy-retire ${v1.id} --actor <id>`);
    // Retire is governed: no actor, no retire.
    await expect(contextCommand(["repair-policy-retire", v1.id], silentIo())).rejects.toThrow(/--actor <id>/);
    const retired = await runContextCommand(["repair-policy-retire", v1.id, "--actor", "ops", "--reason", "back to search", "--json"]);
    expect(retired.receipt).toMatchObject({ policyRecordId: v1.id, version: 1, previousStatus: "promoted", actorId: "ops", reason: "back to search" });
    expect(String(retired.receipt.id)).toMatch(/^ctxpolicyretire_/);
    const stored = await runContextCommand(["repair-policy-record-get", v1.id, "--json"]);
    expect(stored.record).toMatchObject({ status: "retired", reviewerId: "ops", metadata: { retireReceipt: { id: retired.receipt.id } } });

    const restored = await cliRunRecord([]);
    expect(restored.repairPolicy).toBeUndefined();
    expect(restored.contextVersionId).toBe(baseline.contextVersionId);
  });

  it("repair-policy-rollback of v2 gives the next omega run v1's exact context version id, and is governed", async () => {
    const baseline = await cliRunRecord(["--context-store", ".omega/contexts.json"]);
    const wide2 = await capture("wide2.json");
    const v1 = await promoteRepair(baseline.id, wide2.id);
    const underV1 = await cliRunRecord([]);
    expect(underV1.repairPolicy).toMatchObject({ policyRecordId: v1.id });

    const wide3 = await capture("wide3.json");
    const v2 = await promoteRepair(wide2.id, wide3.id);
    expect(v2).toMatchObject({ version: 2, previousVersionId: v1.id });
    const underV2 = await cliRunRecord([]);
    expect(underV2.repairPolicy).toMatchObject({ policyRecordId: v2.id, version: 2 });
    expect(underV2.contextVersionId).not.toBe(underV1.contextVersionId);

    // Executing a rollback needs the approving actor.
    await expect(contextCommand(["repair-policy-rollback", "--current", v2.id, "--execute", "--approved"], silentIo())).rejects.toThrow(/--approved-by <id>/);
    const rollback = await runContextCommand(["repair-policy-rollback", "--current", v2.id, "--execute", "--approved", "--approved-by", "ops", "--approval-id", "CHG-1", "--json"]);
    expect(rollback).toMatchObject({ persisted: true, rollback: expect.objectContaining({ status: "applied", restoredPolicy: expect.objectContaining({ id: v1.id }) }) });
    const records = await runContextCommand(["repair-policy-record-list", "--json", "--full"]);
    expect(records.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: v1.id, status: "promoted", reviewerId: "ops", metadata: expect.objectContaining({ rolledBackBy: "ops", rollbackApplicationId: rollback.rollback.id }) }),
      expect.objectContaining({ id: v2.id, status: "retired" })
    ]));

    const afterRollback = await cliRunRecord([]);
    expect(afterRollback.repairPolicy).toMatchObject({ policyRecordId: v1.id, version: 1 });
    expect(afterRollback.contextVersionId).toBe(underV1.contextVersionId);
  });

  it("a quarantined policy shapes no omega run; the run and the record list name the exact re-promote command, which binds it", async () => {
    const baseline = await cliRunRecord(["--context-store", ".omega/contexts.json"]);
    const wide = await capture("wide2.json");
    const policy = await promoteRepair(baseline.id, wide.id, ["--policy-store", "policies.json"]);
    // The record as a store written before bindings existed holds it: no binding key.
    const raw = JSON.parse(await readFile(path.join(tmp, "policies.json"), "utf8"));
    for (const record of raw.contextRepairPolicies) delete record.binding;
    await writeFile(path.join(tmp, "policies.json"), JSON.stringify(raw, null, 2));
    const command = `omega context repair-policy-promote ${policy.applicationId} --status promoted --policy-id ${policy.policyId} --policy-store policies.json`;

    const { record, stderr } = await cliRun(["--context-repair-policy-record-store", "policies.json"]);
    expect(record.repairPolicy).toBeUndefined();
    expect(record.contextVersionId).toBe(baseline.contextVersionId);
    expect(stderr).toContain(`Context repair policy ${policy.policyId} v1 (${policy.id}) is quarantined`);
    expect(stderr).toContain(`Re-promote it: ${command}`);

    const listed = await runContextCommand(["repair-policy-record-list", "--policy-store", "policies.json", "--json"]);
    expect(listed.records[0]).toMatchObject({ id: policy.id, quarantined: true, notice: { reason: "unbound", repromoteCommand: command } });
    const text = await runContextCommandText(["repair-policy-record-list", "--policy-store", "policies.json"]);
    expect(text).toContain(`Re-promote it: ${command}`);

    // The exact command, as printed, binds a new record and supersedes the quarantined one.
    const repromoted = await runContextCommand([...command.split(" ").slice(2), "--json"]);
    expect(repromoted.record).toMatchObject({ status: "promoted", binding: { orgId: null, contextRecordId: wide.id } });
    const after = await cliRun(["--context-repair-policy-record-store", "policies.json"]);
    expect(after.record.repairPolicy).toMatchObject({ policyRecordId: repromoted.record.id });
    expect(after.stderr).not.toContain("is quarantined");
    // An explicit store that does not exist is an error, not "no policies".
    const missing = await cliRunRaw(["--context-repair-policy-record-store", "nope.json"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("Context repair policy record store not found: nope.json");
  });

  it("omega context capture --org-id binds the policy promoted from it to that org, so an omega run (no org) is not shaped by it", async () => {
    const before = await capture("agent.json", ["--org-id", "org-a"]);
    const after = await capture("wide2.json", ["--org-id", "org-a"]);
    expect(before.orgId).toBe("org-a");
    expect(after.orgId).toBe("org-a");
    const policy = await promoteRepair(before.id, after.id);
    expect(policy).toMatchObject({ status: "promoted", binding: { orgId: "org-a", contextRecordId: after.id } });
    const { record, stderr } = await cliRun([]);
    expect(record.repairPolicy).toBeUndefined();
    expect(record.version.refs).toHaveLength(1);
    expect(stderr).not.toContain("is quarantined");
  });

  it("an executed repair-policy-rollback to a quarantined (unbound) version is refused and changes nothing", async () => {
    const baseline = await cliRunRecord(["--context-store", ".omega/contexts.json"]);
    const wide2 = await capture("wide2.json");
    const v1 = await promoteRepair(baseline.id, wide2.id, ["--policy-store", "policies.json"]);
    const wide3 = await capture("wide3.json");
    const v2 = await promoteRepair(wide2.id, wide3.id, ["--policy-store", "policies.json"]);
    expect(v2).toMatchObject({ version: 2, previousVersionId: v1.id });
    // Both versions as a store written before bindings existed holds them: no binding key.
    const raw = JSON.parse(await readFile(path.join(tmp, "policies.json"), "utf8"));
    for (const record of raw.contextRepairPolicies) delete record.binding;
    await writeFile(path.join(tmp, "policies.json"), JSON.stringify(raw, null, 2));
    const storedBefore = await readFile(path.join(tmp, "policies.json"), "utf8");

    await expect(contextCommand([
      "repair-policy-rollback", "--current", v2.id, "--execute", "--approved", "--approved-by", "ops", "--policy-store", "policies.json"
    ], silentIo())).rejects.toThrow(`Rollback policy record ${v1.id} is quarantined`);
    expect(await readFile(path.join(tmp, "policies.json"), "utf8")).toBe(storedBefore);
  });

  async function capture(spec: string, extra: string[] = []): Promise<any> {
    return (await runContextCommand(["capture", "--spec", spec, "--memory-store", ".omega/memory.json", "--input", QUESTION, ...extra, "--json"])).context;
  }

  /** repair-optimize -> repair-apply -> repair-policy-promote (status promoted) with the CLI's default stores. */
  async function promoteRepair(beforeId: string, afterId: string, extra: string[] = []): Promise<any> {
    const plan = await runContextCommand(["repair-optimize", "--before", beforeId, "--after", afterId, "--min-score-to-promote", "0.5", "--json"]);
    const reviewed = plan.plan.actions.filter((action: any) => action.status === "review_required").map((action: any) => action.id);
    const completed = plan.plan.actions.filter((action: any) => action.kind === "rehearse_repair").map((action: any) => action.id);
    const application = await runContextCommand([
      "repair-apply", "--before", beforeId, "--after", afterId, "--min-score-to-promote", "0.5",
      ...(reviewed.length > 0 ? ["--reviewed-actions", reviewed.join(",")] : []),
      ...(completed.length > 0 ? ["--completed-actions", completed.join(",")] : []),
      "--rehearsal-evidence", "rehearsal-1", "--application-evidence", "review-1", "--actor", "ops", "--json"
    ]);
    expect(application.summary).toMatchObject({ status: "applied", applied: true });
    const promoted = await runContextCommand(["repair-policy-promote", application.application.id, "--status", "promoted", "--reviewer", "ops", ...extra, "--json"]);
    expect(promoted.recorded).toBe(true);
    return promoted.record;
  }

  /** `omega run` on agent.json; returns its context record from .omega/contexts.json and its stderr. */
  async function cliRun(extra: string[]): Promise<{ record: any; stderr: string }> {
    const before = await contextIds();
    const result = await cliRunRaw(extra);
    expect(result.code, result.stderr).toBeUndefined();
    const records = JSON.parse(await readFile(path.join(tmp, ".omega", "contexts.json"), "utf8")).contextVersions as any[];
    const added = records.filter((record) => !before.has(record.id) && record.source === "runtime");
    expect(added).toHaveLength(1);
    return { record: added[0], stderr: result.stderr };
  }

  async function cliRunRecord(extra: string[]): Promise<any> {
    return (await cliRun(extra)).record;
  }

  async function contextIds(): Promise<Set<string>> {
    try {
      return new Set((JSON.parse(await readFile(path.join(tmp, ".omega", "contexts.json"), "utf8")).contextVersions as any[]).map((record) => record.id));
    } catch {
      return new Set();
    }
  }
});

async function cliRunRaw(extra: string[]): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { stdout += chunk.toString(); return true; });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { stderr += chunk.toString(); return true; });
  const exitBefore = process.exitCode;
  process.exitCode = undefined;
  try {
    const { main } = await import("./cli-main.js");
    try {
      await main(["run", "--spec", "agent.json", "--input", QUESTION, "--memory-store", ".omega/memory.json", ...extra]);
    } catch (error) {
      stderr += `${error instanceof Error ? error.message : String(error)}\n`;
      process.exitCode = 1;
    }
    return { stdout, stderr, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    process.exitCode = exitBefore;
    out.mockRestore();
    err.mockRestore();
  }
}

function silentIo(): ContextCommandIo {
  return { stdout: { write: () => undefined } };
}

async function runContextCommandText(args: string[]): Promise<string> {
  const chunks: string[] = [];
  await contextCommand(args, { stdout: { write: (chunk: string) => { chunks.push(chunk); } } });
  return chunks.join("");
}

async function runContextCommand(args: string[]): Promise<any> {
  return JSON.parse(await runContextCommandText(args)) as any;
}
