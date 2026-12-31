import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { createOmega } from "./framework.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "./types.js";

const context = {} as ToolExecutionContext;
const named = (name: string, inputSchema: JsonObject = { type: "object" }): ToolDefinition => ({
  name,
  description: name,
  inputSchema,
  execute: () => "ran",
});
const errorOf = async (tools: readonly ToolDefinition[], name: string, args: JsonObject = {}) => {
  const registry = new ToolRegistry({ validateInput: true });
  for (const each of tools) registry.register(each);
  const result = await registry.execute(name, args, context);
  expect(result).toMatchObject({ ok: false, content: null });
  // The runtime asks before it opens a tool span, and has to refuse with the same words.
  expect(registry.validateExecution(name, args)?.error).toBe(result.error);
  return result.error;
};

describe("a call of a tool that is not there", () => {
  const files = ["edit_file", "file_read", "file_write", "grep", "shell"].map((name) =>
    named(name),
  );

  it.each([
    ["flee_edit_file", 'Did you mean "edit_file"?'],
    ["read_file", 'Did you mean "file_read"?'],
    ["editFile", 'Did you mean "edit_file"?'],
    ["shel", 'Did you mean "shell"?'],
    ["file-write", 'Did you mean "file_write"?'],
  ])("names the tool that %s stands for", async (asked, hint) => {
    expect(await errorOf(files, asked)).toBe(`Unknown tool: ${asked}. ${hint}`);
  });

  it("names the closest first, and no more than three", async () => {
    const tools = ["list_issues_all", "list_issue", "list_issues_of_team", "list_issues_old"];
    expect(
      await errorOf(
        tools.map((name) => named(name)),
        "list_issues",
      ),
    ).toBe(
      'Unknown tool: list_issues. Did you mean "list_issue" or "list_issues_all" or "list_issues_old"?',
    );
  });

  it("names none when none is similar, when there are no tools, and for a name nobody would write", async () => {
    expect(await errorOf(files, "send_payment")).toBe("Unknown tool: send_payment");
    expect(await errorOf([], "shell")).toBe("Unknown tool: shell");
    expect(await errorOf(files, "___")).toBe("Unknown tool: ___");
    const long = `shell${"_shell".repeat(5_000)}`;
    expect(await errorOf(files, long)).toBe(`Unknown tool: ${long}`);
  });

  it("does not name a tool that the model reads under the same name", async () => {
    for (const tools of [["camera_read"], ["camera_reader", "camera_read"]]) {
      expect(
        await errorOf(
          tools.map((name) => named(name)),
          "camera.read",
        ),
      ).toBe("Unknown tool: camera.read");
    }
  });

  it("tells the model in a run", async () => {
    const model = scriptedModel({
      turns: [
        { toolCalls: [{ id: "c1", name: "flee_edit_file", arguments: { path: "a.ts" } }] },
        "done",
      ],
    });
    const app = createOmega({
      providers: [model],
      tools: [named("edit_file")],
      agents: [{ id: "a", name: "A", instructions: "Edit.", model: model.id }],
      defaultAgent: "a",
      autoTracing: false,
    });
    await app.run("go");
    const read = model.requests[1]!.messages.find((message) => message.role === "tool");
    expect(JSON.parse(String(read!.content))).toEqual({
      ok: false,
      error: 'Unknown tool: flee_edit_file. Did you mean "edit_file"?',
    });
  });
});

describe("a call with an argument that is missing or that the tool does not take", () => {
  const properties = {
    command: { type: "string" },
    cwd: { type: "string" },
    options: {
      type: "object",
      properties: { deep: { type: "string" } },
      required: ["deep"],
      additionalProperties: false,
    },
  };
  const shell = named("shell", {
    type: "object",
    properties,
    required: ["command"],
    additionalProperties: false,
  });
  const ends = "Fix the arguments and call the tool again.";

  it("says which fields the tool takes and which it needs", async () => {
    const fields = "Expected fields are command, cwd, options. Required is command.";
    expect(await errorOf([shell], "shell", { command_utf8: "ls" })).toBe(
      `Invalid input for shell: input.command is required; input.command_utf8 is not an allowed property. ${fields} ${ends}`,
    );
    expect(await errorOf([shell], "shell", {})).toBe(
      `Invalid input for shell: input.command is required. ${fields} ${ends}`,
    );
    expect(await errorOf([shell], "shell", { command: "ls", maxChars: 5 })).toBe(
      `Invalid input for shell: input.maxChars is not an allowed property. ${fields} ${ends}`,
    );
  });

  it("adds no list when the fields are not what is wrong", async () => {
    expect(await errorOf([shell], "shell", { command: 5 })).toBe(
      `Invalid input for shell: input.command must be a string. ${ends}`,
    );
    // The names of the tool's own fields say nothing about a field inside one of them.
    expect(await errorOf([shell], "shell", { command: "ls", options: {} })).toBe(
      `Invalid input for shell: input.options.deep is required. ${ends}`,
    );
  });

  it("says so for a tool without fields, and shortens a long list", async () => {
    const none = named("now", { type: "object", properties: {}, additionalProperties: false });
    expect(await errorOf([none], "now", { zone: "UTC" })).toContain("The tool takes no fields.");
    const many = Object.fromEntries(
      Array.from({ length: 25 }, (_, index) => [`f${index}`, { type: "string" }]),
    );
    const wide = named("wide", { type: "object", properties: many, additionalProperties: false });
    const error = await errorOf([wide], "wide", { other: "x" });
    expect(error).toContain("f18, f19 and 5 more. Fix");
    expect(error).not.toContain("f20");
  });
});

const onPosix = it.skipIf(process.platform === "win32"); // `true` is no command of PowerShell
onPosix("shows the model the exit code of a command that prints nothing", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "silent-command-"));
  try {
    const model = scriptedModel({
      turns: [
        { toolCalls: [{ id: "c1", name: "shell", arguments: { command: "true" } }] },
        { toolCalls: [{ id: "c2", name: "shell", arguments: { command: "exit 3" } }] },
        "done",
      ],
    });
    const app = createOmega({
      providers: [model],
      tools: createBaselineBashTools().filter((each) => each.name === "shell"),
      agents: [
        {
          id: "a",
          name: "A",
          instructions: "Run.",
          model: model.id,
          sandbox: { mode: "local", root },
        },
      ],
      defaultAgent: "a",
      approveTool: () => ({ approved: true }),
      autoTracing: false,
    });
    await app.run("go");
    const read = model.requests[2]!.messages.filter((message) => message.role === "tool");
    expect(read.map((message) => JSON.parse(String(message.content)))).toMatchObject([
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 3, stdout: "", stderr: "" },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
