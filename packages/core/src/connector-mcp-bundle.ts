/**
 * @module connector-mcp-bundle
 *
 * One-line governed MCP bundle over multiple Omega connectors (`createConnectorMcpBundle`).
 *
 * Composes {@link createMcpToolServer} (zero protocol reimplementation) so any set of native or
 * custom connector tool groups can be scoped with per-connector `allowTools`/`denyTools`,
 * namespaced to prevent cross-connector collisions, gated fail-closed behind `approveTool`, and
 * exposed either directly (`mode: "direct"`) or behind compact `search_tools` / `describe_tool` /
 * `call_tool` meta-tools (`mode: "search"`) so agents stay within small context budgets across
 * hundreds of connector actions.
 */
import type { MemoryStore } from "@omega/memory/stores"; import { omegaVersion } from "./omega-version.js";
import { restrictingField } from "./declared-field.js";
import { createMcpToolServer, type McpToolServer, type McpToolServerOptions } from "./mcp-server.js";
import { runNestedToolCall } from "./nested-tool-call.js";
import { ownCopy, ownField, regExpReplace, regExpTest } from "./own-fields.js";
import type { ToolApprovalHandler } from "./runtime.js";
import { searchTools as rankTools, type SearchableTool } from "./tool-search.js";
import type {
  JsonObject,
  JsonValue,
  Sandbox,
  ToolAnnotations,
  ToolDefinition,
  ToolRiskLevel
} from "./types.js";

/** How a connector MCP bundle exposes tools on `tools/list`. */
export type ConnectorMcpBundleMode = "direct" | "search";

/** One connector's tools and per-connector scoping policy inside {@link createConnectorMcpBundle}. */
export interface ConnectorMcpGroup {
  /** Stable connector identifier (for example `"slack"`, `"github"`, or `"jira"`). Must be unique in a bundle. */
  readonly id: string;
  /** Tool definitions belonging to this connector (for example from `createSlackTools(...)`). */
  readonly tools: readonly ToolDefinition[];
  /**
   * Optional allowlist of tool names (raw connector names or resolved namespaced names).
   * When provided, only listed tools from this connector are admitted. An empty array admits none.
   */
  readonly allowTools?: readonly string[];
  /**
   * Optional denylist of tool names (raw connector names or resolved namespaced names).
   * Always takes precedence over `allowTools`. Denied tools are omitted from `tools`, `tools/list`,
   * `search_tools`, `describe_tool`, and refused on `call_tool`.
   */
  readonly denyTools?: readonly string[];
  /**
   * When `true`, every tool in this connector not explicitly marked strictly read-only
   * (`annotations.readOnly === true` and not destructive) is marked as requiring approval.
   */
  readonly requireApprovalForWrite?: boolean;
}

/** Optional MCP server identity advertised in `initialize`. */
export interface ConnectorMcpServerInfo {
  /** Server name reported to MCP clients. @default "omega-connectors" */
  readonly name: string;
  /** Server version reported to MCP clients. @default this Omega release */
  readonly version?: string;
}

