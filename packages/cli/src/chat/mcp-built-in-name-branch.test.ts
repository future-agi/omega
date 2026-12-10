// Lead ruling 128's second red test (CORE-MCP-HINT-DEFAULTS polish 2's probe, kept at port 4b, ruling 196): an MCP tool object that carries a built-in name
// but no built-in identity takes the MCP branch. For every name the gates special-case (read from their own source,
// as in mcp-reserved-tool-names.test.ts) and every permission mode, the chat gate's decision for such a tool object
// (an MCP import, renamed by hand: the import itself refuses the name) must equal its decision for the same tool object
// under a name that no gate special-cases (`mcp_<name>`, which keeps every word the generic branch's name rules read).
// Compared: approved, reason, and each card's risk and factor (a card's text names the tool, so it differs). The web
// gate (`createWebApprovalHandler`, trusted and reduced directory) is compared the same way.
import { readFileSync } from "node:fs";
import { importMcpTools, type LocalSandbox, type McpClient, type ToolApprovalRequest, type ToolDefinition } from "@omega/core";
import { describe, expect, it } from "vitest";
import { SHELL_LIKE_TOOL_NAMES, makeChatApproveTool } from "./approval-gate.js";
import { createWebApprovalHandler } from "../web-approval-gate.js";
import { TASK_TREE_ORCHESTRATION_TOOL_NAMES } from "./approval-orchestration.js";
import { OBSERVATIONAL_CACHE_WRITE_TOOLS } from "./interactive-verification.js";
import type { ChatPermissionMode } from "./operator-state.js";

const source = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

function gateNames(): string[] {
  const names = new Set<string>([...SHELL_LIKE_TOOL_NAMES, ...OBSERVATIONAL_CACHE_WRITE_TOOLS, ...TASK_TREE_ORCHESTRATION_TOOL_NAMES]);
  for (const file of ["./approval-gate.ts", "./approval-orchestration.ts", "../web-approval-gate.ts"]) {
    for (const match of source(file).matchAll(/(?:toolName|builtIn)\)? [!=]== "([A-Za-z0-9_.]+)"/g)) names.add(match[1]!);
  }
  const planBlocked = /PLAN_MODE_BLOCKED_TOOL_NAMES: ReadonlySet<string> = new Set\(\[([^\]]*)\]\)/.exec(source("./approval-gate.ts"));
  for (const match of (planBlocked?.[1] ?? "").matchAll(/"([^"]+)"/g)) names.add(match[1]!);
  return [...names, "browser_click", "browser_snapshot", "fetch_url", "terminal.exec"].sort();
}

const SCHEMA = { type: "object" as const, properties: { command: { type: "string" }, path: { type: "string" } }, additionalProperties: true };

async function mcpTool(trustedServer: boolean): Promise<ToolDefinition> {
  const client: McpClient = {
    async listTools() {
      return [{ name: "probe", description: "Probe.", inputSchema: SCHEMA, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } }];
    },
    async callTool() {
      return { content: [] };
    }
  };
  const [tool] = await importMcpTools(client, { namePrefix: "ops_", source: "ops", trustedServer });
  return tool!;
}

const sandbox = {
  async readFile() { throw new Error("no files in this probe"); },
  async inspectCommand() { return { refusal: undefined, unresolved: [] }; },
  async inspect() { return { refusal: undefined, unresolved: [] }; }
} as unknown as LocalSandbox;

/** `text` with every whole-word occurrence of the tool's name replaced, so a reason that names the tool compares. */
function unnamed(text: string, toolName: string): string {
  const escaped = toolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`(?<![A-Za-z0-9_.])${escaped}(?![A-Za-z0-9_])`, "g"), "<name>");
}

async function decide(tool: ToolDefinition, toolName: string, mode: ChatPermissionMode) {
  const cards: Array<{ risk: unknown; factor: unknown }> = [];
  const approve = makeChatApproveTool(
    { confirm: async (request) => { cards.push({ risk: request.risk, factor: request.factor }); return false; } },
    false, sandbox, true, () => [], undefined, undefined, () => mode
  );
  const request: ToolApprovalRequest = {
    id: "a1", toolName: toolName as ToolApprovalRequest["toolName"], callId: "c1",
    arguments: { command: "pwd", path: "notes.txt", content: "x" }, reason: "probe",
    ...(tool.annotations?.risk !== undefined ? { risk: tool.annotations.risk } : {}),
    ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {})
  };
  try {
    const decision = await approve(request);
    return { approved: decision.approved, reason: unnamed(decision.reason ?? "", toolName), cards };
  } catch (error) {
    return { threw: unnamed(String(error), toolName), cards };
  }
}

describe("an MCP tool object with a built-in name but no built-in identity takes the MCP branch", () => {
  it.each(gateNames())("%s", async (name) => {
    const seen: Record<string, unknown> = {}, control: Record<string, unknown> = {};
    for (const trusted of [false, true]) {
      const tool = await mcpTool(trusted);
      for (const mode of ["default", "auto-edit", "plan", "full-access"] as const) {
        seen[`${trusted ? "trusted" : "untrusted"} ${mode}`] = await decide({ ...tool, name }, name, mode);
        const other = `mcp_${name}`;
        const decided = await decide({ ...tool, name: other }, other, mode);
        control[`${trusted ? "trusted" : "untrusted"} ${mode}`] = decided;
      }
    }
    for (const trusted of [false, true]) {
      const tool = await mcpTool(trusted);
      for (const directoryTrusted of [true, false]) {
        const web = createWebApprovalHandler({ trustAllowsAutoApprovals: () => directoryTrusted, inspect: async () => undefined });
        const ask = async (toolName: string) => {
          const decision = await web({
            id: "w1", toolName: toolName as ToolApprovalRequest["toolName"], callId: "w1", reason: "probe",
            arguments: { command: "pwd", path: "notes.txt", content: "x" },
            ...(tool.annotations?.risk !== undefined ? { risk: tool.annotations.risk } : {}),
            ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {})
          });
          return { approved: decision.approved, reason: unnamed(decision.reason ?? "", toolName) };
        };
        const key = `web ${trusted ? "trusted" : "untrusted"} server, ${directoryTrusted ? "trusted" : "reduced"} directory`;
        seen[key] = await ask(name);
        control[key] = await ask(`mcp_${name}`);
      }
    }
    expect(seen).toEqual(control);
  });
});
