import { describe, expect, it } from "vitest";
import { createMockDecompositionProvider, createSocietyCriterionReceipt, runSocietyTree,
  type JsonObject, type SocietyRunResult, type SocietyTreeResult } from "@omega/core";
import { createSocietyExecutionRecorder, SOCIETY_EXECUTION_DIAGNOSTIC_MAX_BYTES } from "./execution-diagnostics.js";

async function fixture(): Promise<SocietyTreeResult> {
  return await runSocietyTree({ goal: "PRIVATE_GOAL", successCriteria: ["PRIVATE_CRITERION"], budget: { steps: 3, depthRemaining: 0 }, authorityScope: ["inspect"] },
    [{ id: "worker", name: "Worker", capabilities: "explore" }, { id: "reviewer", name: "Reviewer", capabilities: "review" }], { societyId: "node-a" }, {
      runId: "run-a", runtimeOptions: { maxPeerRounds: 0, decompositionAuthority: "fixed",
        decompositionProvider: createMockDecompositionProvider([{ id: "inspect", objective: "PRIVATE_OBJECTIVE", role: "explore", dependsOn: [], successCriterion: "PRIVATE_CRITERION" },
          { id: "review", objective: "PRIVATE_REVIEW", role: "review", dependsOn: ["inspect"], successCriterion: "PRIVATE_REVIEW_CRITERION" }]),
        workerExecutor: async () => "PRIVATE_ARTIFACT", roles: [{ name: "explore", description: "inspect", required: true }, { name: "review", description: "review", required: true }],
      },
    });
}

function receipt(societyId = "node-a", subtaskId = "inspect") {
  return createSocietyCriterionReceipt({ societyId, subtaskId, assignee: "worker", attempt: 1,
    successCriterion: "PRIVATE_CRITERION", artifact: "PRIVATE_ARTIFACT", status: "verified", reason: "PRIVATE_REASON",
    evidence: [{ toolResultId: "tool-a", toolName: "read_file", resultSha256: "a".repeat(64) }] });
}

