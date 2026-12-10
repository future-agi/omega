// A step a worker exit stopped, told from one that failed for its own reason (worker-exit.ts), and from one a cancel
// stopped (cancel.ts): only core's abort sentence carrying the worker-exit message marks it.
import { describe, expect, it } from "vitest";
import { isStudioCancelledStep, STUDIO_CANCELLED_STEP_ERROR } from "./cancel.js";
import { isStudioInterruptedStep, STUDIO_WORKER_EXIT_PREFIX } from "./worker-exit.js";

const exitError = (how: string) =>
  `Workflow run was aborted: ${STUDIO_WORKER_EXIT_PREFIX}4811) ${how}; the run is interrupted and Continue finishes it from its last checkpoint.`;

describe("a step a worker exit stopped", () => {
  it("is interrupted for every way a worker goes away, and only for a failed step", () => {
    for (const how of ["stopped with omega dev", "was restarted to load changed code", "was stopped by SIGKILL", "exited with code 1"]) {
      expect(isStudioInterruptedStep({ status: "failed", error: exitError(how) }), how).toBe(true);
      expect(isStudioCancelledStep({ status: "failed", error: exitError(how) }), how).toBe(false);
    }
    expect(isStudioInterruptedStep({ status: "succeeded", error: exitError("stopped with omega dev") })).toBe(false);
    expect(isStudioInterruptedStep(undefined)).toBe(false);
  });

  it("is never a step's own failure, a cancel, or a message that only mentions a worker", () => {
    expect(isStudioInterruptedStep({ status: "failed", error: "The CRM did not answer." })).toBe(false);
    expect(isStudioInterruptedStep({ status: "failed", error: STUDIO_CANCELLED_STEP_ERROR })).toBe(false);
    // The sentence without core's abort prefix is a step's own text (a tool could say it); it is not marked.
    expect(isStudioInterruptedStep({ status: "failed", error: `${STUDIO_WORKER_EXIT_PREFIX}4811) stopped with omega dev` })).toBe(false);
    expect(isStudioInterruptedStep({ status: "failed", error: 42 })).toBe(false);
  });
});
