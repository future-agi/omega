// A conversation with no name of its own is titled by its first input (STUDIO-10X §6.2, calm rule 9). A run read before
// its first step finished has no steps yet; that read must never title the conversation "No text input" for good.
import { describe, expect, it } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { firstInputRead } from "./first-input-read.js";

const run = (status: string, steps: readonly unknown[]): Pick<StudioRunView, "status" | "steps"> =>
  ({ status, steps } as unknown as Pick<StudioRunView, "status" | "steps">);
const asked = { nodeId: "input", input: { question: "Where is parcel B-77?" } };

describe("one read of a run's first input", () => {
  it("is not known yet while the run has recorded no step and may still record one", () => {
    for (const status of ["running", "waiting", "paused", "interrupted"]) expect(firstInputRead(run(status, [])), status).toBeUndefined();
  });

  it("is the input's words once the run has a step, whatever its status", () => {
    for (const status of ["running", "waiting", "succeeded", "failed", "cancelled"]) {
      expect(firstInputRead(run(status, [asked])), status).toBe("Where is parcel B-77?");
    }
  });

  it("is null (no words) for an ended run with no step, or a first input with no words", () => {
    for (const status of ["succeeded", "failed", "cancelled"]) expect(firstInputRead(run(status, [])), status).toBeNull();
    expect(firstInputRead(run("succeeded", [{ nodeId: "input", input: { items: [1, 2] } }]))).toBeNull();
  });
});
