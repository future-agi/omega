// The graph document's optional `commandInput` field: "send-pairs-v1" or absent, in the type's schema.
import { describe, expect, it } from "vitest";
import { STUDIO_COMPONENT_SCHEMAS } from "./components.js";
import { validateStudioJsonSchema } from "./json-schema.js";

const root = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const schema = STUDIO_COMPONENT_SCHEMAS.StudioGraphDocument as { properties: Record<string, unknown>; required: string[] };
const document = {
  protocol: "studio-graph/1", entryId: "chosen", kind: "bridge", static: true, workflowId: "chosen", name: "LangGraph",
  fingerprint: `sha256:${"0".repeat(64)}`, entryNodeIds: [], outputNodeId: null, xray: { requested: 0, available: 0 },
  nodes: [], edges: [], issues: []
};
const problems = (extra: Record<string, unknown>) => validateStudioJsonSchema(schema as never, { ...document, ...extra }, root);

describe("graph document commandInput schema", () => {
  it("GRAPH-COMMAND-INPUT-ACCEPTS declares commandInput as an optional send-pairs-v1 constant", () => {
    expect(schema.properties.commandInput).toEqual({ const: "send-pairs-v1" });
    expect(schema.required).not.toContain("commandInput");
    expect(problems({})).toEqual([]);
    expect(problems({ commandInput: "send-pairs-v1" })).toEqual([]);
  });

  it("GRAPH-COMMAND-INPUT-REFUSES refuses any other value", () => {
    for (const value of ["send-pairs-v2", "", null, true, 1]) expect(problems({ commandInput: value }), JSON.stringify(value)).not.toEqual([]);
  });
});
