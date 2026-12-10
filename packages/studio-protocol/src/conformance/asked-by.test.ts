import { expect, it } from "vitest";
import { STUDIO_TRACE_TREE_COMPONENT_SCHEMAS } from "../trace-tree.js";

it("allows a local-lane question on an asked-run backlink without requiring it for older records", () => {
  expect(STUDIO_TRACE_TREE_COMPONENT_SCHEMAS.StudioAskedBy).toMatchObject({
    required: ["runId", "callId", "agentId"], properties: { question: { type: "string" } }
  });
});