/** Options for {@link createConnectorMcpBundle}. */
export interface ConnectorMcpBundleOptions {
  /** Connector tool groups to bundle into one governed MCP server. */
  readonly connectors: readonly ConnectorMcpGroup[];
  /**
   * `"direct"` exposes every admitted connector tool directly on `tools/list`.
   * `"search"` exposes only `search_tools`, `describe_tool`, and `call_tool` meta-tools over the scoped bundle.
   *
   * @default "direct"
   */
  readonly mode?: ConnectorMcpBundleMode;
  /**
   * Approval handler enforced fail-closed for high-risk, destructive, or write-guarded tools in both
   * `"direct"` mode and `"search"` mode (`call_tool`). Without it, such tools cannot execute.
   */
  readonly approveTool?: ToolApprovalHandler;
  /**
   * Prefix tool names with `<connectorId>__` to prevent collisions across connectors.
   *
   * @default true
   */
  readonly namespace?: boolean;
  /**
   * Bundle-level default for `requireApprovalForWrite`; a connector group's own setting overrides this.
   *
   * @default false
   */
  readonly requireApprovalForWrite?: boolean;
  /** MCP server identity reported during `initialize`. */
  readonly serverInfo?: ConnectorMcpServerInfo;
  /** Optional MCP `initialize` instructions sent to clients. */
  readonly instructions?: string;
  /** Lowest tool risk requiring approval for tools using `on-risk` or default approval policy. @default "high" */
  readonly approvalRiskThreshold?: ToolRiskLevel;
  /** Policy for tools without annotations (`"allow"` or `"ask"`). @default "allow" */
  readonly unannotatedTools?: "allow" | "ask";
  /** Maximum milliseconds a tool call may run before timing out. */
  readonly toolTimeoutMs?: number;
  /** Server-side hook for unexpected internal errors. */
  readonly onInternalError?: (error: unknown) => void;
  /** Optional sandbox passed to served tools. */
  readonly sandbox?: Sandbox;
  /** Optional memory store passed to served tools. */
  readonly memory?: MemoryStore;
}

/** One search match returned by {@link ConnectorMcpBundle.searchTools} or the `search_tools` meta-tool. */
export interface ConnectorMcpToolSearchMatch {
  readonly name: string;
  readonly connectorId: string;
  readonly originalName: string;
  readonly description: string;
  readonly score: number;
  readonly requiresApproval: boolean;
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly risk?: ToolRiskLevel;
}

/** Scoping counts for one connector group in a bundle. */
export interface ConnectorMcpGroupStats {
  readonly id: string;
  readonly inputToolCount: number;
  readonly allowedToolCount: number;
  readonly deniedToolCount: number;
  readonly filteredOutToolCount: number;
  readonly approvalRequiredToolCount: number;
}

/** Summary counts for a {@link ConnectorMcpBundle}. */
export interface ConnectorMcpBundleStats {
  readonly mode: ConnectorMcpBundleMode;
  readonly connectorCount: number;
  readonly inputToolCount: number;
  readonly allowedToolCount: number;
  readonly deniedToolCount: number;
  readonly filteredOutToolCount: number;
  readonly approvalRequiredToolCount: number;
  readonly mcpServedToolCount: number;
  readonly connectors: readonly ConnectorMcpGroupStats[];
}

/** A governed multi-connector MCP bundle ready to mount on stdio or HTTP transports. */
export interface ConnectorMcpBundle {
  /** Real Omega MCP server (`createMcpToolServer`), ready for `serveMcpHttp` or `serveMcpStdio`. */
  readonly server: McpToolServer;
  /** Admitted, scoped, and optionally namespaced connector tools. */
  readonly tools: readonly ToolDefinition[];
  /** Search admitted connector tools by capability query (denied tools are never returned). */
  searchTools(query: string, limit?: number): readonly ConnectorMcpToolSearchMatch[];
  /** Ordered list of all admitted tool names in this bundle. */
  readonly allowedToolNames: readonly string[];
  /** Aggregate and per-connector scoping statistics. */
  readonly stats: ConnectorMcpBundleStats;
}

interface ScopedToolEntry {
  readonly name: string;
  readonly connectorId: string;
  readonly originalName: string;
  readonly tool: ToolDefinition;
  readonly requiresApproval: boolean;
  readonly approvalReasonText: string | undefined;
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly idempotent: boolean | undefined;
  readonly openWorld: boolean | undefined;
  readonly risk: ToolRiskLevel | undefined;
  readonly resultMedia: readonly string[] | undefined;
}

