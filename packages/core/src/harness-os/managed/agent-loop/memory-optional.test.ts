import { writeFile } from "node:fs/promises";
import path from "node:path";
import { ManagedMemoryError } from "@omega/memory";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commitTurnEvidence } from "./evidence.js";
import { createWorkspaceArtifactHarvest } from "./workspace-artifacts/harvest.js";
import { harvestFixture, removeScratchDirs, scratchDir, sharedStore } from "./workspace-artifacts/harvest-context.fixture.js";
import { resolveWorkspaceArtifactHarvestOptions } from "./workspace-artifacts/options.js";
import { refusalStep } from "./workspace-artifacts/steps.js";
import type { ManagedTaskExecutionContext } from "../types.js";
import type { ToolResult } from "../../../types.js";

const memoryOff = () => new ManagedMemoryError("MMS_ACCESS_DENIED", "Managed memory for Console agents is off at launch");
afterEach(removeScratchDirs);

async function fixture(error?: Error, memoryEnabled?: boolean) {
  const f = harvestFixture({ rootDir: await scratchDir("omega-evidence-memory-"), artifacts: await sharedStore() });
  const appendMemory = vi.fn(error === undefined ? f.ctx.appendMemory : () => { throw error; });
  const ctx: ManagedTaskExecutionContext = { ...f.ctx, appendMemory, ...(memoryEnabled !== undefined ? { memoryEnabled } : {}) };
  return { ...f, ctx, appendMemory };
}

function toolEvidence(ctx: ManagedTaskExecutionContext, result: ToolResult = { id: "call", name: "fixture_tool", ok: true, content: { value: "done" } }) {
  return commitTurnEvidence({
    ctx, turnCalls: [{ id: "call", name: result.name, arguments: {} }], resultsByCallId: new Map([["call", result]]),
    narration: { assistantText: "Working" }, turnSpend: { costUsd: 0.5, tokens: 9 }, nextIndex: 0, isWriter: () => false
  });
}

describe("agent-loop execution evidence with optional memory", () => {
  it.each(["refused", "disabled", "enabled"] as const)("commits tool evidence when memory is %s", async (mode) => {
    const f = await fixture(mode === "enabled" ? undefined : memoryOff(), mode === "disabled" ? false : undefined);
    const result = await toolEvidence(f.ctx);
    expect(result.nextIndex).toBe(1);
    expect(result.committed).toEqual(f.committed);
    expect(f.committed[0]).toMatchObject({ index: 0, status: "passed", spend: { costUsd: 0.5, tokens: 9 }, assistantText: "Working", memoryEventIds: mode === "enabled" ? ["memory-1"] : [] });
    if (mode === "disabled") expect(f.appendMemory).not.toHaveBeenCalled();
    if (mode === "enabled") expect(f.memory).toEqual([{ kind: "observe", text: "tool fixture_tool (step 0): passed", data: { taskId: "task-harvest", stepIndex: 0, tool: "fixture_tool", status: "passed" }, tags: ["managed-agent", "agent-loop", "tool-step", "passed"] }]);
  });

  it("keeps memory tool refusals as failed tool steps rather than reporting memory success", async () => {
    const f = await fixture(memoryOff());
    const result = await toolEvidence(f.ctx, { id: "call", name: "memory_remember", ok: false, content: null, error: memoryOff().message });
    expect(result.committed[0]).toMatchObject({ status: "failed", memoryEventIds: [], spend: { costUsd: 0.5, tokens: 9 } });
    expect(result.committed[0]!.failureReason).toContain(memoryOff().message);
  });

  it("does not tolerate other memory errors while committing tool evidence", async () => {
    const error = new ManagedMemoryError("MMS_ACCESS_DENIED", "grant revoked");
    const f = await fixture(error);
    await expect(toolEvidence(f.ctx)).rejects.toBe(error);
    expect(f.committed).toEqual([]);
  });

  it.each(["refused", "disabled", "enabled"] as const)("keeps verified workspace artifact receipts when memory is %s", async (mode) => {
    const f = await fixture(mode === "enabled" ? undefined : memoryOff(), mode === "disabled" ? false : undefined);
    const harvest = createWorkspaceArtifactHarvest(f.ctx, resolveWorkspaceArtifactHarvestOptions(), await scratchDir("omega-evidence-state-"))!;
    await harvest.begin();
    await writeFile(path.join(f.ctx.workspace.rootDir, "result.txt"), "fixture deliverable");
    await harvest.harvestTurn({ nextIndex: 0, recorded: [] });
    expect(f.committed).toHaveLength(1);
    expect(f.committed[0]).toMatchObject({ index: 0, status: "passed", receiptId: "gtr-1", receiptStatus: "passed", memoryEventIds: mode === "enabled" ? ["memory-1"] : [] });
    expect(f.committed[0]!.artifactRefs).toHaveLength(1);
    expect(f.promotions).toHaveLength(1);
    if (mode === "disabled") expect(f.appendMemory).not.toHaveBeenCalled();
  });

  it("records all bounded artifact refusals without optional memory", async () => {
    const f = await fixture(memoryOff());
    const refusals = Array.from({ length: 21 }, (_, index) => ({ path: `empty-${index}.txt`, reason: "empty" as const }));
    const step = refusalStep(f.ctx, 0, refusals, resolveWorkspaceArtifactHarvestOptions());
    expect(step).toMatchObject({ status: "failed", memoryEventIds: [], resultMeta: { refused: refusals, omitted: 0 } });
    expect(step.failureReason).toContain("13 more");
    expect(f.appendMemory).toHaveBeenCalledTimes(21);
  });

  it("preserves verified artifacts when optional promotion-error memory is refused", async () => {
    const f = await fixture(memoryOff());
    const ctx = { ...f.ctx, promoteWork: () => { throw new Error("promotion unavailable"); } };
    const harvest = createWorkspaceArtifactHarvest(ctx, resolveWorkspaceArtifactHarvestOptions(), await scratchDir("omega-promotion-state-"))!;
    await harvest.begin();
    await writeFile(path.join(ctx.workspace.rootDir, "result.txt"), "fixture deliverable");
    await harvest.harvestTurn({ nextIndex: 0, recorded: [] });
    expect(f.committed[0]).toMatchObject({ status: "passed", receiptStatus: "passed", memoryEventIds: [] });
    expect(f.verifications).toHaveLength(1);
  });
});
