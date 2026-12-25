import type { ContentPart, JsonObject, Message } from "@omega/core";
import { BROWSER_DRIVER_TOOLS } from "./browser-driver-status.js";
import { connectorIdForToolName } from "./connectors.js";
import {
  omegaStatusOrganInventory,
  type OmegaStatusOrganInventory,
} from "./status-organ-catalog.js";
import {
  omegaTaskDistributionInventory,
  type OmegaTaskDistributionInventory,
} from "./task-distribution-catalog.js";
import {
  omegaTaskTreeCoreInventory,
  type OmegaTaskTreeCoreInventory,
} from "./task-tree-core-catalog.js";

interface CapabilityCategory {
  readonly label: string;
  readonly purpose: string;
  readonly patterns: readonly RegExp[];
}

interface NamedToolLike {
  readonly name?: string;
}

interface ConnectorToolGroup {
  readonly connectorId: string;
  readonly tools: readonly string[];
}

const CAPABILITY_CATEGORIES: readonly CapabilityCategory[] = [
  {
    label: "organism control plane",
    purpose: "inspect full Omega organism integration posture across status organs, lanes, and latest workflow evidence",
    patterns: [/^organism_status$/u],
  },
  {
    label: "task-tree orchestration",
    purpose: "dependency planning, durable receipts, bounded drive loops, and background/society/direct lane handoff",
    patterns: [/^workflow_status$/u, /^(plan|run|dispatch|drive|advance|continue)_task_tree$/u, /^task_tree_receipts$/u, /^inspect_task_tree$/u],
  },
  {
    label: "background lanes",
    purpose: "parallel researcher/coder work, isolated coder worktrees, inspectable artifacts, and governed merge review",
    patterns: [/^start_background_task$/u, /^inspect_background_tasks$/u, /^request_background_merge$/u],
  },
  {
    label: "society/direct synthesis",
    purpose: "direct coordinator, elastic fork-join, or delegated society execution for ready direct/society task-tree nodes",
    patterns: [/^society_status$/u, /^delegate_to_society$/u, /^run_task_tree_(direct|elastic|society)$/u, /^advance_task_tree$/u, /^drive_task_tree$/u, /^run_task_tree$/u],
  },
  {
    label: "memory",
    purpose: "inspect, recall, write, or forget durable chat/brain context when relevant",
    patterns: [/^(remember|recall|forget)$/u, /memory/iu, /brain/iu],
  },
  {
    label: "external research",
    purpose: "search or fetch current external context for uncertain, fast-changing, or research-heavy work",
    patterns: [/^(web_search|web_fetch|fetch_url)$/u, /^web[._-](search|fetch)$/u],
  },
  {
    label: "workspace evidence",
    purpose: "inspect files, search code, run commands, and gather local proof before editing or claiming progress",
    patterns: [/^(file_search|file_read|read_file|grep|find_files|terminal_exec|shell)$/u, /^terminal[._-]/u, /^file[._-]/u],
  },
  {
    label: "tool discovery and MCP/platform",
    purpose: "discover available tools and use connected MCP/platform surfaces when current external context is needed",
    patterns: [/^tooling_status$/u, /^tool_search$/u, /^mcp[._-]/u, /^github[._-]/u, /^google[._-]/u, /^docs[._-]/u],
  },
  {
    label: "browser driver",
    purpose: "open pages, inspect DOM/text/screenshots, and perform governed click/type/navigation workflows",
    patterns: [/^browser[._-]/u],
  },
  {
    label: "component/release audit",
    purpose: "inspect local component wiring, visible routes, backend boundaries, and release proof before claiming full-stack chat integration",
    patterns: [/^component_status$/u],
  },
  {
    label: "Harness OS proof spine",
    purpose: "inspect reality-kernel, quorum/refutation, promotion-ledger, verified memory/release promotion, and governed tool-admission posture",
    patterns: [/^harness_status$/u],
  },
  {
    label: "framework/tool-forge organs",
    purpose: "adapt runtime tools and reuse tool-skill or forge learning when explicitly enabled",
    patterns: [/^framework_status$/u, /^(forge_tool|improve_tool)$/u, /^tool[._-]?skill/iu, /^forag/iu, /^metacognition/iu],
  },
  {
    label: "realtime/session continuity",
    purpose: "inspect realtime attachments, channels, notifications, and session handoff state when surfaced as tools",
    patterns: [/^realtime[._-]/u, /^channel[._-]/u, /^notification[._-]/u, /^session[._-]/u],
  },
  {
    label: "scheduling and safety",
    purpose: "resume parked task trees from completion events while preserving approval, sandbox, and merge gates",
    patterns: [/^schedule_task$/u, /^request_background_merge$/u, /^inspect_task_tree$/u, /^safety_status$/u],
  },
];

