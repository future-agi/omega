import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockDecompositionProvider, runSocietyTree, type SocietyNodeDiagnosticInput } from "./society-tree.js";
import { verifySocietyCriterionReceipt } from "./society-criterion-receipt.js";

afterEach(() => vi.useRealTimers());
const charter = { goal: "Inspect evidence", successCriteria: ["Evidence checked"], budget: { steps: 3, depthRemaining: 0 }, authorityScope: ["inspect"] };
const candidates = [{ id: "inspector", name: "Inspector", capabilities: "explore" }, { id: "reviewer", name: "Reviewer", capabilities: "review" }];
const decompositionProvider = createMockDecompositionProvider([
  { id: "inspect", objective: "Inspect evidence", role: "explore", dependsOn: [], successCriterion: "Evidence checked" },
  { id: "review", objective: "Review evidence", role: "review", dependsOn: [], successCriterion: "Review checked" },
]);

describe("observational node diagnostics", () => {
  it("retains canonical completed-peer receipts on caller cancellation and rejects with the original error", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const error = new Error("caller canceled"); error.name = "AbortError";
    const snapshots: SocietyNodeDiagnosticInput[] = [];
    let ready = false;
    const pending = runSocietyTree(charter, candidates, { societyId: "owned-node" }, { runId: "owned-run", signal: controller.signal,
      onNodeDiagnostic: (input) => snapshots.push(input),
      runtimeOptions: { maxConcurrentSubtasks: 2, maxPeerRounds: 0, decompositionAuthority: "fixed", decompositionProvider,
        roles: [{ name: "explore", description: "inspect", required: true }, { name: "review", description: "review", required: true }],
        workerExecutor: async (input) => {
          if (input.subtaskId === "inspect") return "Evidence checked";
          ready = true;
          return await new Promise<string>((_resolve, reject) => input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true }));
        },
        workerCriterionVerifier: (input) => ({ satisfied: input.subtaskId === "inspect", reason: "host observation",
          evidence: input.subtaskId === "inspect" ? [{ toolResultId: "read-a", toolName: "read_file", resultSha256: "a".repeat(64) }] : [] }),
      },
    });
    const rejected = expect(pending).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(true);
    controller.abort(error);
    await vi.advanceTimersByTimeAsync(0);
    await rejected;
    const snapshot = snapshots.find((entry) => entry.phase === "aborted")!;
    expect(snapshot).toMatchObject({ runId: "owned-run", nodeId: "owned-node", outcome: "canceled" });
    expect(snapshot.runResult?.criterionVerificationReceipts).toEqual(expect.arrayContaining([expect.objectContaining({ subtaskId: "inspect", status: "verified" })]));
    expect(snapshot.runResult?.criterionVerificationReceipts?.every(verifySocietyCriterionReceipt)).toBe(true);
    expect(Object.isFrozen(snapshot.runResult)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores observer failure and does not add provider calls or alter the returned tree", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-16T00:00:00.000Z"));
    const run = async (observe: boolean) => {
      let nextId = 0;
      let calls = 0;
      const result = await runSocietyTree(charter, candidates, { societyId: "stable-node" }, { runId: "stable-run", clock: () => 0,
        nowIso: () => "2026-09-16T00:00:00.000Z", idGen: () => `id-${nextId++}`,
        ...(observe ? { onNodeDiagnostic: () => { throw new Error("observer failed"); } } : {}),
        runtimeOptions: { maxPeerRounds: 0, decompositionAuthority: "fixed", decompositionProvider,
          roles: [{ name: "explore", description: "inspect", required: true }, { name: "review", description: "review", required: true }],
          workerExecutor: async () => { calls += 1; return "Evidence checked. Review checked."; },
        },
      });
      // Agent response message UUIDs use their own generator. Compare every other returned value.
      return { result: JSON.parse(JSON.stringify(result, (key, value: unknown) => key === "id" && typeof value === "string"
        && /^msg_[a-f0-9-]{36}$/.test(value) ? "generated-message-id" : value)), calls };
    };
    expect(await run(true)).toEqual(await run(false));
  });
});
