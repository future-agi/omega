import type { JsonObject, ToolDefinition } from "@omega/core";
import type { ChatMcpServerConfig } from "../config.js";
import { browserDriverStatus } from "../browser-driver-status.js";
import { connectorCatalogStatus } from "../connector-catalog-status.js";
import type { ChatMcpBridgeDiagnostic } from "../mcp-bridge.js";
import { MCP_SUPERVISOR_PROTOCOL, type McpBreakerVerdict } from "../mcp-supervisor.js";
import {
  buildMcpInventory,
  truncateOneLine,
  type ChatSubAgentStatusDescriptor,
} from "../status-formatters.js";
import { visibleStatusOrgans } from "../status-organ-catalog.js";
import { latestWorkflowStatusBase, workflowReceiptSignals } from "../workflow-status-evidence.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";
import {
  CHAT_TOOLING_STATUS_TOOL_PROTOCOL,
  type ToolingStatusFlags,
  type ToolingStatusToolResult,
} from "./types.js";

interface ToolingStatusReceiptInput {
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly tools: readonly ToolDefinition[];
  readonly mcpToolNames: ReadonlySet<string>;
  readonly mcpServers: readonly ChatMcpServerConfig[];
  readonly mcpNotes: readonly string[];
  readonly mcpDiagnostics: readonly ChatMcpBridgeDiagnostic[];
  readonly mcpSupervision?: readonly McpBreakerVerdict[];
  readonly subagents: readonly ChatSubAgentStatusDescriptor[];
  readonly lastWorkflowReceipt?: ChatWorkflowTurnReceipt;
  readonly flags: ToolingStatusFlags;
}

interface ToolRow {
  readonly name: string;
  readonly source: "builtin" | "mcp";
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly risk: string;
  readonly description: string;
}

