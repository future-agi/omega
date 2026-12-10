import { afterEach, describe, expect, it, vi } from "vitest";
import { completedMemberResults } from "./delegate-society-derive.js";
import { verifySocietyCriterionReceipt } from "./society-criterion-receipt.js";
import { getAbortedSocietyRunResult, runSociety } from "./society-runtime.js";
import { createMockDecompositionProvider, runSocietyTree, type RunSocietyTreeOptions } from "./society-tree.js";

afterEach(() => vi.useRealTimers());

const charter = { goal: "Inspect independent workspace evidence", successCriteria: ["Both scopes have verified source evidence"],
  budget: { steps: 5, depthRemaining: 0 }, authorityScope: ["inspect"] };
const candidates = [{ id: "analysis", name: "Analysis", capabilities: "explore inspect" },
  { id: "review", name: "Review", capabilities: "review test" }];
const decompositionProvider = createMockDecompositionProvider([
  { id: "analysis-lane", objective: "Inspect workspace constraints", role: "explore", dependsOn: [], successCriterion: "Constraints cited" },
  { id: "review-lane", objective: "Review test coverage gaps", role: "review", dependsOn: [], successCriterion: "Coverage gaps cited" },
]);

function fixture(cooperative: boolean, durable = false) {
  let releaseStalled!: (artifact: string) => void;
  let cleanedUp = false;
  let stalledSignal: AbortSignal | undefined;
  const terminals: Array<{ subtaskId: string; outcome: string; evidenceSummary: string }> = [];
  const events: string[] = [];
  const options: RunSocietyTreeOptions = {
    maxWallClockMs: 60_000,
    afterMemberTask: (input) => { terminals.push({ subtaskId: input.subtaskId, outcome: input.outcome, evidenceSummary: input.evidenceSummary }); },
    onEvent: (event) => {
      if (event.kind === "agent.task.completed" && event.metadata?.["ok"] === true) events.push(String(event.metadata["subtaskId"]));
    },
    runtimeOptions: {
      decompositionProvider, decompositionAuthority: "fixed", maxConcurrentSubtasks: 2, maxPeerRounds: 0,
      roles: [{ name: "explore", description: "inspect", required: true }, { name: "review", description: "review", required: true }],
      termination: { perSubtaskMs: 60_000 }, durableDispatch: { enabled: durable },
      workerExecutor: async (input) => {
        if (input.subtaskId === "analysis-lane") return "Constraints cited from the observed README.";
        stalledSignal = input.signal;
        return new Promise<string>((resolve, reject) => {
          releaseStalled = resolve;
          input.signal?.addEventListener("abort", () => { cleanedUp = cooperative; if (cooperative) reject(input.signal?.reason); }, { once: true });
        });
      },
      workerCriterionVerifier: (input) => ({ satisfied: input.subtaskId === "analysis-lane",
        evidence: input.subtaskId === "analysis-lane" ? [{ toolResultId: "readme-result", toolName: "file_read", resultSha256: "a".repeat(64) }] : [],
        reason: input.subtaskId === "analysis-lane" ? "Exact observed constraint evidence" : "No coverage evidence" }),
    },
  };
  return { options, terminals, events, signal: () => stalledSignal, cleanedUp: () => cleanedUp,
    release: () => releaseStalled("A late unverified coverage claim") };
}

