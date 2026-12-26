import {
  STUDIO_CANCELLED_STEP_ERROR,
  STUDIO_WORKER_EXIT_PREFIX,
  type StudioRunView,
} from "@omega/studio-protocol/client";
import { describe, expect, it } from "vitest";
import { failedSteps } from "./status.js";

/** Which step a failed turn's card names: the last of these. */

const step = (nodeId: string, error?: string) =>
  ({ nodeId, status: error === undefined ? "succeeded" : "failed", error }) as never;
const named = (...steps: StudioRunView["steps"]) =>
  failedSteps({ steps }).map((item) => item.nodeId);
const CUT = STUDIO_CANCELLED_STEP_ERROR;

describe("the steps that failed a run", () => {
  it("are not the ones that were cut off when another failed, wherever they stand", () => {
    expect(named(step("fails", "ValueError"), step("slow", CUT))).toEqual(["fails"]);
    expect(named(step("slow", CUT), step("fails", "ValueError"), step("done"))).toEqual(["fails"]);
    expect(named(step("one", "first"), step("two", "second"))).toEqual(["one", "two"]);
  });

  it("are the ones that were cut off where no other is known, and never one that Studio's own stop ended", () => {
    expect(named(step("done"), step("slow", CUT))).toEqual(["slow"]);
    expect(
      named(step("slow", `Workflow run was aborted: ${STUDIO_WORKER_EXIT_PREFIX}0).`)),
    ).toEqual([]);
    expect(failedSteps(undefined)).toEqual([]);
  });
});