const PLANNING_SNAPSHOT_MAX_CHARS = 4000;

function toolName(tool: NamedToolLike | undefined): string | undefined {
  const raw = tool?.name;
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function matchingNames(names: readonly string[], category: CapabilityCategory): readonly string[] {
  return names.filter((name) => category.patterns.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(name);
  }));
}

export function workflowOrganismEnvironmentSnapshot(
  tools: readonly NamedToolLike[] | undefined,
): string | undefined {
  const names = [...new Set((tools ?? []).map(toolName).filter((name): name is string => name !== undefined))].sort();
  if (names.length === 0) {
    return undefined;
  }

  const lines = [
    "Available Omega capability stack for this organism turn:",
  ];
  for (const category of CAPABILITY_CATEGORIES) {
    const matches = matchingNames(names, category).slice(0, 12);
    if (matches.length > 0) {
      lines.push(`- ${category.label}: ${category.purpose}. Tools: ${matches.join(", ")}.`);
    }
  }
  const connectorGroups = connectorToolGroups(names);
  if (connectorGroups.length > 0) {
    lines.push(connectorToolLine(connectorGroups));
  }
  lines.push(taskTreeCoreInventoryLine(omegaTaskTreeCoreInventory(names)));
  lines.push(statusOrganInventoryLine(omegaStatusOrganInventory(names)));
  lines.push(taskDistributionInventoryLine(omegaTaskDistributionInventory(names)));
  lines.push(`- total tools visible to planner: ${names.length}.`);
  return textStart(lines.join("\n"), PLANNING_SNAPSHOT_MAX_CHARS);
}

function statusOrganInventoryLine(inventory: OmegaStatusOrganInventory): string {
  const missing = new Set(inventory.missingStatusOrgans);
  const present = inventory.requiredStatusOrgans.filter((name) => !missing.has(name));
  return `- full-stack status organ inventory present ${formatStatusOrganList(present)}; missing ${formatStatusOrganList(inventory.missingStatusOrgans)}.`;
}

function formatStatusOrganList(names: readonly string[]): string {
  return names.length > 0 ? names.join(", ") : "none";
}

function taskTreeCoreInventoryLine(inventory: OmegaTaskTreeCoreInventory): string {
  return `- task-tree core inventory ready ${yesNoUnknown(inventory.coreReady)}; core ${formatStatusOrganList(inventory.coreTools)}; missing ${formatStatusOrganList(inventory.missingCoreTools)}; entrypoints ${formatStatusOrganList(inventory.organismEntrypoints)}.`;
}

function taskDistributionInventoryLine(inventory: OmegaTaskDistributionInventory): string {
  return [
    `- three-lane distribution inventory background ${yesNoUnknown(inventory.background.available)}`,
    `society ${yesNoUnknown(inventory.society.available)}`,
    `direct ${yesNoUnknown(inventory.direct.available)}`,
    `fixed society ${yesNoUnknown(inventory.society.fixedAvailable)}`,
    `elastic society ${yesNoUnknown(inventory.society.elasticAvailable)}`,
    `tools ${formatStatusOrganList(inventory.distributionTools)}.`,
  ].join("; ");
}

function connectorToolGroups(names: readonly string[]): readonly ConnectorToolGroup[] {
  const browserDriverTools = new Set(BROWSER_DRIVER_TOOLS);
  const byConnector = new Map<string, string[]>();
  for (const name of names) {
    if (browserDriverTools.has(name)) {
      continue;
    }
    const connectorId = connectorIdForToolName(name);
    if (connectorId === undefined) {
      continue;
    }
    const current = byConnector.get(connectorId) ?? [];
    current.push(name);
    byConnector.set(connectorId, current);
  }
  return [...byConnector.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([connectorId, tools]) => ({ connectorId, tools: tools.sort() }));
}

function connectorToolLine(groups: readonly ConnectorToolGroup[]): string {
  const formatted = groups
    .slice(0, 8)
    .map((group) => `${group.connectorId} (${group.tools.slice(0, 3).join(", ")})`)
    .join("; ");
  const hidden = groups.length > 8 ? `; +${groups.length - 8} more connector(s)` : "";
  return `- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: ${formatted}${hidden}.`;
}

