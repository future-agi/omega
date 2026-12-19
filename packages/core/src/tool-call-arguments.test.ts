import { describe, expect, it } from "vitest";
import { toolCallArguments } from "./tool-call-arguments.js";

describe("toolCallArguments", () => {
  it("parses JSON object text, and keeps an object as it is", () => {
    expect(toolCallArguments("{\"path\":\"src\"}")).toEqual({ arguments: { path: "src" } });
    const sent = { path: "src" };
    expect(toolCallArguments(sent)).toEqual({ arguments: sent });
    expect(toolCallArguments(sent).arguments).toBe(sent);
  });

  it("reads no value, empty text and whitespace as no arguments, not an error", () => {
    for (const value of [undefined, "", " \n"]) expect(toolCallArguments(value)).toEqual({ arguments: {} });
  });

  it("names text that is not one JSON object instead of returning a silent {}", () => {
    expect(toolCallArguments("{\"path\":\"src\"")).toEqual({
      arguments: {},
      argumentsError: expect.stringMatching(/^arguments are not valid JSON \(.+; 13 characters\)$/)
    });
    expect(toolCallArguments("[\"src\"]")).toEqual({ arguments: {}, argumentsError: "arguments must be a JSON object, got an array" });
    expect(toolCallArguments("\"src\"")).toEqual({ arguments: {}, argumentsError: "arguments must be a JSON object, got string" });
  });

  it.each([
    "<|im_start|>",
    "[INST]",
    "<tool_call>",
    "<|START_OF_FUNCTION_CALL|>",
    "<start_of_turn>",
    "<｜tool▁call▁begin｜>"
  ])("refuses leaked protocol marker %s before execution", (marker) => {
    expect(toolCallArguments(JSON.stringify({ path: `src/file.ts${marker}` }))).toEqual({
      arguments: {},
      argumentsError: "arguments contain chat-template or tool-protocol control text; re-send the call without protocol markers"
    });
  });

  it("checks native object arguments and nested strings without rejecting ordinary text", () => {
    expect(toolCallArguments({ path: "src/file.ts", edits: [{ oldString: "[not a marker]", newString: "clean" }] })).toEqual({
      arguments: { path: "src/file.ts", edits: [{ oldString: "[not a marker]", newString: "clean" }] }
    });
    expect(toolCallArguments({ path: "src/file.ts", edits: [{ oldString: "clean", newString: "<function=write>" }] })).toEqual({
      arguments: {},
      argumentsError: "arguments contain chat-template or tool-protocol control text; re-send the call without protocol markers"
    });
  });
});
