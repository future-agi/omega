import { describe, expect, it } from "vitest";
import { parseStudioEntryRunRequest } from "./thread.js";

describe("malformed allowed-list request codes", () => {
  it.each([
    { label: "a whitespace-containing id", modelIds: ["cheap-model", "bad id"] },
    { label: "an empty list", modelIds: [] }
  ])("reports subagent_model_invalid for $label", ({ modelIds }) => {
    expect(() => parseStudioEntryRunRequest({ input: "hello", subagentModelPolicy: { mode: "allowed-list", modelIds } }))
      .toThrow(expect.objectContaining({ code: "subagent_model_invalid", status: 400, details: { field: "subagentModelPolicy" } }));
  });
});
