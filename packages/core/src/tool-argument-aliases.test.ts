import { describe, expect, it } from "vitest";
import { canonicalToolArguments, withCanonicalToolArguments } from "./text-tool-call.js";
import type { ModelResponse } from "./types.js";

const shell = {
  type: "object",
  properties: { command: { type: "string" }, timeoutMs: { type: "number" } },
  required: ["command"],
  additionalProperties: false,
};
const edit = {
  type: "object",
  properties: {
    path: { type: "string" },
    oldString: { type: "string" },
    newString: { type: "string" },
    edits: {
      type: "array",
      items: {
        type: "object",
        properties: { oldString: { type: "string" }, newString: { type: "string" } },
      },
    },
  },
};

describe("canonicalToolArguments", () => {
  it("maps a known name onto the one the schema declares", () => {
    expect(canonicalToolArguments("shell", { cmd: "ls", timeoutMs: 5 }, shell)).toEqual({
      command: "ls",
      timeoutMs: 5,
    });
    expect(
      canonicalToolArguments(
        "edit_file",
        { file_path: "a", edits: [{ old_string: "x", new_string: "y" }] },
        edit,
      ),
    ).toEqual({ path: "a", edits: [{ oldString: "x", newString: "y" }] });
  });

  it("returns the same object when the meaning is not certain", () => {
    for (const [tool, args, schema] of [
      ["shell", { cmd: "a", command: "b" }, shell],
      ["shell", { command: "a", timeout: 5 }, shell],
      [
        "file_read",
        { file_path: "a", filename: "b" },
        { type: "object", properties: { path: { type: "string" } } },
      ],
      [
        "shell",
        { cmd: "a" },
        { type: "object", properties: { cmd: { type: "string" }, command: { type: "string" } } },
      ],
      ["shell", { cmd: "a" }, undefined],
      ["someone_elses_tool", { cmd: "a" }, shell],
    ] as const)
      expect(canonicalToolArguments(tool, args, schema)).toBe(args);
  });

  it("rewrites the calls of a reply, and only those", () => {
    const untouched = {
      content: "",
      toolCalls: [{ id: "1", name: "shell", arguments: { command: "ls" } }],
    } satisfies ModelResponse;
    expect(withCanonicalToolArguments(untouched, () => ({ inputSchema: shell }))).toBe(untouched);
    const reply = {
      content: "",
      toolCalls: [
        { id: "1", name: "shell", arguments: { cmd: "ls" } },
        { id: "2", name: "shell", arguments: {}, argumentsError: "bad" },
      ],
    } satisfies ModelResponse;
    expect(withCanonicalToolArguments(reply, () => ({ inputSchema: shell })).toolCalls).toEqual([
      { id: "1", name: "shell", arguments: { command: "ls" } },
      { id: "2", name: "shell", arguments: {}, argumentsError: "bad" },
    ]);
  });
});
