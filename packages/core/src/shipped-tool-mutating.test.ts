// Built-in tools that change state declare `mutating: true` (read through `toolIsMutating`); the flag is not sent to the model.
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import {
  InMemoryWorkflowStore, ToolRegistry, createBaselineBashTools, createCorePersonalTools, memoryFilesTool, memoryTools, toolIsMutating,
  type ToolDefinition
} from "./index.js";

const byName = (tools: readonly ToolDefinition[]) => new Map(tools.map((t) => [t.name, t]));
const memoryStore = () => new InMemoryMemoryStore();

/** Factory, and the names of its tools that change state. */
const MARKED: ReadonlyArray<readonly [string, () => readonly ToolDefinition[], readonly string[]]> = [
  ["createCorePersonalTools", () => createCorePersonalTools(), ["file_write", "file_delete", "file_move", "terminal_exec"]],
  ["createBaselineBashTools", () => createBaselineBashTools(), ["shell", "edit_file"]],
  ["memoryFilesTool", () => [memoryFilesTool({ store: new InMemoryWorkflowStore() })], ["memory"]],
  ["memoryTools", () => memoryTools({ store: memoryStore() }), ["memory_remember"]],
  ["memoryTools with a custom remember name", () => memoryTools({ store: memoryStore(), names: { remember: "save_fact" } }), ["save_fact"]]
];

describe("built-in tools that change state declare mutating", () => {
  it("M1: built-in tools that change state declare mutating", () => {
    const missing: string[] = [];
    for (const [factory, make, names] of MARKED) {
      const tools = byName(make());
      for (const name of names) {
        expect(tools.has(name), `${factory} offers ${name}`).toBe(true);
        if (!toolIsMutating(tools.get(name))) missing.push(`${factory}: ${name}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("M2: read-only built-in tools do not declare mutating", () => {
    for (const [factory, make, names] of MARKED) {
      for (const tool of make()) {
        if (names.includes(tool.name)) continue;
        expect(toolIsMutating(tool), `${factory}: ${tool.name}`).toBe(false);
      }
    }
  });

  it("M3: mutating is not sent to the model", () => {
    const registry = new ToolRegistry();
    for (const [, make] of MARKED) for (const tool of make()) if (!registry.get(tool.name)) registry.register(tool);
    const marked = MARKED.flatMap(([, , names]) => names);
    const schemas = registry.schemas().filter((schema) => marked.includes(schema.name));
    expect(schemas).toHaveLength(marked.length);
    for (const schema of schemas) expect(JSON.stringify(schema), schema.name).not.toContain("\"mutating\"");
  });
});
