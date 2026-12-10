import { describe, expect, it } from "vitest";
import type { JsonObject, WorkflowRunRecord } from "@omega/core";
import { StudioProtocolError } from "@omega/studio-protocol";
import { studioResumeInput } from "./resume-input.js";

const selection = { agentId: "solo", effective: "registered:default", source: "agent" };
function waiting(metadata: JsonObject): WorkflowRunRecord {
  return { status: "waiting", input: { input: "hello", metadata }, run: { status: "waiting", steps: [], checkpoints: [
    { id: "waiting", phase: "waiting", superstep: 1, nextNodeIds: ["answer"], state: { steps: [] } }
  ] } } as unknown as WorkflowRunRecord;
}

describe("frozen run model on resume", () => {
  it.each([
    ["historical", {}, { studioModel: { ...selection, effective: "unvalidated:model" } }],
    ["multi-agent", { studioPreset: { agents: {} } }, { studioModel: { ...selection, agentId: "other" } }],
    ["source-agent", { studioModel: selection }, { studioModel: { requested: "unvalidated:model" } }]
  ] as const)("S4a P1 %s resume cannot acquire or extend a server model selection", (_name, original, extra) => {
    const record = waiting(original);
    const before = JSON.stringify(record);
    let caught: unknown;
    try { studioResumeInput(record, { checkpointId: "waiting", metadata: extra }); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(StudioProtocolError);
    expect(caught).toMatchObject({ code: "invalid_run", status: 400, details: { field: "metadata.studioModel", reserved: true } });
    expect(JSON.stringify(record)).toBe(before);
  });

  it("keeps the frozen selection and accepts unrelated resume metadata", () => {
    const result = studioResumeInput(waiting({ studioModel: selection }), { checkpointId: "waiting", metadata: { note: "follow-up" } });
    expect(result.metadata).toEqual({ studioModel: selection, note: "follow-up" });
  });
});