export function toolingStatusReceipt(input: ToolingStatusReceiptInput): ToolingStatusToolResult {
  const rows = toolRows(input.tools, input.mcpToolNames);
  const names = new Set(rows.map((row) => row.name));
  const browser = browserDriverStatus({ toolNames: names });
  const connectors = connectorCatalogStatus({
    configuredServerNames: input.mcpServers.map((server) => server.name),
  });
  const mcp = buildMcpInventory({
    workspaceRoot: input.workspaceRoot,
    tools: input.tools,
    mcpToolNames: input.mcpToolNames,
    mcpServers: input.mcpServers,
    mcpNotes: input.mcpNotes,
    mcpDiagnostics: input.mcpDiagnostics,
  });
  const forgeToolsVisible = rows.some((row) => row.name === "forge_tool" || row.name === "improve_tool");
  const toolSearchEnabled = rows.some((row) => row.name === "tool_search");
  const mcpBridgeVisible = mcp.servers.length > 0 || mcp.bridgedTools.length > 0;
  const connectorCount = typeof connectors.configured === "number" ? connectors.configured : 0;
  return {
    ok: true,
    protocol: CHAT_TOOLING_STATUS_TOOL_PROTOCOL,
    capability: "tool/MCP/platform status",
    projectId: input.projectId,
    workspaceRoot: input.workspaceRoot,
    tools: {
      total: rows.length,
      builtin: rows.filter((row) => row.source === "builtin").length,
      mcp: rows.filter((row) => row.source === "mcp").length,
      readOnly: rows.filter((row) => row.readOnly).length,
      writesOrActs: rows.filter((row) => !row.readOnly).length,
      destructive: rows.filter((row) => row.destructive).length,
      risks: riskCounts(rows),
      toolSearchEnabled,
      statusOrgans: visibleStatusOrgans(rows.map((row) => row.name)),
      names: rows.map((row) => row.name),
      sample: rows.slice(0, 16).map((row) => ({
        name: row.name,
        source: row.source,
        readOnly: row.readOnly,
        risk: row.risk,
        description: row.description,
      })),
    },
    drivers: {
      browser,
    },
    connectors,
    mcp: {
      protocol: mcp.protocol,
      servers: {
        total: mcp.servers.length,
        trusted: mcp.servers.filter((server) => server.trusted).length,
        gated: mcp.servers.filter((server) => !server.trusted).length,
        unavailable: mcp.servers.filter((server) => server.status === "unavailable").length,
        names: mcp.servers.map((server) => server.name),
      },
      bridgedTools: {
        total: mcp.bridgedTools.length,
        names: [...mcp.bridgedTools],
      },
      gates: {
        resources: capabilityGate(mcp.resources),
        prompts: capabilityGate(mcp.prompts),
        sampling: capabilityGate(mcp.sampling),
        elicitation: capabilityGate(mcp.elicitation),
      },
      diagnostics: mcp.diagnostics.map((diagnostic) => ({
        name: diagnostic.name,
        status: diagnostic.status,
        toolCount: diagnostic.toolCount,
        toolNames: [...diagnostic.toolNames],
        ...(diagnostic.error !== undefined ? { error: diagnostic.error } : {}),
      })),
      supervision: mcpSupervisionStatus(input.mcpSupervision ?? []),
      notes: [...mcp.notes],
      safety: {
        autoStartsServers: mcp.safety.autoStartsServers,
        probesNetworkByDefault: mcp.safety.probesNetworkByDefault,
        secretValuesPrinted: mcp.safety.secretValuesPrinted,
        untrustedServers: [...mcp.safety.untrustedServers],
      },
      manage: [...mcp.manage],
    },
    platform: {
      apps: {
        terminalChat: true,
        workspaceSandbox: true,
        mcpBridge: mcpBridgeVisible,
        browserDriver: browser.available === true,
        connectorCatalog: true,
      },
      plugins: {
        builtinTools: true,
        projectSlashManifests: true,
        mcpToolsAfterRestart: mcp.servers.length > 0,
      },
      skills: {
        learnedConventions: input.flags.learningEnabled ?? "unknown",
        toolSearch: toolSearchEnabled,
        subagents: input.subagents.map((agent) => ({ id: agent.id, scope: agent.scope })),
        recursiveSelfImprovement: input.flags.rsiEnabled ?? "unknown",
        runtimeToolForge: input.flags.forgeEnabled ?? forgeToolsVisible,
        forgeToolsVisible,
        flagshipOrgans: input.flags.flagshipOrgans ?? "unknown",
        causalAttribution: input.flags.whyAvailable ?? "unknown",
      },
    },
    latestWorkflow: latestWorkflowToolingStatus(input.lastWorkflowReceipt, {
      toolSearchEnabled,
      mcpBridgeVisible,
      browserDriverAvailable: browser.available === true,
      connectorCatalogConfigured: connectorCount > 0,
    }),
    commands: {
      capabilities: "/capabilities --json",
      tools: "/tools --json",
      mcp: "/mcp --json",
      mcpList: "/mcp list --json",
      resources: "/resources --json",
      resourcesLive: "/resources --live --json",
      prompts: "/prompts --json",
      promptsLive: "/prompts --live --json",
      apps: "/apps --json",
      plugins: "/plugins --json",
      skills: "/skills --json",
      toolSearch: "tool_search",
      browser: "/browser --json",
      connectors: "/connect --json",
    },
    nextActions: toolingNextActions({
      toolSearchEnabled,
      mcpBridgeVisible,
      browserDriverAvailable: browser.available === true,
      connectorCount,
      writesOrActs: rows.filter((row) => !row.readOnly).length,
    }),
    safety: {
      readOnly: true,
      noImplicitNetwork: true,
      liveNetwork: false,
      probesMcpResources: false,
      probesMcpPrompts: false,
      startsServers: false,
      readsSecrets: false,
      writes: false,
      mutatesConfig: false,
      startsModelTurn: false,
    },
  } satisfies ToolingStatusToolResult;
}

/**
 * W3-03 — the supervised-process posture the model reads to STOP retry loops. Each verdict is a real
 * circuit-breaker state; `guidance` on an open breaker literally says "do not retry for Ns". The
 * top-level `guidance` array lifts the servers that need a decision (dead / degraded) so the model
 * cannot miss them.
 */