describe("settled evidence survives the shared society deadline", () => {
  it.each([true, false])("retains the canonical completed receipt with cooperative stalled worker=%s", async (cooperative) => {
    vi.useFakeTimers();
    const state = fixture(cooperative);
    const pending = runSocietyTree(charter, candidates, { quorum: 1 }, state.options);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.events).toEqual(["analysis-lane"]);
    // The execution deadline stays 60s; the existing 10s cancellation drain is
    // only needed for the intentionally non-cooperative fixture.
    await vi.advanceTimersByTimeAsync(71_000);
    const result = await pending;
    expect(result.rootResult.succeeded).toBe(false);
    expect(result.rootResult.terminationReason).toContain("maxWallClockMs:60000");
    expect(completedMemberResults(result.rootResult).map((member) => member["subtaskId"])).toEqual(["analysis-lane"]);
    const receipts = result.rootResult.runResult.criterionVerificationReceipts ?? [];
    const completed = receipts.find((receipt) => receipt.subtaskId === "analysis-lane");
    expect(completed).toMatchObject({ status: "verified", successCriterion: "Constraints cited",
      evidence: [{ toolResultId: "readme-result", toolName: "file_read", resultSha256: "a".repeat(64) }] });
    expect(verifySocietyCriterionReceipt(completed)).toBe(true);
    expect(receipts.filter((receipt) => receipt.status === "verified")).toHaveLength(1);
    expect(receipts.find((receipt) => receipt.subtaskId === "review-lane")?.status).toBe("unverified");
    expect(result.rootResult.runResult.mergedArtifact).toContain("Constraints cited from the observed README.");
    expect(state.terminals.map(({ subtaskId, outcome }) => ({ subtaskId, outcome }))).toEqual([
      { subtaskId: "analysis-lane", outcome: "completed" }, { subtaskId: "review-lane", outcome: "canceled" },
    ]);
    expect(state.terminals.find((entry) => entry.outcome === "canceled")?.evidenceSummary)
      .toBe("Member execution timed out after 60000ms.");
    expect(state.signal()?.aborted).toBe(true);
    expect(state.cleanedUp()).toBe(cooperative);
    const snapshot = JSON.stringify(result.rootResult.runResult);
    expect(Object.isFrozen(result.rootResult.runResult)).toBe(true);
    expect(Object.isFrozen(receipts)).toBe(true);
    state.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.stringify(result.rootResult.runResult)).toBe(snapshot);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still rejects the original user abort after a peer completed", async () => {
    vi.useFakeTimers();
    const state = fixture(true, true);
    const controller = new AbortController();
    const failure = new Error("User canceled this run"); failure.name = "AbortError";
    let societyId = "";
    const pending = runSocietyTree(charter, candidates, { quorum: 1 }, {
      ...state.options, signal: controller.signal, beforeNode: (input) => { societyId = input.nodeId; },
    });
    const rejected = expect(pending).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.events).toEqual(["analysis-lane"]);
    controller.abort(failure);
    await vi.advanceTimersByTimeAsync(0);
    await rejected;
    const snapshot = getAbortedSocietyRunResult(failure, societyId);
    expect(snapshot?.criterionVerificationReceipts?.filter((receipt) => receipt.status === "verified")).toHaveLength(1);
    expect(snapshot?.durableDispatch).toMatchObject({ submitted: 2, completed: 1, failed: 1, drained: true });
    expect(state.terminals.find((entry) => entry.outcome === "canceled")?.evidenceSummary).toBe(failure.message);
    expect(state.cleanedUp()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { name: "whole-tree timer first", treeMs: 120_000, memberMs: 120_000, formationMs: 0, allowedMs: 120_000 },
    { name: "tree allowance shorter after formation", treeMs: 60_000, memberMs: 60_000, formationMs: 10_000, allowedMs: 50_000 },
    { name: "member timer first", treeMs: 60_000, memberMs: 10_000, formationMs: 0, allowedMs: 10_000 },
  ])("retains the real canceled member deadline with $name", async ({ treeMs, memberMs, formationMs, allowedMs }) => {
    vi.useFakeTimers();
    const state = fixture(true);
    const pending = runSocietyTree(charter, candidates, { quorum: 1 }, {
      ...state.options, maxWallClockMs: treeMs,
      runtimeOptions: {
        ...state.options.runtimeOptions, termination: { perSubtaskMs: memberMs },
        decompositionProvider: {
          ...decompositionProvider,
          generate: async (request) => {
            if (formationMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, formationMs));
            return decompositionProvider.generate(request);
          },
        },
      },
    });
    await vi.advanceTimersByTimeAsync(formationMs);
    expect(state.events).toEqual(["analysis-lane"]);
    await vi.advanceTimersByTimeAsync(allowedMs);
    const result = await pending;
    expect(result.rootResult.succeeded).toBe(false);
    expect(state.terminals).toHaveLength(2);
    expect(state.terminals.find((entry) => entry.outcome === "canceled")?.evidenceSummary)
      .toBe(`Member execution timed out after ${allowedMs}ms.`);
    const receipts = result.rootResult.runResult.criterionVerificationReceipts ?? [];
    expect(receipts.map((receipt) => [receipt.subtaskId, receipt.status])).toEqual([
      ["analysis-lane", "verified"], ["review-lane", "unverified"],
    ]);
    expect(state.cleanedUp()).toBe(true);
    expect(state.signal()?.reason.name).toBe(memberMs < treeMs - formationMs ? "AbortError" : "Error");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not infer a deadline from an identically worded user abort", async () => {
    vi.useFakeTimers();
    const state = fixture(true);
    const controller = new AbortController();
    const failure = new Error("maxWallClockMs:60000"); failure.name = "AbortError";
    const pending = runSocietyTree(charter, candidates, { quorum: 1 }, { ...state.options, signal: controller.signal });
    const rejected = expect(pending).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(failure);
    await vi.advanceTimersByTimeAsync(0);
    await rejected;
    expect(state.terminals.find((entry) => entry.outcome === "canceled")?.evidenceSummary).toBe(failure.message);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not call a deadline during finalization an executor timeout", async () => {
    vi.useFakeTimers();
    const state = fixture(true);
    let releaseFinalization!: () => void;
    const finalization = new Promise<void>((resolve) => { releaseFinalization = resolve; });
    const pending = runSocietyTree(charter, candidates, { quorum: 1 }, {
      ...state.options, maxWallClockMs: 10_000,
      runtimeOptions: {
        ...state.options.runtimeOptions,
        workerExecutor: async (input) => input.subtaskId === "review-lane"
          ? "Executor returned its review artifact before the deadline."
          : state.options.runtimeOptions!.workerExecutor!(input),
        workerCriterionVerifier: async (input) => {
          if (input.subtaskId === "review-lane") await finalization;
          return state.options.runtimeOptions!.workerCriterionVerifier!(input);
        },
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.events).toEqual(["analysis-lane"]);
    await vi.advanceTimersByTimeAsync(10_000);
    releaseFinalization();
    const result = await pending;
    expect(result.rootResult.succeeded).toBe(false);
    expect(state.terminals.find((entry) => entry.outcome === "canceled")?.evidenceSummary).toBe("maxWallClockMs:10000");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves a nondeadline executor failure as failed criterion evidence", async () => {
    vi.useFakeTimers();
    const state = fixture(true);
    const pending = runSocietyTree(charter, candidates, { quorum: 1 }, {
      ...state.options,
      runtimeOptions: {
        ...state.options.runtimeOptions,
        workerExecutor: async (input) => {
          if (input.subtaskId === "review-lane") throw new Error("Worker transport disconnected");
          return state.options.runtimeOptions!.workerExecutor!(input);
        },
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    const result = await pending;
    expect(result.rootResult.succeeded).toBe(false);
    const failed = state.terminals.find((entry) => entry.subtaskId === "review-lane");
    expect(failed?.outcome).toBe("failed");
    expect(failed?.evidenceSummary).toContain("unverified criterion receipt");
    expect(failed?.evidenceSummary).toContain("Worker transport disconnected");
    expect(failed?.evidenceSummary).not.toContain("timed out");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("isolates concurrent canonical snapshots sharing the same abort error", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const failure = new Error("Shared cancellation"); failure.name = "AbortError";
    const completed: string[] = [];
    const runs = ["scope-a", "scope-b"].map((societyId) => {
      const state = fixture(true);
      return runSociety(`Inspect ${societyId}`, candidates, { societyId }, {
        ...state.options.runtimeOptions,
        signal: controller.signal,
        decompositionProvider: createMockDecompositionProvider([
          { id: "analysis-lane", objective: `Inspect ${societyId} constraints`, role: "explore", dependsOn: [], successCriterion: `Criterion ${societyId}` },
          { id: "review-lane", objective: `Review ${societyId} coverage`, role: "review", dependsOn: [], successCriterion: `Review ${societyId}` },
        ]),
        workerExecutor: async (input) => input.subtaskId === "analysis-lane"
          ? `Observed artifact for ${societyId}`
          : state.options.runtimeOptions!.workerExecutor!(input),
        onMemberEvent: (event) => {
          if (event.kind === "member.completed" && event.ok) completed.push(societyId);
        },
      });
    });
    const rejected = runs.map((pending) => expect(pending).rejects.toBe(failure));
    await vi.advanceTimersByTimeAsync(0);
    expect(completed.sort()).toEqual(["scope-a", "scope-b"]);
    controller.abort(failure);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all(rejected);
    for (const societyId of ["scope-a", "scope-b"]) {
      const snapshot = getAbortedSocietyRunResult(failure, societyId);
      expect(snapshot?.societyId).toBe(societyId);
      expect(snapshot?.mergedArtifact).toBe(`Observed artifact for ${societyId}`);
      const receipt = snapshot?.criterionVerificationReceipts?.find((entry) => entry.status === "verified");
      expect(receipt).toMatchObject({ societyId, successCriterion: `Criterion ${societyId}` });
      expect(verifySocietyCriterionReceipt(receipt)).toBe(true);
      expect(Object.isFrozen(snapshot)).toBe(true);
    }
    expect(getAbortedSocietyRunResult(failure, "unrelated-society")).toBeUndefined();
    expect(getAbortedSocietyRunResult(new Error(failure.message), "scope-a")).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not convert a rejected durable member terminal into a soft deadline result", async () => {
    vi.useFakeTimers();
    const state = fixture(true);
    const failure = new Error("Durable terminal append rejected"); failure.name = "AbortError";
    const pending = runSocietyTree(charter, candidates, { quorum: 1 }, {
      ...state.options,
      afterMemberTask: (input) => {
        if (input.subtaskId === "review-lane") throw failure;
        return state.options.afterMemberTask?.(input);
      },
    });
    const rejected = expect(pending).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.events).toEqual(["analysis-lane"]);
    await vi.advanceTimersByTimeAsync(71_000);
    await rejected;
    expect(state.cleanedUp()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
