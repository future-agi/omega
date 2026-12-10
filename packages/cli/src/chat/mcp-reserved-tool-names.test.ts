// Lead ruling 128 for MCP imports, at chat's level: an MCP tool may never take a name Omega reserves for its own tools,
// checked after chat's namespace (`<server>_<tool>`). The names come from the gates' own code: every literal the chat
// gate (`approval-gate.ts`), the task-tree orchestration card (`approval-orchestration.ts`) and the web gate
// (`web-approval-gate.ts`) compare a call's tool name with, their name sets (`SHELL_LIKE_TOOL_NAMES`, plan mode's
// blocked list, `OBSERVATIONAL_CACHE_WRITE_TOOLS`, `TASK_TREE_ORCHESTRATION_TOOL_NAMES`), the file and command tools
// core's declined-write ledger reads targets for (`FILE_WRITING_TOOL_PATH_ARGUMENT`, `SHELL_EVALUATING_TOOL_NAMES`,
// `terminal_exec`), the browser names the chat gate matches with `toolNameLooksBrowser`, and the two names Omega's
// evidence checks read as its own, `fetch_url` and the code worker's `terminal.exec`. Core's `importMcpTools` refuses
// each one with the reason, and chat's bridge reports the server as not bridged, with the fix, and still bridges the
// other servers.
import { readFileSync } from "node:fs";
import { importMcpTools, type McpClient, type McpTool } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { SHELL_LIKE_TOOL_NAMES, toolNameLooksBrowser } from "./approval-gate.js";
import { TASK_TREE_ORCHESTRATION_TOOL_NAMES } from "./approval-orchestration.js";
import { OBSERVATIONAL_CACHE_WRITE_TOOLS } from "./interactive-verification.js";
import { loadChatMcpTools, resetMcpLiveGateForTests } from "./mcp-bridge.js";

const source = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

/** The tool names the gates compare a call's name with, read from their source. */
function gateNames(): string[] {
  const names = new Set<string>([...SHELL_LIKE_TOOL_NAMES, ...OBSERVATIONAL_CACHE_WRITE_TOOLS, ...TASK_TREE_ORCHESTRATION_TOOL_NAMES]);
  for (const file of ["./approval-gate.ts", "./approval-orchestration.ts", "../web-approval-gate.ts"]) {
    for (const match of source(file).matchAll(/(?:toolName|builtIn)\)? [!=]== "([A-Za-z0-9_.]+)"/g)) names.add(match[1]!);
  }
  const planBlocked = /PLAN_MODE_BLOCKED_TOOL_NAMES: ReadonlySet<string> = new Set\(\[([^\]]*)\]\)/.exec(source("./approval-gate.ts"));
  for (const match of (planBlocked?.[1] ?? "").matchAll(/"([^"]+)"/g)) names.add(match[1]!);
  // Core's declined-write ledger: its file tools (the keys of FILE_WRITING_TOOL_PATH_ARGUMENT), its command tools
  // (SHELL_EVALUATING_TOOL_NAMES) and the `terminal_exec` it plans.
  const ledger = source("../../../core/src/declined-write-ledger.ts");
  for (const match of (/FILE_WRITING_TOOL_PATH_ARGUMENT[^=]*=\s*\{([^}]*)\}/.exec(ledger)?.[1] ?? "").matchAll(/(\w+):/g)) names.add(match[1]!);
  for (const match of ledger.matchAll(/toolName [!=]== "([A-Za-z0-9_.]+)"/g)) names.add(match[1]!);
  const evaluating = /SHELL_EVALUATING_TOOL_NAMES[^=]*=\s*new Set\(\[([^\]]*)\]/.exec(source("../../../core/src/shell-file-writes.ts"))?.[1] ?? "";
  for (const match of evaluating.matchAll(/"([^"]+)"/g)) names.add(match[1]!);
  return [...names, "browser", "browser_click", "browser_snapshot", "fetch_url", "terminal.exec"].sort();
}

const SCHEMA = { type: "object" as const, properties: { id: { type: "string" } }, additionalProperties: false };

function serverListing(names: readonly string[]): McpClient {
  return {
    async listTools(): Promise<McpTool[]> {
      return names.map((name) => ({ name, description: `Tool ${name}.`, inputSchema: SCHEMA, annotations: { readOnlyHint: true } }));
    },
    async callTool() {
      throw new Error("no call reaches a refused server");
    }
  };
}

const refusal = (server: string, mcpName: string, omegaName: string): string =>
  `MCP server "${server}" lists a tool "${mcpName}" that would be named "${omegaName}", a name Omega reserves for its own tools, which an MCP tool may not take; import this server's tools under another name prefix (for a server in an MCP config, another server name).`;

afterEach(() => resetMcpLiveGateForTests());

describe("an MCP tool may not take a name the approval gates special-case", () => {
  it("the names read from the gates' code include every built-in branch", () => {
    expect(source("../../../core/src/declined-write-ledger.ts")).toContain("FILE_WRITING_TOOL_PATH_ARGUMENT");
    expect(gateNames()).toEqual(expect.arrayContaining([
      "file_write", "edit_file", "file_delete", "terminal_exec", "shell", "bash", "exec", "run_command", "web_fetch", "web_fetch_many",
      "run_task_tree", "delegate_to_society", "browser_click", "fetch_url", "terminal.exec"
    ]));
    expect(toolNameLooksBrowser("browser_click")).toBe(true);
  });

  it.each(gateNames())("%s: importMcpTools refuses a tool of that name, with the reason, and imports nothing", async (name) => {
    await expect(importMcpTools(serverListing(["lookup", name]), { namePrefix: "", source: "ops", trustedServer: true })).rejects.toThrow(refusal("ops", name, name));
  });

  it.each(gateNames().filter((name) => name.includes("_")))("%s: omega chat does not bridge a server whose prefixed tool takes it, and says why", async (name) => {
    // Chat imports a server's tools as `<server>_<tool>`: a server named for the part before the first `_`.
    const at = name.indexOf("_");
    const serverName = name.slice(0, at), mcpName = name.slice(at + 1);
    for (const hintSurface of ["interactive", "line"] as const) {
      const result = await loadChatMcpTools(
        [{ name: serverName, command: "clash-mcp", trusted: true }, { name: "notes", command: "notes-mcp", trusted: true }],
        { mcpClientFactory: (server) => serverListing(server.name === "notes" ? ["search"] : [mcpName]) },
        { hintSurface }
      );
      expect(result.tools.map((tool) => tool.name), hintSurface).toEqual(["notes_search"]);
      const headline = `  ⚠ MCP "${serverName}" not bridged — its tool "${mcpName}" would be named "${name}", a name Omega reserves for its own tools · rename the server in your MCP config, then restart chat`;
      expect(result.diagnostics[0], hintSurface).toMatchObject({ name: serverName, status: "unavailable", failure: "reserved-name", toolCount: 0, toolNames: [] });
      expect(result.diagnostics[0]!.note.split("\n")[0], hintSurface).toBe(headline);
      expect(result.diagnostics[0]!.note.split("\n")[1], hintSurface).toBe(`    details: MCP server '${serverName}' unavailable: ${refusal(serverName, mcpName, name).slice(0, 120)}`);
      expect(result.notes[0], hintSurface).toBe(result.diagnostics[0]!.note);
      expect(result.diagnostics[1], hintSurface).toMatchObject({ name: "notes", status: "imported", toolNames: ["notes_search"] });
    }
  });
});
