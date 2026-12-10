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
});
