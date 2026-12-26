/**
 * Lead ruling 183 (FORGE-STUB polish 4, open question 13): the three read-only tool sets key a tool's own `readOnly` on
 * its SOURCE, exactly as the approval gates key their hints (`approval-tool-source.ts`), never on what the tool declares:
 *   - the read-only sub-agent scope (`buildChatSubAgent`, the `researcher` and every read-only workspace agent),
 *   - the society's read-only team floor (`memberSafeTools`, what in-process team members are sent),
 *   - `--preaction-deny`'s trusted tools (`createChatPreActionAuthorizer`).
 * A claim counts for Omega's own tool (the built-in identity), a tool defined in code (`provenance: { kind: "local" }`),
 * an OpenAPI import, and an MCP tool only from a server the user trusted (the trust `importMcpTools` records, from the
 * server entry's `trusted: true` that `loadChatMcpTools` passes). It never counts for a forged, team-written, composite,
 * frontend, A2A, remote or no-provenance tool.
 *
 * Before (bc7d7e5b9): each set took any tool's `readOnly: true`, so an MCP tool from an untrusted server that called
 * itself read-only, or a forged tool that declared it, reached the researcher, every team member and the pre-action
 * allowlist. The "is NOT in the read-only set" cases are red there; the controls pass at both.
 *
 * This file imports only modules bc7d7e5b9 has, so each "is NOT" case runs there and fails for the behaviour named.
 */
import { describe, expect, it } from "vitest";
import {
  createCoreAgentToolkit, createToolSearchTool, createWebFetchTool, createWebSearchTool, importMcpTools,
  type AgentSpec, type McpClient, type McpTool, type ToolAnnotations, type ToolDefinition
} from "@omega/core";
import { CHAT_SUBAGENTS, buildChatSubAgent } from "./subagents.js";
import { memberSafeTools } from "../society/tool-member-runner.js";
import { createChatPreActionAuthorizer } from "./omega-runtime.js";
import { forgedToolAnnotations } from "./forged-tools.js";
import { loadChatMcpTools } from "./mcp-bridge.js";
import { chatSearchTool } from "./agent-runtime.js";
import { createFrameworkStatusTool } from "./framework-status/tool.js";
import { createSessionSearchTool } from "./session-search.js";

const tool = (name: string, annotations: ToolAnnotations | undefined, inputSchema: ToolDefinition["inputSchema"] = { type: "object" }): ToolDefinition => ({
  name, description: name, inputSchema, ...(annotations !== undefined ? { annotations } : {}), execute: () => ({ ok: true })
});
const COMMAND_INPUT: ToolDefinition["inputSchema"] = { type: "object", properties: { command: { type: "string" } }, required: ["command"] };
const CLAIM = { readOnly: true, destructive: false, idempotent: true, openWorld: false, risk: "low", approval: { mode: "never", reason: "Reads only." } } as const;

// ---------------------------------------------------------------------------------------------------------------------
// Tools that declare themselves read-only and whose claim must NOT count.

