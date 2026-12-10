// A stateless run's `onCompletion` is "delete" (the default: its temporary thread is not kept) or "keep" (LangGraph's
// on_completion). Anything else is refused with 400 invalid_run naming the field; the OpenAPI request schema lists it.
import { describe, expect, it } from "vitest";
import { STUDIO_RUN_COMPONENT_SCHEMAS } from "./conformance/components-runs.js";
import { StudioProtocolError } from "./errors.js";
import { parseStudioEntryRunRequest } from "./thread.js";

describe("onCompletion on a run request", () => {
  it.each(["keep", "delete"] as const)("accepts %s and keeps it on the parsed request", (value) => {
    expect(parseStudioEntryRunRequest({ input: "hi", onCompletion: value })).toMatchObject({ onCompletion: value });
  });
  it("leaves it absent when the request has none", () => {
    expect(parseStudioEntryRunRequest({ input: "hi" })).not.toHaveProperty("onCompletion");
  });
  it.each([["Keep"], [""], [true], [null], [1], [["keep"]]])("refuses %j", (value) => {
    try { parseStudioEntryRunRequest({ input: "hi", onCompletion: value }); } catch (error) {
      expect(error).toBeInstanceOf(StudioProtocolError);
      expect(error).toMatchObject({ code: "invalid_run", details: { field: "onCompletion" } });
      return;
    }
    throw new Error("accepted");
  });
  it("is a property of the request schema", () => {
    const schema = STUDIO_RUN_COMPONENT_SCHEMAS.StudioEntryRunRequest as { properties: Record<string, unknown> };
    expect(schema.properties).toHaveProperty("onCompletion");
  });
});
