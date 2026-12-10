/**
 * Catalog honesty: every tool name the connector catalog (`OMEGA_CONNECTOR_CATALOG`) and the built-in
 * personal tool groups (`OMEGA_BUILTIN_PERSONAL_TOOLS`) present as shipped resolves to a real executor in
 * this repository, and every name they mark planned does not.
 *
 * The shipped set is built by calling the real tool factories, not by searching source text: a name
 * counts only when a factory that a package exports publicly returns a tool with that name. A tool that
 * only the CLI chat registers (its `file_search` and `schedule_task`) does not count, because an SDK user
 * who builds an agent from the catalog has no way to execute it. The test lives in the CLI package
 * because it reads `@omega/core`, `@omega/browser-tools-provider` and `@omega/computer-use-provider`.
 */
import { describe, expect, it } from "vitest";
import {
  OMEGA_BUILTIN_PERSONAL_TOOLS,
  OMEGA_CONNECTOR_CATALOG,
  createCorePersonalTools,
  createSubagentTools,
  createWebFetchManyTool,
  createWebFetchTool,
  createWebSearchTool,
  memoryTools,
  type MemoryStore,
  type ToolDefinition,
  type WebFetchPort,
  type WebSearchPort
} from "@omega/core";
import { createOmegaBrowserTools } from "@omega/browser-tools-provider";
import { ComputerUseController, createComputerUseTools, type ComputerDesktop } from "@omega/computer-use-provider";

const neverCalled = (): never => {
  throw new Error("this factory argument is never called while building the tool");
};

function shippedTools(): ToolDefinition[] {
  const searchPort: WebSearchPort = { search: neverCalled } as unknown as WebSearchPort;
  const fetchPort: WebFetchPort = { fetch: neverCalled } as unknown as WebFetchPort;
  const store = {} as MemoryStore;
  // Building the computer tools starts no desktop: they read only its screen size and app ids.
  const desktop: ComputerDesktop = {
    screen: { width: 1280, height: 800 },
    apps: [],
    start: neverCalled,
    isRunning: () => false,
    screenshot: neverCalled,
    perform: neverCalled,
    activeWindowTitle: neverCalled,
    windowTitles: neverCalled,
    readFile: neverCalled,
    writeFile: neverCalled,
    stop: neverCalled
  };
  return [
    ...createCorePersonalTools({ enableViewImage: true }),
    // Building the browser tools starts no browser: the provider launches one on the first call.
    ...createOmegaBrowserTools(),
    createWebSearchTool(searchPort),
    createWebFetchTool(fetchPort),
    createWebFetchManyTool(fetchPort),
    ...memoryTools({ store }),
    ...createSubagentTools(),
    ...createComputerUseTools(new ComputerUseController({ desktop }))
  ];
}

const shipped = new Set(shippedTools().map((tool) => tool.name));

/** Every tool name the catalog or the personal tool groups mention, shipped or planned. */
const catalogNames = new Set([
  ...OMEGA_CONNECTOR_CATALOG.flatMap((connector) => [...(connector.tools ?? []), ...(connector.plannedTools ?? [])]),
  ...OMEGA_BUILTIN_PERSONAL_TOOLS.flatMap((group) => group.tools)
]);

describe("catalog honesty: tool names resolve to shipped executors", () => {
  it("builds the shipped set from the real factories", () => {
    // A floor, so a factory that silently returns nothing cannot make every check below vacuous.
    expect(shipped.size).toBeGreaterThanOrEqual(30);
    for (const name of ["file_read", "terminal_exec", "browser_open", "web_search", "web_fetch", "memory_search", "subagent_spawn", "computer_click"]) {
      expect(shipped.has(name), name).toBe(true);
    }
  });

  it("does not count a tool that only the CLI chat registers", () => {
    for (const name of ["file_search", "schedule_task"]) expect(shipped.has(name), name).toBe(false);
  });

  it("every connector tool is shipped, and every planned connector tool is not", () => {
    const wrong: string[] = [];
    for (const connector of OMEGA_CONNECTOR_CATALOG) {
      for (const name of connector.tools ?? []) {
        if (!shipped.has(name)) wrong.push(`${connector.id}: tools names ${name}, which has no executor`);
      }
      for (const name of connector.plannedTools ?? []) {
        if (shipped.has(name)) wrong.push(`${connector.id}: plannedTools names ${name}, which ships: move it to tools`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("a connector's status agrees with its tools", () => {
    const wrong: string[] = [];
    for (const connector of OMEGA_CONNECTOR_CATALOG) {
      const tools = connector.tools ?? [];
      const planned = connector.plannedTools ?? [];
      if (!["available", "partial", "planned"].includes(connector.status)) wrong.push(`${connector.id}: no status`);
      if (connector.status === "available" && planned.length > 0) wrong.push(`${connector.id}: available but plans ${planned.join(", ")}`);
      if (connector.status === "planned" && tools.length > 0) wrong.push(`${connector.id}: planned but names shipped tools ${tools.join(", ")}`);
      if (connector.status === "partial" && planned.length === 0) wrong.push(`${connector.id}: partial with nothing planned`);
    }
    expect(wrong).toEqual([]);
  });

  it("every personal tool group that is not planned is shipped, and no planned group's tool is", () => {
    // `ready` and `adapter-required` are held to the same rule: a group that does not say planned must
    // name only tools a public factory returns.
    const wrong: string[] = [];
    for (const group of OMEGA_BUILTIN_PERSONAL_TOOLS) {
      for (const name of group.tools) {
        if (group.status !== "planned" && !shipped.has(name)) wrong.push(`${group.id} is ${group.status} but ${name} has no executor`);
        if (group.status === "planned" && shipped.has(name)) wrong.push(`${group.id} is planned but ${name} ships`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("no shipped tool's description sends the model to a tool or panel that does not ship", () => {
    // Any snake_case word, backticked or not, that the catalog or a personal group knows as a tool name.
    const snakeCase = /\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/g;
    const wrong: string[] = [];
    for (const tool of shippedTools()) {
      for (const match of tool.description.matchAll(snakeCase)) {
        const name = match[1]!;
        if (catalogNames.has(name) && !shipped.has(name)) wrong.push(`${tool.name} names \`${name}\`, which does not ship`);
      }
      if (/Computer panel/i.test(tool.description)) wrong.push(`${tool.name} mentions a Computer panel, which does not ship`);
    }
    expect(wrong).toEqual([]);
  });
});
