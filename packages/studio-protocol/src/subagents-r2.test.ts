import { describe, expect, it } from "vitest";
import {
  STUDIO_COMPONENT_SCHEMAS, STUDIO_SUBAGENT_OUTPUT_CHARS, studioSubagentTree, validateStudioJsonSchema, type StudioSubagentEvent
} from "./index.js";

// What a subagent returned, where the trace holds it: a supervisor-direct spawn's terminal event keeps a short output
// preview, so its node says `outputRecorded` and carries `outputPreview`; a spawn a tool started is value-free, so its
// node records no output and says it was started by a tool. Events from an older log carry neither field.

const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };

function event(phase: StudioSubagentEvent["phase"], at: number, fields: Partial<StudioSubagentEvent>): StudioSubagentEvent {
  return {
    phase, sessionId: null, subagentRunId: null, parentSessionId: null, task: null, profileName: null, runtime: null,
    at: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, at)).toISOString(), durationMs: null, exitCode: null, code: null, message: null, childRunId: null,
    ...fields
  };
}

describe("studioSubagentTree output", () => {
  it("a supervisor-direct spawn keeps its output preview, cut to the limit", () => {
    const long = "y".repeat(STUDIO_SUBAGENT_OUTPUT_CHARS + 40);
    const [direct, short] = studioSubagentTree([
      event("started", 0, { sessionId: "s_a", subagentRunId: "r_a", task: "Read" }),
      event("started", 1, { sessionId: "s_b", subagentRunId: "r_b", task: "Check" }),
      event("finished", 10, { subagentRunId: "r_a", durationMs: 10, exitCode: 0, valueFree: false, outputPreview: long }),
      event("finished", 11, { subagentRunId: "r_b", durationMs: 10, exitCode: 0, valueFree: false, outputPreview: "ok\n" })
    ], false);
    expect(direct).toMatchObject({ outputRecorded: true, startedByTool: false });
    expect(direct!.outputPreview).toHaveLength(STUDIO_SUBAGENT_OUTPUT_CHARS);
    expect(short).toMatchObject({ outputRecorded: true, outputPreview: "ok\n", startedByTool: false });
    for (const node of [direct!, short!]) expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioSubagent" }, node, document)).toEqual([]);
  });

  it("a tool-started spawn records no output, even when an event carries a preview", () => {
    const [node] = studioSubagentTree([
      event("started", 0, { subagentRunId: "r_tool", task: "Tool spawn" }),
      event("finished", 10, { subagentRunId: "r_tool", durationMs: 10, exitCode: 0, valueFree: true, outputPreview: "masked text" })
    ], false);
    expect(node).toMatchObject({ outputRecorded: false, outputPreview: null, startedByTool: true, exitCode: 0 });
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioSubagent" }, node, document)).toEqual([]);
  });

  it("a refused, running or older-log node records no output and is not marked as tool-started", () => {
    const nodes = studioSubagentTree([
      event("refused", 0, { sessionId: "s_x", task: "Refused", code: "subagent_concurrency_limit", message: "Subagent not started." }),
      event("started", 1, { sessionId: "s_run", subagentRunId: "r_run", task: "Open" }),
      event("started", 2, { sessionId: "s_old", subagentRunId: "r_old", task: "Old" }),
      event("finished", 3, { subagentRunId: "r_old", durationMs: 1, exitCode: 0 })
    ], true);
    for (const node of nodes) expect(node).toMatchObject({ outputRecorded: false, outputPreview: null, startedByTool: false });
  });

  it("the schema requires the output fields", () => {
    const schema = STUDIO_COMPONENT_SCHEMAS.StudioSubagent as { readonly required: readonly string[] };
    expect(schema.required).toEqual(expect.arrayContaining(["outputPreview", "outputRecorded", "startedByTool"]));
  });
});
