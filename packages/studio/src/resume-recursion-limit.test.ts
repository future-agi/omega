// A resume's LangGraph recursion limit is per invocation (native): it inherits the run's, or sends its own.
import { describe, expect, it } from "vitest";
import type { JsonObject, WorkflowRunRecord } from "@omega/core";
import { studioResumeInput } from "./resume-input.js";

function waiting(metadata: JsonObject): WorkflowRunRecord {
  return { status: "waiting", input: { input: "hello", metadata }, run: { status: "waiting", steps: [], checkpoints: [
    { id: "waiting", phase: "waiting", superstep: 1, nextNodeIds: ["answer"], state: { steps: [] } }
  ] } } as unknown as WorkflowRunRecord;
}

describe("recursion-forward resume", () => {
  it("a resume without the key inherits the run's limit", () => {
    const result = studioResumeInput(waiting({ recursionLimit: 7 }), { checkpointId: "waiting", metadata: { note: "n" } });
    expect(result.metadata).toMatchObject({ recursionLimit: 7, note: "n" });
  });
  it("a resume with its own limit forwards that one", () => {
    const result = studioResumeInput(waiting({ recursionLimit: 7 }), { checkpointId: "waiting", metadata: { recursionLimit: 12 } });
    expect(result.metadata).toMatchObject({ recursionLimit: 12 });
    expect(studioResumeInput(waiting({}), { checkpointId: "waiting", metadata: { recursionLimit: 12 } }).metadata).toMatchObject({ recursionLimit: 12 });
  });
  it("a resume cannot replace the run's limit with an invalid one", () => {
    for (const recursionLimit of [0, 2147483648, 1.5, true, "7"]) {
      expect(() => studioResumeInput(waiting({ recursionLimit: 7 }), { checkpointId: "waiting", metadata: { recursionLimit } }))
        .toThrow(expect.objectContaining({ status: 409, code: "invalid_run" }));
    }
  });
});