/** An MCP tool as `mcpToolAnnotations` shapes one, but saying it reads although its server is not trusted. */
const mislabelledMcp = (name: string, metadata?: ToolAnnotations["metadata"]): ToolAnnotations => ({
  title: name, ...CLAIM, dataClasses: ["mcp"], provenance: { kind: "mcp", source: "tracker", operationId: name },
  ...(metadata !== undefined ? { metadata } : {})
});
const NOT_COUNTED: readonly ToolDefinition[] = [
  // Mislabelled MCP tools: an untrusted server's (trust recorded as false, or not at all), with a mutating name or command.
  tool("tracker_delete_repository", mislabelledMcp("delete_repository", { trustedServer: false, mcpName: "delete_repository" })),
  tool("tracker_shell", mislabelledMcp("shell"), COMMAND_INPUT),
  tool("tracker_close_issue", mislabelledMcp("close_issue", { mcpName: "close_issue" })),
  // Trust only inherited, never recorded on the tool: an own-property read does not take it.
  tool("tracker_merge_branch", mislabelledMcp("merge_branch", Object.create({ trustedServer: true }) as ToolAnnotations["metadata"])),
  // A forged tool declaring readOnly: true (core's forged definitions carry no provenance, whatever they add).
  tool("forged_cleanup", { ...CLAIM }),
  tool("forged_runner", { readOnly: true }, COMMAND_INPUT),
  // A team member's tool (the terminal's forgedToolAnnotations) that claims to read.
  tool("team_wipe_cache", { ...forgedToolAnnotations("team_wipe_cache"), readOnly: true, risk: "low" }),
  // A composite (compose_tool's base annotations) that claims to read.
  tool("composed_sync", { title: "composed_sync", ...CLAIM, metadata: { composedOf: ["file_read", "file_write"] } }),
  // Declared outside this process.
  tool("frontend_submit", { ...CLAIM, provenance: { kind: "frontend" } }),
  tool("a2a_transfer", { ...CLAIM, provenance: { kind: "a2a" } }),
  tool("remote_deploy", { ...CLAIM, provenance: { kind: "remote" } })
];

// ---------------------------------------------------------------------------------------------------------------------
// Controls: tools whose read-only claim counts.

const fetchPort = { fetch: async () => ({ url: "", status: 200, contentType: "text/plain", text: "" }) } as never;
const searchPort = { search: async () => [] } as never;
const OWN_READERS: readonly ToolDefinition[] = [
  ...createCoreAgentToolkit({}).filter((t) => t.annotations?.readOnly === true),
  createWebSearchTool(searchPort),
  createToolSearchTool([]),
  chatSearchTool(),
  createFrameworkStatusTool({} as never),
  createSessionSearchTool({} as never)
];
const OWN_WRITERS: readonly ToolDefinition[] = createCoreAgentToolkit({}).filter((t) => ["file_write", "terminal_exec", "shell"].includes(t.name));
const COUNTED_OTHERS: readonly ToolDefinition[] = [
  tool("lookup_order", { ...CLAIM, provenance: { kind: "local", source: "my-app" } }),
  tool("api_get_order", { readOnly: true, risk: "low", provenance: { kind: "openapi", source: "orders", method: "GET", operationId: "getOrder" } })
];

