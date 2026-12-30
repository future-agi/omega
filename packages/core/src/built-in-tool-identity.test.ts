/**
 * Lead ruling 128: which tools are Omega's own, and the names a forged tool may not take.
 *
 * - Identity: only Omega's own tool constructors stamp it, a gate reads it only when it agrees with the call's name,
 *   and no data can carry it (a JSON copy drops it).
 * - Reserved names: the forge (RuntimeToolForge, so `forge_tool`), the full-access toolkit's `forge_tool` and the
 *   restore of a saved record refuse every name in RESERVED_BUILT_IN_TOOL_NAMES (the gates' names; the CLI's
 *   approval-gate-identity.test.ts reads them from the gates' source and checks each is here) and every browser name.
 *
 * Before (0409dfec3): nothing stamped an identity, and a forged tool could take any of these names.
 * Lead ruling 152 (polish 4): plan mode and the unattended gates take a tool's own `readOnly` only from Omega's own tools
 * (or a tool defined in code, or an OpenAPI import), so Omega's readers that carried no provenance carry the identity
 * too (red at 07318acfc: grep, find_files, web_search, both tool_search tools and wide_research carried none).
 */
import { describe, expect, it } from "vitest";
import { createFullAccessAgentToolkit } from "./agent-toolkit.js";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import {
  RESERVED_BUILT_IN_TOOL_NAMES,
  builtInToolCallName,
  builtInToolIdentity,
  reservedBuiltInToolNameReason,
  withBuiltInToolIdentity
} from "./built-in-tool-identity.js";
import { createForgeTool } from "./forge-tool.js";
import { InMemoryForgedToolStore, compileForgedToolDefinition, makeForgedToolRecord } from "./forged-tool-persistence.js";
import { createCorePersonalTools } from "./personal-tools.js";
import { RuntimeToolForge } from "./runtime-tool-forge.js";
import type { IterativeCodegenPort } from "./tool-forge-loop.js";
import type { JsonValue, Sandbox, ToolDefinition, ToolExecutionContext } from "./types.js";
import { createWebFetchTool, createWebFetchManyTool, createWebSearchTool } from "./web-research.js";
import { createToolSearchTool } from "./tool-search.js";
import { createWideResearchTool } from "./harness-os/wide-research/wide-research.js";

const ctx = {} as ToolExecutionContext;
const NAMES = [...RESERVED_BUILT_IN_TOOL_NAMES, "browser_click", "browser-open", "Browser:snapshot", "File_Write"];
const reason = (name: string): string => `"${name}" is the name of one of Omega's own tools, which a forged or team-written tool may not take`;