function mcpSupervisionStatus(verdicts: readonly McpBreakerVerdict[]): JsonObject {
  const attention = verdicts.filter((v) => v.state !== "ready");
  return {
    protocol: MCP_SUPERVISOR_PROTOCOL,
    tracked: verdicts.length,
    ready: verdicts.filter((v) => v.state === "ready").length,
    degraded: verdicts.filter((v) => v.state === "degraded" || v.state === "restarting").length,
    dead: verdicts.filter((v) => v.state === "dead").length,
    breakersOpen: verdicts.filter((v) => v.breakerOpen).length,
    servers: verdicts.map((v) => ({
      name: v.name,
      state: v.state,
      breakerOpen: v.breakerOpen,
      consecutiveFailures: v.consecutiveFailures,
      restarts: v.restarts,
      ...(v.retryAfterSeconds !== undefined ? { retryAfterSeconds: v.retryAfterSeconds } : {}),
      ...(v.lastError !== undefined ? { lastError: v.lastError } : {}),
      guidance: v.guidance,
    })),
    guidance: attention.map((v) => `${v.name}: ${v.guidance}`),
  };
}

function toolingNextActions(input: {
  readonly toolSearchEnabled: boolean;
  readonly mcpBridgeVisible: boolean;
  readonly browserDriverAvailable: boolean;
  readonly connectorCount: number;
  readonly writesOrActs: number;
}): string[] {
  const actions: string[] = [];
  if (!input.toolSearchEnabled) {
    actions.push("Tool search is not visible; do not claim dynamic tool discovery until tool_search is available.");
  }
  if (!input.mcpBridgeVisible) {
    actions.push("No MCP bridge/server posture is visible; do not claim MCP resources, prompts, or connector tools are wired.");
  }
  if (!input.browserDriverAvailable) {
    actions.push("Browser driver tools are not fully visible; do not claim governed browser control from tooling_status.");
  }
  if (input.connectorCount === 0) {
    actions.push("No configured connector apps are visible; do not claim Gmail/Slack/app connector coverage.");
  }
  if (input.writesOrActs > 0) {
    actions.push("Use safety_status before invoking write/action tools; tooling_status only reports availability and risk posture.");
  }
  return actions.length > 0
    ? actions
    : ["Tooling posture is visible; ground tool, MCP, browser, and connector claims in this receipt before using high-risk tools."];
}

function latestWorkflowToolingStatus(
  receipt: ChatWorkflowTurnReceipt | undefined,
  posture: {
    readonly toolSearchEnabled: boolean;
    readonly mcpBridgeVisible: boolean;
    readonly browserDriverAvailable: boolean;
    readonly connectorCatalogConfigured: boolean;
  },
): JsonObject {
  if (receipt === undefined) {
    return latestWorkflowStatusBase(receipt);
  }
  const taskTree = receipt.execution.taskTree;
  const connectorApps = taskTree.planningContext?.environmentConnectorApps ?? [];
  const workflowSignals = workflowReceiptSignals(
    receipt,
    /tool|mcp|platform|connector|app|browser|plugin|skill|search|driver/iu,
    connectorApps,
  );
  return {
    ...latestWorkflowStatusBase(receipt),
    toolingEvidence: {
      workflowSignals,
      planningContextMentionsTools: workflowSignals.length > 0,
      connectorApps: [...connectorApps],
      connectorAppCount: connectorApps.length,
      connectorAppsInWorkflow: connectorApps.length > 0,
      mcpBridgeInWorkflow: workflowSignals.some((signal) => /mcp|platform|connector/iu.test(signal)),
      currentToolSearchEnabled: posture.toolSearchEnabled,
      currentMcpBridgeVisible: posture.mcpBridgeVisible,
      currentBrowserDriverAvailable: posture.browserDriverAvailable,
      currentConnectorCatalogConfigured: posture.connectorCatalogConfigured,
      contentIncluded: false,
    },
  };
}

function toolRows(tools: readonly ToolDefinition[], mcpToolNames: ReadonlySet<string>): readonly ToolRow[] {
  return tools
    .map((tool) => ({
      name: tool.name,
      source: mcpToolNames.has(tool.name) ? "mcp" as const : "builtin" as const,
      readOnly: tool.annotations?.readOnly === true,
      destructive: tool.annotations?.destructive === true,
      risk: tool.annotations?.risk ?? "unspecified",
      description: truncateOneLine(tool.description, 120),
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

function riskCounts(rows: readonly ToolRow[]): JsonObject {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    counts[row.risk] = (counts[row.risk] ?? 0) + 1;
  }
  return counts;
}

function capabilityGate(gate: {
  readonly status: string;
  readonly gate: string;
  readonly reason: string;
  readonly command: string;
}): JsonObject {
  return {
    status: gate.status,
    gate: gate.gate,
    reason: gate.reason,
    command: gate.command,
  };
}
