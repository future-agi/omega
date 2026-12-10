// Round 3 of cancel wait=false: a rollback survives the cancel deadline, the deadline is covered through the route,
// the listener is released, and the rolled-back-twice filter is really exercised.
import { describe, expect, it, vi } from "vitest";
import { StudioProtocolError } from "@omega/studio-protocol";
import { cancelStudioRun } from "./cancel.js";

// The run view the stubbed state reads (the real read needs a full server).
const view = vi.hoisted(() => ({ current: { id: "r1", threadId: null, status: "running" } as unknown }));
vi.mock("../threads/run-views.js", async (original) => ({ ...(await original<typeof import("../threads/run-views.js")>()), readRunView: async () => view.current }));


describe("cancel wait=false round 3", () => {
  // CANCEL-DEADLINE-ROLLBACK-CONTINUES moved to cancel-round4.test.ts, where it runs against the REAL ActiveStudioRun: this file's stub
  // (a no-op unsubscribe, a finish handle held by the test) could not see the finish listener being removed at the deadline.
  it("CANCEL-DEADLINE-UNSUBSCRIBES: the finish listener is released when the deadline ends the wait", async () => {
    const unsubscribe = vi.fn();
    const registry = { active: new Map([["r1", { listen: () => unsubscribe }]]), cancel: () => true };
    const ctx = { registry, index: { get: () => undefined }, runs: { get: async () => undefined } } as unknown as Parameters<typeof cancelStudioRun>[0];
    await expect(cancelStudioRun(ctx, "r1", { timeoutMs: 30 })).rejects.toMatchObject({ code: "run_failed" });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("CANCEL-BACKGROUND-LOG-FILTER: only a failure that is not the rollback's own success is logged", async () => {
    // The route's done.catch is this predicate: a second rollback that found the run already rolled back is a success.
    const { isBackgroundCancelFailure } = await import("../routes/runs.js");
    const rolledBack = new StudioProtocolError("not_found", "gone", 404, { rolledBack: true });
    expect(isBackgroundCancelFailure(rolledBack)).toBe(false);
    expect(isBackgroundCancelFailure(new StudioProtocolError("not_found", "gone", 404))).toBe(true);
    expect(isBackgroundCancelFailure(new StudioProtocolError("run_failed", "deadline", 503))).toBe(true);
    expect(isBackgroundCancelFailure(new Error("boom"))).toBe(true);
  });
});