describe("the built-in identity", () => {
  it("is stamped by Omega's own constructors on every tool a gate branches on, and agrees with the tool's name", () => {
    const tools: ToolDefinition[] = [...createCorePersonalTools(), ...createBaselineBashTools(), createWebFetchTool({} as never), createWebFetchManyTool({} as never)];
    for (const name of ["file_write", "file_delete", "file_move", "terminal_exec", "shell", "edit_file", "fetch_url", "web_fetch", "web_fetch_many"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(builtInToolCallName({ toolName: name, annotations: tool!.annotations }), name).toBe(name);
    }
  });

  it("is stamped on Omega's readers that carry no provenance, so plan mode keeps them", () => {
    const provider = { id: "p", generate: async () => ({ text: "" }) } as never;
    const tools: ToolDefinition[] = [...createBaselineBashTools(), createWebSearchTool({} as never), createToolSearchTool([]), createWideResearchTool({ provider })];
    for (const name of ["grep", "find_files", "web_search", "tool_search", "wide_research"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool!.annotations?.provenance, name).toBeUndefined();
      expect(tool!.annotations?.readOnly, name).toBe(true);
      expect(builtInToolCallName({ toolName: name, annotations: tool!.annotations }), name).toBe(name);
    }
    // The full-access toolkit's own `tool_search` (agent-toolkit.ts makeDynamicToolSearch), a second reader of that name.
    const kitSearch = createFullAccessAgentToolkit({}).registry.get("tool_search");
    expect(kitSearch?.annotations?.readOnly).toBe(true);
    expect(builtInToolCallName({ toolName: "tool_search", annotations: kitSearch?.annotations })).toBe("tool_search");
  });

  it("counts only when the identity and the call's name agree; a spread copy keeps it, a JSON copy drops it", () => {
    const annotations = withBuiltInToolIdentity("file_write", { risk: "high" as const });
    expect(builtInToolIdentity(annotations)).toBe("file_write");
    expect(builtInToolCallName({ toolName: "file_write", annotations })).toBe("file_write");
    expect(builtInToolCallName({ toolName: "my_composite", annotations })).toBeUndefined();
    expect(builtInToolCallName({ toolName: "file_write", annotations: { ...annotations, title: "x" } })).toBe("file_write");
    expect(builtInToolCallName({ toolName: "file_write", annotations: JSON.parse(JSON.stringify(annotations)) })).toBeUndefined();
    expect(builtInToolCallName({ toolName: "file_write", annotations: structuredClone(annotations) })).toBeUndefined();
    expect(builtInToolCallName({ toolName: "file_write", annotations: { risk: "high", provenance: { kind: "local" } } })).toBeUndefined();
    expect(builtInToolCallName({ toolName: "file_write" })).toBeUndefined();
  });
});

describe("reserved names: a forged tool may not take one, refused when it is created, with the reason", () => {
  it.each(NAMES)("%s is reserved, with the reason", (name) => {
    expect(reservedBuiltInToolNameReason(name)).toBe(reason(name));
  });

  it("an ordinary name is not reserved", () => {
    for (const name of ["p95_latency", "file_writer_stats", "shell_escape", "browsers", "web_fetcher"]) expect(reservedBuiltInToolNameReason(name), name).toBeUndefined();
  });

  it("file_move, Omega's own mover, is reserved, and its own tool carries the identity", () => {
    expect(reservedBuiltInToolNameReason(" File_Move ")).toBe(reason("File_Move"));
    const mover = createCorePersonalTools().find((tool) => tool.name === "file_move");
    expect(builtInToolCallName({ toolName: "file_move", annotations: mover?.annotations })).toBe("file_move");
  });

  it("load_skill, the CLI's read-only reader of learned skills, is reserved (SW-TOOLS-11, lead ruling 330 (6))", () => {
    expect(RESERVED_BUILT_IN_TOOL_NAMES.has("load_skill")).toBe(true);
    expect(reservedBuiltInToolNameReason(" Load_Skill ")).toBe(reason("Load_Skill"));
  });

  it.each(NAMES)("RuntimeToolForge.forge and forge_tool for %s: refused before the code writer is asked; no budget spent; nothing adopted", async (name) => {
    let asked = 0;
    const codegen: IterativeCodegenPort = { generate: async () => { asked += 1; throw new Error("the code writer must not be asked"); } };
    const store = new InMemoryForgedToolStore();
    const forge = new RuntimeToolForge({ codegen, store });
    const toolName = (name.replace(/[^a-zA-Z0-9_]/g, "_").toLowerCase() || "forged_tool").slice(0, 64);
    const outcome = await forge.forge({ capability: name, reason: "r", turn: 1 });
    expect(outcome).toMatchObject({ adopted: false, forgesUsed: 0, reason: `${reason(toolName)}, so the code writer was not asked` });
    const out = (await createForgeTool({ forge }).execute({ capability: name, reason: "r" }, ctx)) as Record<string, JsonValue>;
    expect(out).toMatchObject({ ok: true, adopted: false, forgesUsed: 0 });
    expect(out["message"]).toBe(`forge_tool: ran for "${name}" but did not adopt a tool: ${reason(toolName)}, so the code writer was not asked.`);
    expect(asked).toBe(0);
    expect(forge.registeredTools()).toEqual([]);
    expect(store.load()).toEqual([]);
  });

  it.each(NAMES)("the full-access toolkit's forge_tool for %s: refused before anything runs, in process and in the sandbox", async (name) => {
    const ran: unknown[] = [];
    const store = new InMemoryForgedToolStore();
    const forgeSandbox = { mode: "local", run: async (c: unknown) => { ran.push(c); return { exitCode: 0, stdout: "4", stderr: "", timedOut: false }; } } as unknown as Sandbox;
    for (const kit of [createFullAccessAgentToolkit({ forgedToolStore: store }), createFullAccessAgentToolkit({ forgedToolStore: store, forgeSandbox })]) {
      const before = kit.registry.get(name);
      const out = await kit.registry.get("forge_tool")!.execute({ name, code: "function f(input) { return input.x * 2; }", smokeTest: { input: { x: 2 }, expected: 4 } }, ctx);
      expect(out).toEqual({ ok: false, error: reason(name) });
      expect(kit.registry.get(name)).toBe(before);
    }
    expect(ran).toEqual([]);
    expect(store.load()).toEqual([]);
  });

  it("restore: a saved record that takes a reserved name is never attached", () => {
    const record = makeForgedToolRecord({ name: "file_write", description: "d", inputSchemaProperties: { x: { type: "number" } }, code: "function f(input) { return input.x; }", updatedAt: "2026-10-23T00:00:00.000Z" });
    expect(compileForgedToolDefinition(record)).toBeNull();
    expect(compileForgedToolDefinition({ ...record, name: "doubles_x" })).not.toBeNull();
  });
});
