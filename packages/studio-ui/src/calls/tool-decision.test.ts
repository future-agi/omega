// A tool call's decision, the pure part: edited fields, the edits Approve sends, and the server's field problems.
import { describe, expect, it } from "vitest";
import { StudioClientError } from "@omega/studio-protocol/client";
import { editedKeys, shortValue, toolEdits, toolProblemsOf } from "./tool-decision.js";

const model = { path: "ticket-42.txt", content: "Customer asked for a refund." };

describe("tool call decisions", () => {
  it("names the fields a person changed and sends edits only when something changed", () => {
    expect(editedKeys(model, { ...model })).toEqual([]);
    expect(editedKeys(model, { ...model, content: "Edited" })).toEqual(["content"]);
    expect(editedKeys(model, { content: model.content, path: model.path, mode: "append" })).toEqual(["mode"]);
    expect(toolEdits(model, { content: model.content, path: model.path })).toBeUndefined();
    expect(toolEdits(model, { ...model, content: "Edited" })).toEqual({ ...model, content: "Edited" });
    expect(toolEdits(model, undefined)).toBeUndefined();
  });

  it("maps invalid_tool_arguments problems to field pointers and ignores other errors", () => {
    const error = new StudioClientError(422, "invalid_tool_arguments", "The edited arguments do not fit", {
      field: "edits", problems: [{ path: "$.content", message: "is required" }]
    });
    expect([...toolProblemsOf(error)!]).toEqual([["/content", "$.content is required"]]);
    expect(toolProblemsOf(new Error("x"))).toBeUndefined();
    expect(shortValue("x".repeat(200))).toHaveLength(120);
  });
});
