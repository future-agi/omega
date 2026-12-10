import { expect, it } from "vitest";
import { collectedResult, isStudioAskCollectedBy } from "./calls.js";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";

const check = (schema: string, value: unknown) => validateStudioJsonSchema({ $ref: `#/components/schemas/${schema}` }, value, {
  components: { schemas: STUDIO_COMPONENT_SCHEMAS }
});
const by = { callId: "collect-1", afterMs: 9278 };

it("a terminal collection marker retains its status on both the wire and the outcome guard", () => {
  for (const status of ["done", "failed", "timed_out"]) {
    expect.soft(isStudioAskCollectedBy({ ...by, status }), status).toBe(true);
    expect.soft(check("StudioAskCollectedBy", { ...by, status }), status).toEqual([]);
  }
  for (const status of ["open", "refused", "unknown"]) {
    expect(isStudioAskCollectedBy({ ...by, status })).toBe(false);
    expect(check("StudioAskCollectedBy", { ...by, status })).not.toEqual([]);
  }
  expect(isStudioAskCollectedBy(by)).toBe(true);
});

it("a failed collect updates the shown timeout without claiming that an answer was collected", () => {
  const result = { status: "timed_out", code: "ask_timeout", open: true, message: [
    "Travel Desk was still working when Trip Planner stopped waiting, 3.0 s after the ask. The ask stayed open for Trip Planner to collect.",
    "If Trip Planner replies before collecting it, Travel Desk keeps working, and Trip Planner can collect the answer in a later request of this session."
  ].join("\n") };
  const failed = { ...by, status: "failed" as const };
  expect(collectedResult(result, failed)).toEqual({ ...result, open: false, collectedBy: failed,
    message: "Travel Desk was still working when Trip Planner stopped waiting, 3.0 s after the ask. The ask stayed open after the timeout. Trip Planner tried to collect the answer in collect-1, 9.3 s after the ask, but the collect failed: no answer was returned."
  });
});

it("a running send can link a retained child without a returned outcome", () => {
  const row = { callId: "send", toolName: "ask_agent", source: "model", tag: null, status: "running", startedAt: null,
    durationMs: null, progress: [], error: null, arguments: null, askedRunId: "run_child", askedAgentId: "desk" };
  expect.soft(check("StudioNodeToolCall", row)).toEqual([]);
  expect(check("StudioNodeToolCall", { ...row, askedAgentId: "" })).not.toEqual([]);
  expect.soft(check("StudioAskedRun", { callId: "send", toolName: "ask_agent", status: "running", runId: "run_child", agentId: "desk", agentName: null })).toEqual([]);
});