export function workflowOrganismPlanningSnapshot(input: {
  readonly tools: readonly NamedToolLike[] | undefined;
  readonly messages: readonly Message[];
}): string | undefined {
  const capabilitySnapshot = workflowOrganismEnvironmentSnapshot(input.tools);
  const auditSnapshot = workflowOrganismStatusAuditSnapshot(input.messages);
  if (auditSnapshot !== undefined && capabilitySnapshot !== undefined) {
    const separator = "\n";
    const capabilityBudget = Math.max(0, PLANNING_SNAPSHOT_MAX_CHARS - auditSnapshot.length - separator.length);
    return textStart(`${textStart(capabilitySnapshot, capabilityBudget)}${separator}${auditSnapshot}`, PLANNING_SNAPSHOT_MAX_CHARS);
  }
  return capabilitySnapshot ?? auditSnapshot;
}

export function workflowOrganismStatusAuditSnapshot(messages: readonly Message[]): string | undefined {
  const content = latestOrganismStatusToolContent(messages);
  if (content === undefined) {
    return undefined;
  }
  const organism = jsonObjectField(content, "organism");
  const browser = jsonObjectField(jsonObjectField(content, "capabilities"), "browser");
  const connectors = connectorStatusObject(content);
  const missingStatusOrgans = stringArrayField(organism, "missingStatusOrgans");
  const missingCoreTools = stringArrayField(organism, "missingCoreTools");
  const browserDriverReady = booleanField(browser, "available");
  const missingBrowserTools = stringArrayField(browser, "missingTools");
  const connectorConfigured = numberField(connectors, "configured");
  const connectorTotal = numberField(connectors, "total");
  const connectorMissingIds = stringArrayField(connectors, "missingIds");
  const connectorMessaging = jsonObjectField(connectors, "messaging");
  const connectorMessagingConfigured = numberField(connectorMessaging, "configured");
  const connectorMessagingTotal = numberField(connectorMessaging, "total");
  const latestWorkflowOrganismEvidence = latestWorkflowOrganismEvidenceLine(content);
  const nextActions = stringArrayField(content, "nextActions");
  const lines = [
    "Latest organism_status preflight audit for this organism turn:",
    `- full capability visible: ${yesNoUnknown(booleanField(organism, "fullCapabilityVisible"))}.`,
    `- task-tree core ready: ${yesNoUnknown(booleanField(organism, "taskTreeCoreReady"))}.`,
    `- status organs ready: ${yesNoUnknown(booleanField(organism, "statusOrgansReady"))}${missingStatusOrgans.length > 0 ? `; missing: ${missingStatusOrgans.join(", ")}` : ""}.`,
    `- three-lane tools ready: ${yesNoUnknown(booleanField(organism, "threeLaneToolsReady"))}.`,
    ...(browserDriverReady !== undefined || missingBrowserTools.length > 0
      ? [`- browser driver ready: ${yesNoUnknown(browserDriverReady)}${missingBrowserTools.length > 0 ? `; missing: ${missingBrowserTools.join(", ")}` : ""}.`]
      : []),
    ...(connectorConfigured !== undefined || connectorTotal !== undefined || connectorMissingIds.length > 0
      ? [
        connectorCatalogLine({
          configured: connectorConfigured,
          total: connectorTotal,
          missingIds: connectorMissingIds,
          messagingConfigured: connectorMessagingConfigured,
          messagingTotal: connectorMessagingTotal,
        }),
      ]
      : []),
    ...(latestWorkflowOrganismEvidence !== undefined ? [latestWorkflowOrganismEvidence] : []),
    ...(nextActions.length > 0 ? [`- organism_status next actions: ${formatPreflightNextActions(nextActions)}`] : []),
    ...(missingCoreTools.length > 0 ? [`- missing task-tree core tools: ${missingCoreTools.join(", ")}.`] : []),
    "- Treat missing or false audit fields as planning constraints, not as ready capabilities.",
  ];
  return lines.join("\n");
}

function formatPreflightNextActions(actions: readonly string[]): string {
  return actions
    .slice(0, 4)
    .map((action) => textStart(action.replace(/\s+/gu, " ").trim(), 240))
    .filter((action) => action.length > 0)
    .join(" || ");
}

function latestWorkflowOrganismEvidenceLine(content: JsonObject): string | undefined {
  const evidence = jsonObjectField(jsonObjectField(content, "evidence"), "organismEvidence");
  if (Object.keys(evidence).length === 0) {
    return undefined;
  }
  const parts = workflowOrganismEvidenceParts(evidence);
  if (parts.length === 0) {
    return undefined;
  }
  return `- latest workflow organism evidence: ${parts.join("; ")}.`;
}

