export type CapabilityKind =
  | "browser"
  | "web_search"
  | "structured_memory"
  | "region_lease"
  | "skill"
  | "mcp"
  | "tool_forge";

export interface InstalledSkillDescriptor {
  readonly id: string;
  readonly name: string;
  readonly keywords?: readonly string[];
  readonly active?: boolean;
}

export interface CapabilityRegistrySnapshot {
  readonly activeTools: readonly string[];
  readonly availableAdapters?: readonly string[];
  readonly installedSkills?: readonly InstalledSkillDescriptor[];
  readonly registeredMcpServers?: readonly string[];
  readonly toolForgeEnabled?: boolean;
}

export interface DetectedCapability {
  readonly kind: CapabilityKind;
  readonly target: string;
  readonly reason: string;
  readonly alreadyActive: boolean;
}

export interface ProvisioningAction {
  readonly kind: CapabilityKind;
  readonly target: string;
  readonly actionType: "enable_adapter" | "load_skill" | "connect_mcp" | "forge_tool";
  readonly reason: string;
  readonly requiresApproval: boolean;
}

export interface AutoCapabilityPlan {
  readonly request: string;
  readonly detected: readonly DetectedCapability[];
  readonly actions: readonly ProvisioningAction[];
  readonly summary: string;
}

interface BuiltinRule {
  readonly kind: Exclude<CapabilityKind, "skill" | "mcp" | "tool_forge">;
  readonly target: string;
  readonly activeToolHints: readonly string[];
  readonly pattern: RegExp;
  readonly reason: string;
}

const BUILTIN_RULES: readonly BuiltinRule[] = [
  {
    kind: "browser",
    target: "browser",
    activeToolHints: ["browser", "playwright", "page_navigate", "browser_navigate"],
    pattern: /\b(browser|webpage|web page|screenshot|click|fill form|login flow|dom|open url|render page)\b/i,
    reason: "Request requires interactive browser automation",
  },
  {
    kind: "web_search",
    target: "web_search",
    activeToolHints: ["web_search", "web_fetch", "search_web", "fetch_url"],
    pattern: /(\b(search the web|web search|look up online|fetch url|latest docs|current release|research online)\b|https?:\/\/)/i,
    reason: "Request requires live web search or URL retrieval",
  },
  {
    kind: "structured_memory",
    target: "structured_memory",
    activeToolHints: ["memory_query", "structured_memory", "recall_memory", "memory_search"],
    pattern: /\b(remember|recall|previous session|past conversation|memory|timeline|history across)\b/i,
    reason: "Request requires structured session or long-term memory retrieval",
  },
  {
    kind: "region_lease",
    target: "region_lease",
    activeToolHints: ["region_lease", "file_lease", "acquire_lease"],
    pattern: /\b(parallel edit|multiple agents|multi-agent|concurrent refactor|file lock|coordinate edits)\b/i,
    reason: "Request involves concurrent multi-agent file edits requiring region leases",
  },
];

const SYNTHESIS_HINT_PATTERN = /\b(custom tool|new tool|synthesize tool|build a tool|create a connector|custom integration)\b/i;

function normalizeToken(value: string): string {
  return value.trim().toLowerCase();
}

function hasActiveHint(activeTools: readonly string[], hints: readonly string[]): boolean {
  const normalizedActive = new Set(activeTools.map(normalizeToken));
  return hints.some((hint) => {
    const target = normalizeToken(hint);
    for (const tool of normalizedActive) {
      if (tool === target || tool.includes(target)) return true;
    }
    return false;
  });
}

export class AutoCapabilityResolver {
  resolve(request: string, registry: CapabilityRegistrySnapshot): AutoCapabilityPlan {
    const trimmed = request.trim();
    const detected: DetectedCapability[] = [];
    const actions: ProvisioningAction[] = [];
    const lowerRequest = trimmed.toLowerCase();
    const adapters = new Set((registry.availableAdapters ?? []).map(normalizeToken));

    for (const rule of BUILTIN_RULES) {
      if (!rule.pattern.test(trimmed)) continue;
      const alreadyActive = hasActiveHint(registry.activeTools, rule.activeToolHints);
      detected.push({
        kind: rule.kind,
        target: rule.target,
        reason: rule.reason,
        alreadyActive,
      });
      if (!alreadyActive) {
        if (adapters.size === 0 || adapters.has(rule.target)) {
          actions.push({
            kind: rule.kind,
            target: rule.target,
            actionType: "enable_adapter",
            reason: rule.reason,
            requiresApproval: rule.kind === "browser",
          });
        } else if (registry.toolForgeEnabled) {
          actions.push({
            kind: "tool_forge",
            target: `forge:${rule.target}`,
            actionType: "forge_tool",
            reason: `Adapter '${rule.target}' unavailable; synthesize bounded tool`,
            requiresApproval: true,
          });
        }
      }
    }

    for (const skill of registry.installedSkills ?? []) {
      const tokens = [skill.id, skill.name, ...(skill.keywords ?? [])]
        .map(normalizeToken)
        .filter((token) => token.length >= 3);
      const matched = tokens.some((token) => lowerRequest.includes(token));
      if (!matched) continue;
      const alreadyActive = Boolean(skill.active) || hasActiveHint(registry.activeTools, [skill.id, skill.name]);
      detected.push({
        kind: "skill",
        target: skill.id,
        reason: `Matches installed skill '${skill.name}'`,
        alreadyActive,
      });
      if (!alreadyActive) {
        actions.push({
          kind: "skill",
          target: skill.id,
          actionType: "load_skill",
          reason: `Load installed skill '${skill.name}'`,
          requiresApproval: false,
        });
      }
    }

    for (const server of registry.registeredMcpServers ?? []) {
      const token = normalizeToken(server);
      if (token.length < 2 || !lowerRequest.includes(token)) continue;
      const alreadyActive = hasActiveHint(registry.activeTools, [`mcp:${token}`, token]);
      detected.push({
        kind: "mcp",
        target: server,
        reason: `Matches registered MCP server '${server}'`,
        alreadyActive,
      });
      if (!alreadyActive) {
        actions.push({
          kind: "mcp",
          target: server,
          actionType: "connect_mcp",
          reason: `Connect registered MCP server '${server}'`,
          requiresApproval: false,
        });
      }
    }

    if (
      registry.toolForgeEnabled &&
      SYNTHESIS_HINT_PATTERN.test(trimmed) &&
      !actions.some((action) => action.actionType === "forge_tool")
    ) {
      detected.push({
        kind: "tool_forge",
        target: "tool_forge:on_demand",
        reason: "Request asks for an on-demand synthesized tool",
        alreadyActive: false,
      });
      actions.push({
        kind: "tool_forge",
        target: "tool_forge:on_demand",
        actionType: "forge_tool",
        reason: "Synthesize sandboxed tool via ToolForge",
        requiresApproval: true,
      });
    }

    const summary =
      actions.length === 0
        ? "All required capabilities are already active."
        : `Planned ${actions.length} capability activation(s): ${actions.map((a) => a.target).join(", ")}`;

    return { request: trimmed, detected, actions, summary };
  }
}