describe("bounded canonical society execution projection", () => {
  it("projects only same-node valid receipt references and preserves failed authority across serialization", async () => {
    const tree = await fixture();
    const own = receipt();
    const forged = { ...own, status: "unverified" as const };
    const canonical: SocietyRunResult = { ...tree.rootResult.runResult, criterionVerificationReceipts: [own, receipt("foreign-node"), forged] };
    const recorder = createSocietyExecutionRecorder();
    recorder.observe({ runId: tree.runId, nodeId: "node-a", phase: "members-settled", runResult: canonical });
    recorder.observe({ runId: tree.runId, nodeId: "node-a", phase: "aborted", outcome: "canceled" });
    recorder.observe({ runId: "foreign-run", nodeId: "foreign-node", phase: "terminal", runResult: { ...canonical, societyId: "foreign-node" } });
    recorder.observe({ runId: tree.runId, nodeId: "wrong-owner", phase: "terminal", runResult: canonical });
    const value = JSON.parse(JSON.stringify(recorder.snapshot("deadline", { inputTokens: 7, outputTokens: 3 }, "not-observed")));
    expect(value).toMatchObject({ outcome: "deadline", runId: "run-a", omitted: { invalidReceipts: 2, foreignObservations: 2 },
      usage: { scope: "cli-provider-wrapper", inputTokens: 7, outputTokens: 3, billingComplete: false, nestedRuntime: "not-observed" } });
    expect(value.nodes).toHaveLength(1);
    expect(value.nodes[0]).toMatchObject({ phase: "aborted", outcome: "canceled", canonicalResult: "present",
      criteria: [{ receiptId: own.receiptId, status: "verified", criterionSha256: own.criterionSha256, evidence: [{ toolResultId: "tool-a" }] }] });
    expect(JSON.stringify(value)).not.toContain("PRIVATE_");
    expect(JSON.stringify(value)).not.toContain("foreign-node");
    recorder.close();
    recorder.observe({ runId: "run-a", nodeId: "node-a", phase: "terminal", outcome: "succeeded" });
    expect(recorder.snapshot("deadline", { inputTokens: 7, outputTokens: 3 }, "not-observed")).toEqual(value);
    // SOC-S2: a member runner that reported its usage into the society ledger is labelled observed; no runner, same-wrapper.
    expect(recorder.snapshot("deadline", { inputTokens: 7, outputTokens: 3 }, "observed").usage).toMatchObject({ nestedRuntime: "observed" });
    expect(recorder.snapshot("deadline", { inputTokens: 7, outputTokens: 3 }).usage).toMatchObject({ nestedRuntime: "same-wrapper" });
  });

  it("bounds rows, dependencies and serialized bytes without truncating identifiers into collisions", async () => {
    const tree = await fixture();
    const base = tree.rootResult.runResult;
    const recorder = createSocietyExecutionRecorder();
    const dependencies = Array.from({ length: 140 }, (_, j) => `dep-${j}-${"y".repeat(140)}`);
    const lanes = Array.from({ length: 8_300 }, (_, i) => ({ subtaskId: `item-${i}-${"x".repeat(140)}`, dependsOn: dependencies,
      assignee: "worker", state: "done" as const, attempts: 1 }));
    for (let n = 0; n < 40; n += 1) {
      const nodeId = `node-${n}`;
      recorder.observe({ runId: "run-limit", nodeId, phase: "terminal", outcome: "failed", runResult: { ...base, societyId: nodeId,
        subtaskExecution: lanes, criterionVerificationReceipts: Array.from({ length: 140 }, (_, i) => receipt(nodeId, `item-${i}`)) } });
    }
    const value = recorder.snapshot("failed", { inputTokens: Number.NaN, outputTokens: Number.POSITIVE_INFINITY });
    expect(Buffer.byteLength(JSON.stringify(value), "utf8")).toBeLessThanOrEqual(SOCIETY_EXECUTION_DIAGNOSTIC_MAX_BYTES);
    expect(value.omitted).toMatchObject({ byteLimited: true });
    const omitted = value.omitted as JsonObject;
    expect(omitted.nodeObservations).toBeGreaterThan(0);
    expect(omitted.members).toBeGreaterThan(0);
    expect(omitted.criteria).toBeGreaterThan(0);
    expect(value.usage).toMatchObject({ inputTokens: null, outputTokens: null });
    const ids = createSocietyExecutionRecorder();
    for (const nodeId of [`${"a".repeat(160)}X`, `${"a".repeat(160)}Y`, "line\nPRIVATE_PAYLOAD"])
      ids.observe({ runId: "id-scope", nodeId, phase: "aborted" });
    const rows = ids.snapshot("failed").nodes as JsonObject[];
    expect(new Set(rows.map((row) => row.nodeId)).size).toBe(3);
    expect(rows.every((row) => /^sha256:[a-f0-9]{64}$/.test(String(row.nodeId)))).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("PRIVATE_PAYLOAD");
  });

  it("keeps duplicate subtask IDs separate across nodes and completed peers on a failed tree", async () => {
    const tree = await fixture();
    const child = { ...tree.rootResult, runResult: { ...tree.rootResult.runResult, societyId: "child", criterionVerificationReceipts: [receipt("child")] }, succeeded: true };
    const parent = { ...tree.rootResult, succeeded: false, subResults: new Map([["child", child]]) };
    const recorder = createSocietyExecutionRecorder();
    recorder.observe({ runId: tree.runId, nodeId: "node-a", phase: "terminal", outcome: "canceled", runResult: parent.runResult });
    recorder.observeTree({ ...tree, rootResult: parent });
    const value = recorder.snapshot("failed");
    expect(value).toMatchObject({ outcome: "failed", nodes: [expect.objectContaining({ nodeId: "node-a", outcome: "canceled" }),
      expect.objectContaining({ nodeId: "child", parentId: "node-a", outcome: "succeeded", criteria: [expect.objectContaining({ subtaskId: "inspect" })] })] });
    expect((value.nodes as JsonObject[]).map((row) => (row.members as JsonObject[])[0]?.subtaskId)).toEqual(["inspect", "inspect"]);
  });
});