const RISK_RANK: Readonly<Record<ToolRiskLevel, number>> = Object.freeze({
  low: 0,
  medium: 1,
  high: 2,
  critical: 3
});
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
const INVALID_PREFIX_CHARS_RE = /[^A-Za-z0-9_-]+/g;
const EDGE_UNDERSCORES_RE = /^_+|_+$/g;
const SAFE_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeConnectorPrefix(id: string): string {
  const cleaned = regExpReplace(regExpReplace(id.trim(), INVALID_PREFIX_CHARS_RE, "_"), EDGE_UNDERSCORES_RE, "");
  if (cleaned === "" || !regExpTest(SAFE_PREFIX_RE, cleaned)) {
    throw new TypeError(`Connector id "${id}" must contain at least one letter or digit.`);
  }
  return cleaned;
}

function readStringArrayOption(value: unknown, label: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array of tool names.`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "") {
      throw new TypeError(`${label} entries must be non-empty strings.`);
    }
    out.push(item);
  }
  return out;
}

function readAnnotationsField<K extends keyof ToolAnnotations>(
  annotations: ToolAnnotations | undefined,
  key: K,
  toolName: string
): ToolAnnotations[K] | undefined {
  return annotations == null ? undefined : restrictingField(annotations, key, "The connector tool annotations", toolName);
}

function computeApprovalReason(
  tool: ToolDefinition,
  threshold: ToolRiskLevel,
  unannotatedTools: "allow" | "ask"
): string | undefined {
  const toolName = typeof ownField(tool, "name") === "string" ? (ownField(tool, "name") as string) : undefined;
  const annotations = restrictingField(tool, "annotations", "The connector tool definition", toolName);
  if (annotations == null) {
    return unannotatedTools === "ask" ? 'Tool has no annotations, and unannotatedTools is "ask".' : undefined;
  }
  const policy = restrictingField(annotations, "approval", "The connector tool annotations", toolName);
  const mode = policy == null ? undefined : restrictingField(policy, "mode", "The connector tool approval policy", toolName);
  const reason = policy == null ? undefined : restrictingField(policy, "reason", "The connector tool approval policy", toolName);
  if (mode === "never") return undefined;
  if (mode === "always") return reason ?? "Tool policy requires approval for every call.";
  const risk = restrictingField(annotations, "risk", "The connector tool annotations", toolName);
  const risky = risk !== undefined && RISK_RANK[risk] >= RISK_RANK[threshold];
  if (mode === "on-risk" && risky) {
    return reason ?? `Tool risk is ${risk}; approval threshold is ${threshold}.`;
  }
  const destructive = restrictingField(annotations, "destructive", "The connector tool annotations", toolName);
  if (!policy && (destructive === true || risky)) {
    return destructive === true
      ? "Tool is marked destructive and requires approval."
      : `Tool risk is ${risk}; approval threshold is ${threshold}.`;
  }
  return undefined;
}

function enforceWriteApprovalAnnotations(
  rawAnnotations: ToolAnnotations | undefined,
  exposedName: string,
  rawName: string
): ToolAnnotations {
  const readOnly = readAnnotationsField(rawAnnotations, "readOnly", rawName);
  const destructive = readAnnotationsField(rawAnnotations, "destructive", rawName);
  const risk = readAnnotationsField(rawAnnotations, "risk", rawName);
  const policy = readAnnotationsField(rawAnnotations, "approval", rawName);
  const policyMode = policy == null ? undefined : restrictingField(policy, "mode", "The connector tool approval policy", rawName);
  const policyReason = policy == null ? undefined : restrictingField(policy, "reason", "The connector tool approval policy", rawName);

  const baseCopy: Record<string, unknown> = rawAnnotations == null ? {} : { ...ownCopy(rawAnnotations) };
  if (readOnly === true && destructive !== true && policyMode !== "always") {
    return { ...(baseCopy as ToolAnnotations), readOnly: true };
  }
  const elevatedRisk: ToolRiskLevel = risk === "critical" ? "critical" : "high";
  return {
    ...(baseCopy as ToolAnnotations),
    readOnly: false,
    destructive: true,
    risk: elevatedRisk,
    approval: {
      mode: "always",
      reason: typeof policyReason === "string" && policyReason.trim() !== ""
        ? policyReason
        : `Write tool ${exposedName} requires approval.`
    }
  };
}

function cloneScopedTool(
  tool: ToolDefinition,
  exposedName: string,
  rawName: string,
  requireApprovalForWrite: boolean
): ToolDefinition {
  const description = ownField(tool, "description");
  const inputSchema = ownField(tool, "inputSchema");
  const execute = ownField(tool, "execute");
  if (typeof description !== "string") {
    throw new TypeError(`Connector tool "${rawName}" must declare a string description.`);
  }
  if (!isPlainRecord(inputSchema)) {
    throw new TypeError(`Connector tool "${rawName}" must declare an object inputSchema.`);
  }
  if (typeof execute !== "function") {
    throw new TypeError(`Connector tool "${rawName}" must declare an execute function.`);
  }
  const rawAnnotations = restrictingField(tool, "annotations", "The connector tool definition", rawName);
  const annotations = requireApprovalForWrite
    ? enforceWriteApprovalAnnotations(rawAnnotations, exposedName, rawName)
    : rawAnnotations !== undefined
      ? ({ ...ownCopy(rawAnnotations) } as ToolAnnotations)
      : undefined;

  return {
    name: exposedName,
    description,
    inputSchema: inputSchema as JsonObject,
    ...(annotations !== undefined ? { annotations } : {}),
    execute: (input, context) => execute.call(tool, input, context)
  };
}

function toSearchMatch(entry: ScopedToolEntry, score: number): ConnectorMcpToolSearchMatch {
  return {
    name: entry.name,
    connectorId: entry.connectorId,
    originalName: entry.originalName,
    description: entry.tool.description,
    score,
    requiresApproval: entry.requiresApproval,
    readOnly: entry.readOnly,
    destructive: entry.destructive,
    ...(entry.risk !== undefined ? { risk: entry.risk } : {})
  };
}

function clampSearchLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_SEARCH_LIMIT;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_SEARCH_LIMIT;
  if (raw <= 0) return 0;
  return Math.min(MAX_SEARCH_LIMIT, Math.floor(raw));
}

function searchScopedEntries(
  entries: readonly ScopedToolEntry[],
  query: string,
  limit: number,
  connectorFilter?: string
): readonly ConnectorMcpToolSearchMatch[] {
  if (limit <= 0 || entries.length === 0) return [];
  const filtered = connectorFilter !== undefined
    ? entries.filter((entry) => entry.connectorId === connectorFilter)
    : entries;
  if (filtered.length === 0) return [];
  const trimmed = query.trim();
  if (trimmed === "") {
    if (connectorFilter === undefined) return [];
    return filtered.slice(0, limit).map((entry) => toSearchMatch(entry, 0));
  }
  const byName = new Map<string, ScopedToolEntry>();
  const searchable: SearchableTool[] = [];
  for (const entry of filtered) {
    byName.set(entry.name, entry);
    searchable.push({
      name: entry.name,
      description: `[${entry.connectorId}] ${entry.originalName} ${entry.tool.description}`,
      inputSchema: entry.tool.inputSchema
    });
  }
  const ranked = rankTools(searchable, trimmed, { limit });
  const matches: ConnectorMcpToolSearchMatch[] = [];
  for (const hit of ranked) {
    const entry = byName.get(hit.name);
    if (entry !== undefined) matches.push(toSearchMatch(entry, hit.score));
  }
  return matches;
}

function createSearchModeMetaTools(
  entries: readonly ScopedToolEntry[],
  scopedByName: ReadonlyMap<string, ScopedToolEntry>,
  hasApprover: boolean
): ToolDefinition[] {
  const searchMetaTool: ToolDefinition = {
    name: "search_tools",
    description:
      "Search available connector tools in this bundle by capability query or connector id. " +
      "Call this first, then call describe_tool to inspect a tool's input schema before calling call_tool.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Free-text capability query to rank connector tools." },
        connector: { type: "string", description: "Optional connector id filter." },
        limit: { type: "integer", minimum: 1, maximum: MAX_SEARCH_LIMIT, description: `Max matches (1-${MAX_SEARCH_LIMIT}, default ${DEFAULT_SEARCH_LIMIT}).` }
      },
      additionalProperties: false
    },
    annotations: {
      title: "Search connector tools",
      readOnly: true,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never" }
    },
    execute(input): JsonObject {
      const rawQuery = ownField(input, "query");
      const rawConnector = ownField(input, "connector");
      const rawLimit = ownField(input, "limit");
      const query = typeof rawQuery === "string" ? rawQuery : "";
      const connector = typeof rawConnector === "string" && rawConnector.trim() !== "" ? rawConnector.trim() : undefined;
      const limit = clampSearchLimit(rawLimit);
      const matches = query.trim() === "" && connector === undefined
        ? entries.slice(0, limit).map((entry) => toSearchMatch(entry, 0))
        : searchScopedEntries(entries, query, limit, connector);
      return {
        query,
        ...(connector !== undefined ? { connector } : {}),
        count: matches.length,
        totalAvailable: entries.length,
        tools: matches.map((match) => {
          const matchRisk = ownField(match, "risk");
          return {
            name: match.name,
            connectorId: match.connectorId,
            originalName: match.originalName,
            description: match.description,
            score: match.score,
            requiresApproval: match.requiresApproval,
            readOnly: match.readOnly,
            destructive: match.destructive,
            ...(matchRisk !== undefined ? { risk: matchRisk } : {})
          };
        })
      };
    }
  };

  const describeMetaTool: ToolDefinition = {
    name: "describe_tool",
    description:
      "Return the full description, JSON inputSchema, and approval posture for one allowed connector tool in this bundle.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, description: "Exact tool name returned by search_tools." }
      },
      required: ["name"],
      additionalProperties: false
    },
    annotations: {
      title: "Describe connector tool",
      readOnly: true,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never" }
    },
    execute(input): JsonObject {
      const name = ownField(input, "name");
      if (typeof name !== "string" || name.trim() === "") {
        throw new Error("describe_tool requires a non-empty tool name.");
      }
      const entry = scopedByName.get(name);
      if (entry === undefined) {
        throw new Error(`Unknown or disallowed tool: ${name}`);
      }
      const schema = entry.tool.inputSchema;
      return {
        name: entry.name,
        connectorId: entry.connectorId,
        originalName: entry.originalName,
        description: entry.tool.description,
        inputSchema: ownField(schema, "type") === undefined ? { type: "object", ...schema } : schema,
        requiresApproval: entry.requiresApproval,
        approvalConfigured: hasApprover,
        annotations: {
          readOnly: entry.readOnly,
          destructive: entry.destructive,
          ...(entry.idempotent !== undefined ? { idempotent: entry.idempotent } : {}),
          ...(entry.openWorld !== undefined ? { openWorld: entry.openWorld } : {}),
          ...(entry.risk !== undefined ? { risk: entry.risk } : {})
        }
      };
    }
  };

  const callMetaTool: ToolDefinition = {
    name: "call_tool",
    description:
      "Execute one allowed connector tool in this bundle by exact name and arguments. " +
      "Schema validation and fail-closed approval rules are enforced on the target tool before execution.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, description: "Exact tool name returned by search_tools." },
        arguments: { type: "object", description: "Arguments object matching the target tool's inputSchema." }
      },
      required: ["name"],
      additionalProperties: false
    },
    // The dispatcher itself never bypasses target approval: target tools are checked fail-closed below
    // and through createMcpToolServer's nested tool call runner under the target tool's own name and policy.
    annotations: {
      title: "Call connector tool",
      readOnly: false,
      destructive: false,
      openWorld: true,
      risk: "low",
      approval: { mode: "never" }
    },
    async execute(input, context): Promise<JsonValue> {
      const name = ownField(input, "name");
      if (typeof name !== "string" || name.trim() === "") {
        throw new Error("call_tool requires a non-empty tool name.");
      }
      const rawArgs = ownField(input, "arguments");
      if (rawArgs !== undefined && !isPlainRecord(rawArgs)) {
        throw new Error("call_tool arguments must be a JSON object.");
      }
      const entry = scopedByName.get(name);
      if (entry === undefined) {
        throw new Error(`Unknown or disallowed tool: ${name}`);
      }
      if (entry.resultMedia !== undefined && entry.resultMedia.length > 0) {
        throw new Error(
          `Tool ${entry.name} is not served: Tool needs ${entry.resultMedia.join(", ")} results, which this server does not send.`
        );
      }
      // Fail-closed guard before nested dispatch so approval-requiring tools never execute without an approver.
      if (entry.requiresApproval && !hasApprover) {
        throw new Error(
          `Tool ${entry.name} needs approval (${entry.approvalReasonText ?? "approval required"}), ` +
            "and this bundle has no approveTool handler."
        );
      }
      const copiedArgs = rawArgs === undefined ? {} : { ...ownCopy(rawArgs) };
      if (!takesGivenCallId(entry.tool)) delete (copiedArgs as Record<string, unknown>).callId;
      const cleanArgs = copiedArgs as JsonObject;
      const outcome = await runNestedToolCall(context, entry.tool, cleanArgs, async () => {
        throw new Error(`Tool ${entry.name} can only run through an MCP server execution context.`);
      });
      if (!outcome.ok) {
        throw new Error(outcome.error);
      }
      return outcome.content;
    }
  };

  return [searchMetaTool, describeMetaTool, callMetaTool];
}

/**
 * Bundle multiple connector tool groups behind one governed Omega MCP server ({@link createMcpToolServer}).
 *
 * Supports `"direct"` mode (expose scoped connector tools directly) and `"search"` mode (expose compact
 * `search_tools`, `describe_tool`, and `call_tool` meta-tools over the scoped catalog), automatic
 * `<connectorId>__` namespacing, per-connector `allowTools`/`denyTools` filtering, and fail-closed
 * approval enforcement on destructive/high-risk/write tools across both modes.
 *
 * @throws TypeError when options or connector groups are malformed, or when connector ids are duplicated.
 * @throws Error when resolved tool names collide across connectors.
 */
export function createConnectorMcpBundle(options: ConnectorMcpBundleOptions): ConnectorMcpBundle {
  if (!isPlainRecord(options)) {
    throw new TypeError("createConnectorMcpBundle requires an options object.");
  }
  const connectors = ownField(options, "connectors");
  if (!Array.isArray(connectors)) {
    throw new TypeError("createConnectorMcpBundle: connectors must be an array.");
  }

  const rawMode = ownField(options, "mode");
  if (rawMode !== undefined && rawMode !== "direct" && rawMode !== "search") {
    throw new TypeError('createConnectorMcpBundle: mode must be "direct" or "search".');
  }
  const mode: ConnectorMcpBundleMode = rawMode ?? "direct";

  const rawNamespace = ownField(options, "namespace");
  if (rawNamespace !== undefined && typeof rawNamespace !== "boolean") {
    throw new TypeError("createConnectorMcpBundle: namespace must be a boolean.");
  }
  const namespace = rawNamespace ?? true;

  const bundleRequireWriteApproval = ownField(options, "requireApprovalForWrite");
  if (bundleRequireWriteApproval !== undefined && typeof bundleRequireWriteApproval !== "boolean") {
    throw new TypeError("createConnectorMcpBundle: requireApprovalForWrite must be a boolean.");
  }

  const approver = ownField(options, "approveTool");
  if (approver !== undefined && typeof approver !== "function") {
    throw new TypeError("createConnectorMcpBundle: approveTool must be a function.");
  }
  const approvalRiskThreshold = restrictingField(options, "approvalRiskThreshold", "The connector MCP bundle options") ?? "high";
  const unannotatedTools = restrictingField(options, "unannotatedTools", "The connector MCP bundle options") ?? "allow";
  const serverInfo = ownField(options, "serverInfo");
  const serverName = isPlainRecord(serverInfo) && typeof ownField(serverInfo, "name") === "string" && (ownField(serverInfo, "name") as string).trim() !== ""
    ? (ownField(serverInfo, "name") as string)
    : "omega-connectors";
  const serverVersion = isPlainRecord(serverInfo) && typeof ownField(serverInfo, "version") === "string" && (ownField(serverInfo, "version") as string).trim() !== ""
    ? (ownField(serverInfo, "version") as string)
    : omegaVersion();

  const seenConnectorIds = new Set<string>();
  const scopedEntries: ScopedToolEntry[] = [];
  const scopedByName = new Map<string, ScopedToolEntry>();
  const groupStats: ConnectorMcpGroupStats[] = [];

  let totalInputTools = 0;
  let totalDeniedTools = 0;
  let totalFilteredOutTools = 0;
  let totalApprovalRequiredTools = 0;

  for (const group of connectors) {
    if (!isPlainRecord(group)) {
      throw new TypeError("createConnectorMcpBundle: each connector entry must be an object.");
    }
    const rawId = ownField(group, "id");
    if (typeof rawId !== "string" || rawId.trim() === "") {
      throw new TypeError("createConnectorMcpBundle: each connector requires a non-empty string id.");
    }
    const connectorId = rawId.trim();
    if (seenConnectorIds.has(connectorId)) {
      throw new TypeError(`Duplicate connector id in bundle: ${connectorId}`);
    }
    seenConnectorIds.add(connectorId);

    const groupTools = ownField(group, "tools");
    if (!Array.isArray(groupTools)) {
      throw new TypeError(`createConnectorMcpBundle: connector "${connectorId}" tools must be an array.`);
    }
    const allowList = readStringArrayOption(ownField(group, "allowTools"), `connector "${connectorId}" allowTools`);
    const denyList = readStringArrayOption(ownField(group, "denyTools"), `connector "${connectorId}" denyTools`);
    const groupRequireWriteApproval = ownField(group, "requireApprovalForWrite");
    if (groupRequireWriteApproval !== undefined && typeof groupRequireWriteApproval !== "boolean") {
      throw new TypeError(`createConnectorMcpBundle: connector "${connectorId}" requireApprovalForWrite must be a boolean.`);
    }
    const enforceWriteApproval = groupRequireWriteApproval ?? bundleRequireWriteApproval ?? false;
    const allowSet = allowList !== undefined ? new Set(allowList) : undefined;
    const denySet = new Set(denyList ?? []);
    const prefix = namespace ? normalizeConnectorPrefix(connectorId) : undefined;

    let groupAllowed = 0;
    let groupDenied = 0;
    let groupFilteredOut = 0;
    let groupApprovalRequired = 0;

    for (const rawTool of groupTools) {
      if (!isPlainRecord(rawTool)) {
        throw new TypeError(`createConnectorMcpBundle: connector "${connectorId}" contains a non-object tool.`);
      }
      const rawName = ownField(rawTool, "name");
      if (typeof rawName !== "string" || rawName.trim() === "") {
        throw new TypeError(`createConnectorMcpBundle: connector "${connectorId}" contains a tool with no name.`);
      }
      totalInputTools += 1;

      const exposedName = prefix !== undefined ? `${prefix}__${rawName}` : rawName;
      if (denySet.has(rawName) || denySet.has(exposedName)) {
        groupDenied += 1;
        totalDeniedTools += 1;
        continue;
      }
      if (allowSet !== undefined && !allowSet.has(rawName) && !allowSet.has(exposedName)) {
        groupFilteredOut += 1;
        totalFilteredOutTools += 1;
        continue;
      }
      if (scopedByName.has(exposedName)) {
        throw new Error(
          `Tool name collision in connector MCP bundle: "${exposedName}" is defined more than once. ` +
            "Enable namespace: true or use distinct connector ids and tool names."
        );
      }

      const wrapped = cloneScopedTool(rawTool as unknown as ToolDefinition, exposedName, rawName, enforceWriteApproval);
      const annotations = restrictingField(wrapped, "annotations", "The connector tool definition", exposedName);
      const reasonText = computeApprovalReason(wrapped, approvalRiskThreshold, unannotatedTools);
      const requiresApproval = reasonText !== undefined;
      if (requiresApproval) {
        groupApprovalRequired += 1;
        totalApprovalRequiredTools += 1;
      }

      const readOnly = readAnnotationsField(annotations, "readOnly", exposedName) === true;
      const destructive = readAnnotationsField(annotations, "destructive", exposedName) === true;
      const idempotent = readAnnotationsField(annotations, "idempotent", exposedName);
      const openWorld = readAnnotationsField(annotations, "openWorld", exposedName);
      const risk = readAnnotationsField(annotations, "risk", exposedName);
      const resultMedia = readAnnotationsField(annotations, "resultMedia", exposedName);

      const entry: ScopedToolEntry = {
        name: exposedName,
        connectorId,
        originalName: rawName,
        tool: wrapped,
        requiresApproval,
        approvalReasonText: reasonText,
        readOnly,
        destructive,
        idempotent,
        openWorld,
        risk,
        resultMedia
      };
      scopedEntries.push(entry);
      scopedByName.set(exposedName, entry);
      groupAllowed += 1;
    }

    groupStats.push(Object.freeze({
      id: connectorId,
      inputToolCount: groupTools.length,
      allowedToolCount: groupAllowed,
      deniedToolCount: groupDenied,
      filteredOutToolCount: groupFilteredOut,
      approvalRequiredToolCount: groupApprovalRequired
    }));
  }

  const scopedTools = Object.freeze(scopedEntries.map((entry) => entry.tool));
  const allowedToolNames = Object.freeze(scopedEntries.map((entry) => entry.name));

  const serverTools: readonly ToolDefinition[] = mode === "search"
    ? createSearchModeMetaTools(scopedEntries, scopedByName, approver !== undefined)
    : scopedTools;

  const instructions = ownField(options, "instructions");
  const toolTimeoutMs = ownField(options, "toolTimeoutMs");
  const onInternalError = ownField(options, "onInternalError");
  const sandbox = ownField(options, "sandbox");
  const memory = ownField(options, "memory");

  // Build serverOptions on a null-prototype object so an inherited Object.prototype.approveTool
  // (or other option) can never leak into createMcpToolServer or its nested-call runner.
  const serverOptions = Object.assign(Object.create(null) as Record<string, unknown>, {
    tools: serverTools,
    name: serverName,
    version: serverVersion,
    approvalRiskThreshold,
    unannotatedTools,
    ...(approver !== undefined ? { approveTool: approver } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
    ...(toolTimeoutMs !== undefined ? { toolTimeoutMs } : {}),
    ...(onInternalError !== undefined ? { onInternalError } : {}),
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...(memory !== undefined ? { memory } : {})
  }) as McpToolServerOptions;

  const server = createMcpToolServer(serverOptions);

  const stats: ConnectorMcpBundleStats = Object.freeze({
    mode,
    connectorCount: groupStats.length,
    inputToolCount: totalInputTools,
    allowedToolCount: scopedEntries.length,
    deniedToolCount: totalDeniedTools,
    filteredOutToolCount: totalFilteredOutTools,
    approvalRequiredToolCount: totalApprovalRequiredTools,
    mcpServedToolCount: server.tools.length,
    connectors: Object.freeze(groupStats)
  });

  return {
    server,
    tools: scopedTools,
    allowedToolNames,
    stats,
    searchTools(query: string, limit = DEFAULT_SEARCH_LIMIT): readonly ConnectorMcpToolSearchMatch[] {
      return searchScopedEntries(scopedEntries, typeof query === "string" ? query : "", clampSearchLimit(limit));
    }
  };
}

import { takesGivenCallId } from "./given-call-id.js";