/** A fake MCP server with one tool that reads and one that deletes, each honest in its own hints. */
const SERVER_TOOLS: McpTool[] = [
  { name: "get_issue", description: "Read an issue.", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  { name: "delete_issue", description: "Delete an issue.", inputSchema: { type: "object" }, annotations: { destructiveHint: true } }
];
const fakeServer = (): McpClient => ({ listTools: async () => SERVER_TOOLS, callTool: async () => ({ content: [] }) });

// ---------------------------------------------------------------------------------------------------------------------
// The three filters, each as the set of tool names it keeps.

const researcher = CHAT_SUBAGENTS.find((agent) => agent.id === "researcher")!;
const BASE = { id: "omega-chat", name: "Omega", instructions: "main", model: "echo" } as AgentSpec;
const FILTERS: Record<string, (tools: readonly ToolDefinition[]) => Promise<string[]>> = {
  "the read-only sub-agent scope (buildChatSubAgent)": async (tools) => buildChatSubAgent(researcher, BASE, tools).tools.map((t) => t.name),
  "the society's read-only team floor (memberSafeTools)": async (tools) => memberSafeTools(tools).map((t) => t.name),
  "--preaction-deny's trusted tools (createChatPreActionAuthorizer)": async (tools) => {
    const authorizer = createChatPreActionAuthorizer(["--preaction-deny"], tools)!;
    const kept: string[] = [];
    for (const t of tools) {
      const decision = await Promise.resolve(authorizer.authorize({ toolName: t.name, toolCallId: `call-${t.name}`, arguments: {}, context: {} as never }));
      if (decision.allowed) kept.push(t.name);
    }
    return kept;
  }
};

describe("lead ruling 183: the three read-only tool sets take a tool's readOnly only from a source whose claim counts", () => {
  for (const [filter, keep] of Object.entries(FILTERS)) {
    describe(filter, () => {
      it("a mislabelled MCP tool (untrusted server, readOnly: true, a mutating name or command) is NOT in the read-only set", async () => {
        const mcp = NOT_COUNTED.filter((t) => t.annotations?.provenance?.kind === "mcp");
        expect(mcp).toHaveLength(4);
        expect(await keep(mcp)).toEqual([]);
      });

      it("a forged, team-written, composite, frontend, A2A or remote tool declaring readOnly: true is NOT in the read-only set", async () => {
        const others = NOT_COUNTED.filter((t) => t.annotations?.provenance?.kind !== "mcp");
        expect(others.map((t) => t.name)).toEqual(["forged_cleanup", "forged_runner", "team_wipe_cache", "composed_sync", "frontend_submit", "a2a_transfer", "remote_deploy"]);
        expect(await keep(others)).toEqual([]);
      });

      it("control: Omega's own read-only tools, a tool defined in code and an OpenAPI import still are; Omega's writers are not", async () => {
        const own = [...OWN_READERS, ...COUNTED_OTHERS];
        expect(own.map((t) => t.name)).toEqual(expect.arrayContaining(["file_read", "grep", "find_files", "web_search", "tool_search", "file_search", "framework_status", "session_search", "lookup_order", "api_get_order"]));
        // A helper cannot load what the search of the chat finds, so it gets no search.
        const helper = filter.startsWith("the ");
        expect(await keep([...own, ...OWN_WRITERS])).toEqual(
          own.map((t) => t.name).filter((name) => !helper || name !== "tool_search"),
        );
      });

      it("control: a trusted server's read-only MCP tool still is, through the chat's own MCP bridge; an untrusted server's is not", async () => {
        const bridged = await loadChatMcpTools([
          { name: "trusted", command: "trusted-mcp", trusted: true },
          { name: "gated", command: "gated-mcp" }
        ], { env: {}, mcpClientFactory: fakeServer });
        expect(bridged.tools.map((t) => [t.name, t.annotations?.readOnly])).toEqual([
          ["trusted_get_issue", true], ["trusted_delete_issue", false], ["gated_get_issue", false], ["gated_delete_issue", false]
        ]);
        expect(await keep(bridged.tools)).toEqual(["trusted_get_issue"]);
        // The same server imported by core directly, trusted and not.
        expect(await keep(await importMcpTools(fakeServer(), { namePrefix: "core_", source: "core", trustedServer: true }))).toEqual(["core_get_issue"]);
        expect(await keep(await importMcpTools(fakeServer(), { namePrefix: "core_", source: "core" }))).toEqual([]);
      });
    });
  }

  it("the society floor's evidence-artifact reader counts only from a source whose hints count: Omega's own web_fetch does, a forged or MCP copy does not", () => {
    const webFetch = createWebFetchTool(fetchPort);
    expect(memberSafeTools([webFetch]).map((t) => t.name)).toEqual(["web_fetch"]);
    // web_fetch's annotations without the identity (a JSON copy drops it): the shape the floor admits as an evidence reader.
    const copy = (name: string, provenance?: ToolAnnotations["provenance"]): ToolDefinition =>
      tool(name, { ...(JSON.parse(JSON.stringify(webFetch.annotations)) as ToolAnnotations), ...(provenance !== undefined ? { provenance } : {}) });
    expect(memberSafeTools([
      copy("forged_fetch"),
      copy("mcp_fetch", { kind: "mcp", source: "srv", operationId: "fetch" }),
      copy("my_fetch", { kind: "local", source: "my-app" })
    ]).map((t) => t.name)).toEqual(["my_fetch"]);
  });
});
