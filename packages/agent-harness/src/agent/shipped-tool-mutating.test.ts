// Built-in harness tools that change state declare `mutating: true`, and wrapping keeps it.
import { describe, expect, it } from "vitest";
import { ToolRegistry, toolIsMutating, type Sandbox, type ToolDefinition } from "@omega/core";
import { createOmegaAgentTools } from "../agents/tools.js";
import { sandboxShellTool, type ResolvedSandbox } from "../agents/sandbox-tool.js";
import { memoryTools, type MemoryToolDeps } from "../agents/memory.js";
import { createPythonSessionController } from "./python-session.js";
import { buildHarnessToolkit } from "./toolkit.js";
import { deferRarelyUsedTools } from "./defer-tools.js";
import { dedupeToolCalls } from "./dedupe-tools.js";

const sandbox = { mode: "docker", async writeFile() {}, async readFile() { return ""; }, async listFiles() { return []; },
  async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; } } as unknown as Sandbox;
const resolved = { backend: { kind: "docker" }, outputDir: "out", timeoutMs: 1000, maxOutputBytes: 1000 } as unknown as ResolvedSandbox;
const memoryDeps = { memory: { scope: "project", maxRecordChars: 1000 } } as unknown as MemoryToolDeps;

/** Factory, and the names of its tools that change state. */
const MARKED: ReadonlyArray<readonly [string, () => readonly ToolDefinition[], readonly string[]]> = [
  ["createOmegaAgentTools", () => createOmegaAgentTools({ maxTodoItems: 8, onTodo: () => {} }).tools, ["workspace_edit", "file_write"]],
  ["sandboxShellTool", () => [sandboxShellTool(resolved, { workspaceRoot: "/tmp/work", protectedFiles: [] })], ["sandbox_shell"]],
  ["createPythonSessionController", () => [createPythonSessionController({ sandbox }).tool], ["python_session"]],
  ["memoryTools", () => memoryTools(memoryDeps), ["memory_remember"]],
  ["buildHarnessToolkit (full access)", () => buildHarnessToolkit({ webSearch: false, fullAccess: true }).tools,
    ["file_write", "file_delete", "file_move", "terminal_exec", "shell", "edit_file"]],
  ["buildHarnessToolkit (approval gates kept)", () => buildHarnessToolkit({ webSearch: false, fullAccess: false }).tools,
    ["file_write", "file_delete", "file_move", "terminal_exec", "shell", "edit_file"]]
];

describe("built-in harness tools that change state declare mutating", () => {
  it("H5: tools that change state declare mutating and the reads of those factories do not", () => {
    const missing: string[] = [], extra: string[] = [];
    for (const [factory, make, names] of MARKED) {
      const tools = make();
      for (const name of names) expect(tools.some((t) => t.name === name), `${factory} offers ${name}`).toBe(true);
      for (const tool of tools) {
        const expected = names.includes(tool.name);
        if (expected && !toolIsMutating(tool)) missing.push(`${factory}: ${tool.name}`);
        if (!expected && toolIsMutating(tool)) extra.push(`${factory}: ${tool.name}`);
      }
    }
    expect(missing).toEqual([]);
    expect(extra).toEqual([]);
  });

  it("H6: the marks survive deferred loading, call de-duplication and the registry the runtime reads", () => {
    const tools = buildHarnessToolkit({ webSearch: false, fullAccess: true }).tools;
    const names = ["file_write", "file_delete", "file_move", "terminal_exec", "shell", "edit_file"];
    const wrapped = dedupeToolCalls(deferRarelyUsedTools(tools), { cacheableToolNames: new Set(tools.map((t) => t.name)) });
    const registry = new ToolRegistry();
    for (const tool of wrapped) registry.register(tool);
    const lost: string[] = [];
    for (const name of names) {
      if (!toolIsMutating(deferRarelyUsedTools(tools).find((t) => t.name === name))) lost.push(`defer: ${name}`);
      if (!toolIsMutating(wrapped.find((t) => t.name === name))) lost.push(`dedupe: ${name}`);
      if (!toolIsMutating(registry.get(name))) lost.push(`registry: ${name}`);
    }
    expect(lost).toEqual([]);
    expect(wrapped.filter((t) => !names.includes(t.name) && toolIsMutating(t))).toEqual([]);
  });
});
