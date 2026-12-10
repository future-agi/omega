import { describe, expect, it } from "vitest";
import { parseStudioEntryRunRequest } from "./thread.js";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";

describe("fromThreadState request opt-in", () => {
  it("accepts true and false without changing existing requests", () => {
    for (const fromThreadState of [true, false]) {
      const request = { input: "next", fromThreadState, metadata: { keep: true } };
      expect(parseStudioEntryRunRequest(request)).toEqual(request);
      expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioEntryRunRequest" }, request,
        { components: { schemas: STUDIO_COMPONENT_SCHEMAS } })).toEqual([]);
    }
    expect(parseStudioEntryRunRequest({ input: "next" })).toEqual({ input: "next" });
  });

  it.each([[null], ["true"], [1], [{}], [[]]])("rejects non-boolean fromThreadState %j", (fromThreadState) => {
    expect(() => parseStudioEntryRunRequest({ input: "next", fromThreadState })).toThrow("fromThreadState must be a boolean");
  });
});
