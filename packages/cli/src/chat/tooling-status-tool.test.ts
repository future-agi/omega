import type { ToolDefinition, ToolRiskLevel } from "@omega/core";
import { describe, expect, it } from "vitest";
import { BROWSER_DRIVER_TOOLS } from "./browser-driver-status.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";
import { createToolingStatusTool } from "./tooling-status-tool.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function tool(name: string, input: {
  readonly readOnly?: boolean;
  readonly risk?: ToolRiskLevel;
  readonly destructive?: boolean;
} = {}): ToolDefinition {
  const readOnly = input.readOnly ?? true;
  return {
    name,
    description: `${name} fixture tool`,
    inputSchema: { type: "object" },
    annotations: {
      readOnly,
      risk: input.risk ?? (readOnly ? "low" : "high"),
      destructive: input.destructive ?? false,
      approval: { mode: readOnly ? "never" : "on-risk", reason: "test" },
    },
    execute: () => ({ ok: true }),
  };
}

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "tool and platform integration",
      signalCount: 2,
      signals: [
        "memory, tool, MCP, platform, or society integration",
        "external connector app workflow",
      ],
      suggestedTool: "run_task_tree",
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        ok: true,
        phase: "drive",
        executionCapabilities: {
          taskTreeCoreReady: true,
          threeLaneToolsReady: true,
          advanceToolReady: true,
          routes: {
            background: { available: true, tools: ["advance_task_tree"] },
            direct: { available: true, tools: ["run_task_tree_direct"] },
            elastic: { available: true, tools: ["run_task_tree_elastic"] },
            society: { available: false, tools: [] },
          },
        },
        planningContext: {
          planningIntent: "organism_entry",
          complexitySignalCount: 2,
          complexitySignals: ["tool discovery workstream", "mcp bridge verification"],
          environmentSnapshotPresent: true,
          environmentSnapshotChars: 220,
          environmentCapabilities: [
            "tool discovery and mcp/platform",
            "connector app tools",
            "browser driver",
          ],
          environmentConnectorApps: ["gmail", "slack"],
          workstreamContract: organismEntryWorkstreamContract(),
        },
      },
      memberTools: [{
        family: "elastic",
        toolName: "file_search",
        resultId: "elastic-search",
        ok: true,
      }],
    },
  };
}