function workflowOrganismEvidenceParts(evidence: JsonObject): readonly string[] {
  const summary = stringField(evidence, "summary");
  const fullOrganismEvidence = booleanField(evidence, "fullOrganismEvidence");
  const connectorAppNodeCount = numberField(evidence, "connectorAppNodeCount");
  const connectorApps = stringArrayField(evidence, "connectorApps");
  const parts = [
    ...(summary !== undefined ? [summary] : fallbackWorkflowOrganismEvidenceParts(evidence)),
    ...(summary === undefined && connectorApps.length > 0 ? [`connector apps ${connectorApps.join(",")}`] : []),
    ...(summary === undefined && connectorApps.length === 0 && connectorAppNodeCount !== undefined && connectorAppNodeCount > 0
      ? [`connector apps mapped ${connectorAppNodeCount}`]
      : []),
    ...(fullOrganismEvidence !== undefined ? [`full organism evidence ${yesNoUnknown(fullOrganismEvidence)}`] : []),
  ];
  return dedupe(parts);
}

function fallbackWorkflowOrganismEvidenceParts(evidence: JsonObject): readonly string[] {
  return [
    stringField(evidence, "lanes") !== undefined ? `lanes ${stringField(evidence, "lanes")}` : undefined,
    stringField(evidence, "organs") !== undefined ? `organs ${stringField(evidence, "organs")}` : undefined,
    booleanField(evidence, "controlPlane") !== undefined ? `control plane ${yesNoUnknown(booleanField(evidence, "controlPlane"))}` : undefined,
    booleanField(evidence, "societyEvidence") !== undefined ? `society evidence ${yesNoUnknown(booleanField(evidence, "societyEvidence"))}` : undefined,
  ].filter((part): part is string => part !== undefined);
}

function connectorCatalogLine(input: {
  readonly configured: number | undefined;
  readonly total: number | undefined;
  readonly missingIds: readonly string[];
  readonly messagingConfigured: number | undefined;
  readonly messagingTotal: number | undefined;
}): string {
  const messagingSuffix = input.messagingConfigured !== undefined || input.messagingTotal !== undefined
    ? `; messaging: ${formatKnownCount(input.messagingConfigured)}/${formatKnownCount(input.messagingTotal)}`
    : "";
  const missingSuffix = input.missingIds.length > 0
    ? `; missing: ${input.missingIds.slice(0, 8).join(", ")}`
    : "";
  return `- connector catalog configured: ${formatKnownCount(input.configured)}/${formatKnownCount(input.total)}${messagingSuffix}${missingSuffix}.`;
}

function connectorStatusObject(content: JsonObject): JsonObject {
  const direct = jsonObjectField(content, "connectors");
  if (Object.keys(direct).length > 0) {
    return direct;
  }
  return jsonObjectField(jsonObjectField(content, "capabilities"), "connectors");
}

function formatKnownCount(value: number | undefined): string {
  return value === undefined ? "unknown" : String(value);
}

function latestOrganismStatusToolContent(messages: readonly Message[]): JsonObject | undefined {
  for (const message of [...messages].reverse()) {
    if (message.role !== "tool" || message.name !== "organism_status") {
      continue;
    }
    const content = jsonObjectFromContent(message.content);
    if (content !== undefined) {
      return content;
    }
  }
  return undefined;
}

function jsonObjectFromContent(content: unknown): JsonObject | undefined {
  if (isJsonObject(content)) {
    return content;
  }
  const text = contentText(content);
  if (text === undefined) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) {
      return undefined;
    }
    try {
      const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
      return isJsonObject(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
}

function contentText(content: unknown): string | undefined {
  if (typeof content === "string") {
    const trimmed = content.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(content)) {
    const text = (content as readonly ContentPart[])
      .map((part) => part.type === "text" ? part.text : "")
      .join("\n")
      .trim();
    return text.length > 0 ? text : undefined;
  }
  return undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function jsonObjectField(value: JsonObject, key: string): JsonObject {
  const field = value[key];
  return isJsonObject(field) ? field : {};
}

function booleanField(value: JsonObject, key: string): boolean | undefined {
  const field = value[key];
  return typeof field === "boolean" ? field : undefined;
}

function numberField(value: JsonObject, key: string): number | undefined {
  const field = value[key];
  return typeof field === "number" && Number.isFinite(field) ? field : undefined;
}

function stringField(value: JsonObject, key: string): string | undefined {
  const field = value[key];
  if (typeof field !== "string") {
    return undefined;
  }
  const trimmed = field.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function stringArrayField(value: JsonObject, key: string): readonly string[] {
  const field = value[key];
  if (!Array.isArray(field)) {
    return [];
  }
  return field
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim());
}

function yesNoUnknown(value: boolean | undefined): "yes" | "no" | "unknown" {
  if (value === true) {
    return "yes";
  }
  if (value === false) {
    return "no";
  }
  return "unknown";
}

function dedupe(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}
import { textStart } from "../society/text-start.js";