describe("tooling_status tool", () => {
  it("returns live tool, MCP, platform, and skill posture without probing MCP", () => {
    const tools = [
      tool("file_search"),
      tool("tool_search"),
      tool("demo_lookup"),
      tool("terminal_exec", { readOnly: false, risk: "high", destructive: true }),
      tool("memory_status"),
      tool("tooling_status"),
      tool("forge_tool", { readOnly: false, risk: "high" }),
    ];
    const tooling = createToolingStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getTools: () => tools,
      getMcpToolNames: () => new Set(["demo_lookup"]),
      getMcpServers: () => [{ name: "demo", command: "demo-mcp" }],
      getMcpNotes: () => ["  + 1 tool from MCP server 'demo' (gated)"],
      getMcpDiagnostics: () => [{
        name: "demo",
        transport: "stdio",
        trusted: false,
        status: "imported",
        toolCount: 1,
        toolNames: ["demo_lookup"],
        note: "  + 1 tool from MCP server 'demo' (gated)",
      }],
      getSubagents: () => [{ id: "researcher", name: "Researcher", scope: "read-only" }],
      getLastWorkflowReceipt: workflowReceipt,
      getFlags: () => ({
        learningEnabled: true,
        rsiEnabled: false,
        forgeEnabled: true,
        flagshipOrgans: true,
        whyAvailable: true,
      }),
    });

    const out = tooling.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      ok: true,
      protocol: "omega-chat-tooling-status-tool/v0",
      capability: "tool/MCP/platform status",
      projectId: "project-alpha",
      tools: {
        total: 7,
        builtin: 6,
        mcp: 1,
        readOnly: 5,
        writesOrActs: 2,
        destructive: 1,
        toolSearchEnabled: true,
        statusOrgans: ["memory_status", "tooling_status"],
        names: ["demo_lookup", "file_search", "forge_tool", "memory_status", "terminal_exec", "tool_search", "tooling_status"],
      },
      mcp: {
        protocol: "omega-chat-mcp-inventory/v0",
        servers: {
          total: 1,
          trusted: 0,
          gated: 1,
          unavailable: 0,
          names: ["demo"],
        },
        bridgedTools: {
          total: 1,
          names: ["demo_lookup"],
        },
        gates: {
          resources: {
            status: "not-probed",
            gate: "human-review",
          },
          prompts: {
            status: "not-probed",
            gate: "human-review",
          },
        },
        safety: {
          autoStartsServers: false,
          probesNetworkByDefault: false,
          secretValuesPrinted: false,
          untrustedServers: ["demo"],
        },
      },
      platform: {
        apps: {
          terminalChat: true,
          workspaceSandbox: true,
          mcpBridge: true,
        },
        plugins: {
          builtinTools: true,
          projectSlashManifests: true,
          mcpToolsAfterRestart: true,
        },
        skills: {
          learnedConventions: true,
          toolSearch: true,
          runtimeToolForge: true,
          forgeToolsVisible: true,
          causalAttribution: true,
        },
      },
      latestWorkflow: {
        present: true,
        routeMode: "organism",
        source: "classifier",
        classifier: {
          route: "organism",
          signalCount: 2,
          signals: [
            "memory, tool, MCP, platform, or society integration",
            "external connector app workflow",
          ],
          suggestedTool: "run_task_tree",
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          ok: true,
          phase: "drive",
          planningContext: {
            summary: expect.stringContaining("connectors gmail,slack"),
            planningIntent: "organism_entry",
            complexitySignalCount: 2,
            complexitySignals: ["tool discovery workstream", "mcp bridge verification"],
            environmentSnapshotPresent: true,
            environmentSnapshotChars: 220,
            environmentCapabilities: [
              "tool discovery and mcp/platform",
              "connector app tools",
              "browser driver",
            ],
            environmentConnectorApps: ["gmail", "slack"],
            workstreamContractSummary: expect.stringContaining("roadmap-workstream+benchmark-workstream"),
          },
        },
        toolingEvidence: {
          workflowSignals: expect.arrayContaining([
            "memory, tool, MCP, platform, or society integration",
            "tool discovery workstream",
            "mcp bridge verification",
            "tool discovery and mcp/platform",
            "connector app tools",
            "browser driver",
            "elastic:file_search",
            "file_search",
          ]),
          planningContextMentionsTools: true,
          connectorApps: ["gmail", "slack"],
          connectorAppCount: 2,
          connectorAppsInWorkflow: true,
          mcpBridgeInWorkflow: true,
          currentToolSearchEnabled: true,
          currentMcpBridgeVisible: true,
          currentBrowserDriverAvailable: false,
          currentConnectorCatalogConfigured: false,
          contentIncluded: false,
        },
      },
      commands: {
        capabilities: "/capabilities --json",
        tools: "/tools --json",
        mcp: "/mcp --json",
        resources: "/resources --json",
        prompts: "/prompts --json",
        toolSearch: "tool_search",
      },
      nextActions: [
        "Browser driver tools are not fully visible; do not claim governed browser control from tooling_status.",
        "No configured connector apps are visible; do not claim Gmail/Slack/app connector coverage.",
        "Use safety_status before invoking write/action tools; tooling_status only reports availability and risk posture.",
      ],
      safety: {
        readOnly: true,
        noImplicitNetwork: true,
        probesMcpResources: false,
        probesMcpPrompts: false,
        startsServers: false,
        readsSecrets: false,
        writes: false,
      },
    });
  });

  it("is advertised as read-only local tooling posture", () => {
    const tooling = createToolingStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getTools: () => [],
      getMcpToolNames: () => new Set(),
      getMcpServers: () => [],
      getMcpNotes: () => [],
      getMcpDiagnostics: () => [],
    });

    expect(tooling.name).toBe("tooling_status");
    expect(tooling.description).toContain("tooling posture");
    expect(tooling.annotations).toMatchObject({
      readOnly: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never" },
    });
  });

  it("reports browser-driver readiness from the model-callable tool inventory", () => {
    const tooling = createToolingStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getTools: () => [
        tool("tooling_status"),
        ...BROWSER_DRIVER_TOOLS.map((name) => tool(name, { readOnly: !["browser_click", "browser_type", "browser_fill_form", "browser_press_key", "browser_select", "browser_navigate"].includes(name) })),
      ],
      getMcpToolNames: () => new Set(),
      getMcpServers: () => [
        { name: "notion", command: "npx", args: ["-y", "@notionhq/notion-mcp-server"] },
        { name: "line", command: "npx", args: ["-y", "@line/line-bot-mcp-server"] },
      ],
      getMcpNotes: () => [],
      getMcpDiagnostics: () => [],
    });

    const out = tooling.execute({}, {} as never) as {
      readonly connectors?: {
        readonly configured?: number;
        readonly configuredIds?: readonly string[];
        readonly messaging?: { readonly configured?: number; readonly availableIds?: readonly string[] };
      };
      readonly drivers?: {
        readonly browser?: {
          readonly available?: boolean;
          readonly presentTools?: readonly string[];
          readonly missingTools?: readonly string[];
        };
      };
      readonly platform?: { readonly apps?: { readonly browserDriver?: boolean; readonly connectorCatalog?: boolean } };
      readonly commands?: { readonly browser?: string; readonly connectors?: string };
    };

    expect(out.drivers?.browser).toMatchObject({
      available: true,
      presentTools: expect.arrayContaining(["browser_open", "browser_click", "browser_wait"]),
      missingTools: [],
    });
    expect(out.connectors).toMatchObject({
      configured: 2,
      configuredIds: ["line", "notion"],
      messaging: {
        configured: 1,
        availableIds: ["line"],
      },
    });
    expect(out.platform?.apps?.browserDriver).toBe(true);
    expect(out.platform?.apps?.connectorCatalog).toBe(true);
    expect(out.commands?.browser).toBe("/browser --json");
    expect(out.commands?.connectors).toBe("/connect --json");
  });

  it("W3-03: surfaces the MCP supervisor circuit-breaker verdicts the model reads to stop retry loops", () => {
    const tooling = createToolingStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getTools: () => [],
      getMcpToolNames: () => new Set(),
      getMcpServers: () => [],
      getMcpNotes: () => [],
      getMcpDiagnostics: () => [],
      getMcpSupervision: () => [
        { name: "notion", state: "dead", breakerOpen: true, consecutiveFailures: 3, restarts: 3, retryAfterSeconds: 57, lastError: "500", guidance: "circuit breaker open — do not retry for 57s (3 consecutive failures) — last error: 500" },
        { name: "github", state: "ready", breakerOpen: false, consecutiveFailures: 0, restarts: 0, guidance: "ready — 12 tools bridged" },
      ],
    });

    const out = tooling.execute({}, {} as never) as {
      readonly mcp?: {
        readonly supervision?: {
          readonly protocol?: string;
          readonly tracked?: number;
          readonly ready?: number;
          readonly dead?: number;
          readonly breakersOpen?: number;
          readonly guidance?: readonly string[];
          readonly servers?: readonly { readonly name?: string; readonly state?: string; readonly retryAfterSeconds?: number }[];
        };
      };
    };

    expect(out.mcp?.supervision).toMatchObject({
      protocol: "omega-mcp-supervisor/v1",
      tracked: 2,
      ready: 1,
      dead: 1,
      breakersOpen: 1,
    });
    expect(out.mcp?.supervision?.guidance).toEqual([
      "notion: circuit breaker open — do not retry for 57s (3 consecutive failures) — last error: 500",
    ]);
    const notion = out.mcp?.supervision?.servers?.find((s) => s.name === "notion");
    expect(notion?.state).toBe("dead");
    expect(notion?.retryAfterSeconds).toBe(57);
  });

  it("W3-03: supervision defaults to an empty tracked set when no supervisor is wired", () => {
    const tooling = createToolingStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getTools: () => [],
      getMcpToolNames: () => new Set(),
      getMcpServers: () => [],
      getMcpNotes: () => [],
      getMcpDiagnostics: () => [],
    });
    const out = tooling.execute({}, {} as never) as { readonly mcp?: { readonly supervision?: { readonly tracked?: number; readonly guidance?: readonly string[] } } };
    expect(out.mcp?.supervision?.tracked).toBe(0);
    expect(out.mcp?.supervision?.guidance).toEqual([]);
  });
});
