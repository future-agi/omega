/**
 * Demand-Driven Capability Acquisition & Self-Evolving Toolbelt Engine.
 *
 * Resolves any missing capability mid-task across a 5-tier cascade:
 *   - Tier 0 (`active_or_deferred`): match live/deferred tools already in `ToolRegistry`
 *   - Tier 1 (`provider_hot_attach`): hot-mount dormant first-party providers into `ToolRegistry`
 *   - Tier 2 (`ecosystem_discovery`): discover MCP/CLI/pack capabilities without bypassing approval/credential gates
 *   - Tier 3 (`runtime_tool_forge`): synthesize & test via `RuntimeToolForge` + optional empowerment delta verification
 *   - Tier 4 (`health_and_evolution`): acquisition telemetry ledger + health repair / evolution maintenance hooks
 */

import {
  type EmpowermentDelta,
  type OutcomeProbe,
  rewardForCapability,
} from "./capability-empowerment.js";
import type { ExecutePort } from "./executed-reality-gate.js";
import type { ToolForgeInput, ToolForgeResult } from "./runtime-tool-forge.js";
import type { ToolRegistry } from "./tools.js";
import type { JsonObject, JsonValue, ToolDefinition } from "./types.js";

/** Numeric tier in the 5-tier capability acquisition cascade. */
export type CapabilityAcquisitionTier = 0 | 1 | 2 | 3 | 4;

/** Canonical name for each tier in the capability acquisition cascade. */
export type CapabilityAcquisitionTierName =
  | "active_or_deferred"
  | "provider_hot_attach"
  | "ecosystem_discovery"
  | "runtime_tool_forge"
  | "health_and_evolution";

/** Executable probe plan used to verify positive empowerment delta before adopting a forged tool. */
export interface CapabilityProbePlan {
  readonly probes: readonly OutcomeProbe[];
  readonly executeWithout: ExecutePort;
  readonly executeWith: ExecutePort;
  readonly trials?: number;
  readonly reliabilityThreshold?: number;
  readonly timeoutMs?: number;
}

/** Demand-driven request for a missing capability encountered mid-task. */
export interface CapabilityRequest {
  /** Short capability identifier or description (e.g. "browser_automation", "pdf_table_extract"). */
  readonly capability: string;
  /** Natural-language intent explaining what the agent is trying to accomplish. */
  readonly intent: string;
  /** Optional domain hint (e.g. "browser", "desktop", "audio", "robotics", "database"). */
  readonly domain?: string;
  /** Optional concrete target (e.g. "chromium", "postgres", "figma", "ros2"). */
  readonly target?: string;
  /** Optional turn number forwarded to `RuntimeToolForge`. */
  readonly turn?: number;
  /** Optional lower bound on cascade tier (default: 0). */
  readonly minTier?: CapabilityAcquisitionTier;
  /** Optional upper bound on cascade tier (default: 3). */
  readonly maxTier?: CapabilityAcquisitionTier;
  /** Optional empowerment verification plan applied on Tier 3 tool synthesis. */
  readonly probePlan?: CapabilityProbePlan;
  /** Optional extra metadata forwarded to providers and resolvers. */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Structured prerequisite bootstrap action returned when a Tier 1 runtime dependency is absent. */
export interface CapabilityBootstrapAction {
  readonly kind:
    | "install_binary"
    | "install_package"
    | "enable_permission"
    | "configure_runtime"
    | (string & {});
  readonly prerequisite: string;
  readonly description: string;
  readonly command?: string;
}

/** Outcome returned by `DormantProviderDescriptor.mount`. */
export interface DormantProviderMountResult {
  readonly mounted: boolean;
  readonly tools?: readonly ToolDefinition[];
  readonly bootstrapAction?: CapabilityBootstrapAction;
  readonly reason?: string;
}

/** Pluggable descriptor for a dormant first-party provider that can be hot-attached at Tier 1. */
export interface DormantProviderDescriptor {
  readonly id: string;
  readonly name: string;
  readonly domains: readonly string[];
  readonly keywords: readonly string[];
  readonly description: string;
  readonly mount: (ctx: {
    readonly request: CapabilityRequest;
    readonly registry: ToolRegistry;
  }) => Promise<DormantProviderMountResult>;
}

/** Structured approval or credential requirement preserved at Tier 2 (never bypassed). */
export interface CapabilityApprovalOrCredentialRequirement {
  readonly kind: "approval" | "credential" | "approval_and_credential";
  readonly sourceId: string;
  readonly summary: string;
  readonly envVars?: readonly string[];
  readonly scopes?: readonly string[];
}

/** Outcome returned by an `EcosystemCapabilityResolver` at Tier 2. */
export interface EcosystemDiscoveryResult {
  readonly found: boolean;
  readonly sourceId?: string;
  /** True only for zero-credential, read-only capabilities safe to hot-mount immediately. */
  readonly readOnly?: boolean;
  readonly tools?: readonly ToolDefinition[];
  readonly approvalOrCredentialNeeded?: CapabilityApprovalOrCredentialRequirement;
  readonly reason?: string;
}

/** Pluggable ecosystem resolver (MCP recipe, local CLI binary, capability pack) queried at Tier 2. */
export interface EcosystemCapabilityResolver {
  readonly id: string;
  readonly kind: "mcp" | "cli" | "capability_pack" | (string & {});
  readonly resolve: (ctx: {
    readonly request: CapabilityRequest;
    readonly registry: ToolRegistry;
  }) => Promise<EcosystemDiscoveryResult>;
}

/** Health pass summary returned by a `RuntimeToolForge`-compatible forge port. */
export interface CapabilityForgeHealthPassResult {
  readonly repaired: readonly string[];
  readonly retired: readonly string[];
  readonly skipped: readonly string[];
  readonly failed: readonly { readonly name: string; readonly reason: string }[];
}

/** Minimal structural interface satisfied by `RuntimeToolForge` for Tier 3 & Tier 4 integration. */
export interface CapabilityForgePort {
  readonly forge: (input: ToolForgeInput) => Promise<ToolForgeResult>;
  readonly getRegisteredTool: (name: string) => ToolDefinition | undefined;
  readonly runHealthPass?: () => Promise<CapabilityForgeHealthPassResult>;
  readonly unhealthyTools?: () => readonly { readonly name: string }[];
}

/** Single step trace recorded as the engine traverses tiers 0..3. */
export interface CapabilityCascadeStep {
  readonly tier: CapabilityAcquisitionTier;
  readonly tierName: CapabilityAcquisitionTierName;
  readonly status: "hit" | "miss" | "blocked" | "rejected" | "error";
  readonly detail?: string;
}

/** Structured result returned by `CapabilityAcquisitionEngine.acquire`. */
export interface CapabilityAcquisitionResult {
  readonly acquired: boolean;
  readonly tier: CapabilityAcquisitionTier;
  readonly tierName: CapabilityAcquisitionTierName;
  readonly matchedTools: readonly string[];
  readonly mountedTools: readonly string[];
  readonly latencyMs: number;
  readonly bootstrapAction?: CapabilityBootstrapAction;
  readonly approvalOrCredentialNeeded?: CapabilityApprovalOrCredentialRequirement;
  readonly empowermentDelta?: EmpowermentDelta;
  readonly hint?: string;
  readonly reason?: string;
  readonly trace: readonly CapabilityCascadeStep[];
}

/** Telemetry record stored in `CapabilityAcquisitionLedger`. */
export interface CapabilityLedgerEntry {
  readonly timestamp: number;
  readonly capability: string;
  readonly intent: string;
  readonly domain?: string;
  readonly target?: string;
  readonly acquired: boolean;
  readonly tier: CapabilityAcquisitionTier;
  readonly tierName: CapabilityAcquisitionTierName;
  readonly matchedTools: readonly string[];
  readonly mountedTools: readonly string[];
  readonly latencyMs: number;
  readonly empowermentDelta?: EmpowermentDelta;
  readonly reason?: string;
}

/** Result of Tier 4 health repair and evolutionary maintenance. */
export interface CapabilityEvolutionMaintenanceResult {
  readonly unhealthyBefore: readonly string[];
  readonly repaired: readonly string[];
  readonly retired: readonly string[];
  readonly skipped: readonly string[];
  readonly failed: readonly { readonly name: string; readonly reason: string }[];
  readonly totalAcquisitions: number;
  readonly successRate: number;
  readonly tierCounts: Readonly<Record<CapabilityAcquisitionTier, number>>;
}

/** Optional evolutionary trait publishing hook invoked at the end of Tier 4 maintenance. */
export type CapabilityEvolutionHook = (
  summary: CapabilityEvolutionMaintenanceResult,
) => Promise<void> | void;

/** Optional deferred tool searcher (e.g. from deferred tool catalog) checked at Tier 0. */
export type DeferredToolSearchFn = (query: string) => readonly ToolDefinition[];

/** Configuration options for `CapabilityAcquisitionEngine`. */
export interface CapabilityAcquisitionEngineOptions {
  /** Active `ToolRegistry` into which newly acquired tools are hot-registered mid-turn. */
  readonly registry: ToolRegistry;
  /** Optional deferred tool search function checked alongside active tools at Tier 0. */
  readonly searchDeferredTools?: DeferredToolSearchFn;
  /** Pluggable dormant first-party providers available for Tier 1 hot-attach. */
  readonly providers?: readonly DormantProviderDescriptor[];
  /** Pluggable ecosystem resolvers (MCP, CLI, capability packs) queried at Tier 2. */
  readonly resolvers?: readonly EcosystemCapabilityResolver[];
  /** Optional `RuntimeToolForge`-compatible forge for Tier 3 synthesis & Tier 4 health passes. */
  readonly forge?: CapabilityForgePort;
  /** Minimum lexical match score (0..1) required for a Tier 0 active/deferred tool hit (default: 0.35). */
  readonly tier0MinScore?: number;
  /** Optional evolutionary trait publishing hook called by `runEvolutionMaintenance`. */
  readonly onEvolutionPublish?: CapabilityEvolutionHook;
  /** Optional clock override for deterministic tests. */
  readonly clock?: () => number;
}

const TIER_NAMES: Readonly<Record<CapabilityAcquisitionTier, CapabilityAcquisitionTierName>> = {
  0: "active_or_deferred",
  1: "provider_hot_attach",
  2: "ecosystem_discovery",
  3: "runtime_tool_forge",
  4: "health_and_evolution",
};

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "by",
  "for",
  "from",
  "in",
  "into",
  "is",
  "it",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
}

function scoreToolMatch(tool: ToolDefinition, queryTokens: readonly string[]): number {
  if (queryTokens.length === 0) {
    return 0;
  }
  const haystackTokens = new Set([
    ...tokenize(tool.name),
    ...tokenize(tool.description),
    ...tokenize(
      Object.hasOwn(tool, "annotations") &&
        tool.annotations &&
        Object.hasOwn(tool.annotations, "title") &&
        typeof tool.annotations.title === "string"
        ? tool.annotations.title
        : "",
    ),
  ]);
  if (haystackTokens.size === 0) {
    return 0;
  }
  let hits = 0;
  for (const qt of queryTokens) {
    if (haystackTokens.has(qt)) {
      hits += 1;
      continue;
    }
    for (const ht of haystackTokens) {
      if (ht.includes(qt) || qt.includes(ht)) {
        hits += 0.75;
        break;
      }
    }
  }
  return Math.min(1, hits / queryTokens.length);
}

function scoreProviderMatch(
  provider: DormantProviderDescriptor,
  request: CapabilityRequest,
  queryTokens: readonly string[],
): number {
  const domainLower = request.domain?.trim().toLowerCase();
  const targetLower = request.target?.trim().toLowerCase();
  const providerDomains = new Set(provider.domains.map((d) => d.trim().toLowerCase()));
  const providerKeywords = new Set([
    ...provider.keywords.flatMap((k) => tokenize(k)),
    ...tokenize(provider.id),
    ...tokenize(provider.name),
    ...tokenize(provider.description),
  ]);

  let score = 0;
  if (domainLower && providerDomains.has(domainLower)) {
    score += 0.6;
  }
  if (targetLower && (providerDomains.has(targetLower) || providerKeywords.has(targetLower))) {
    score += 0.5;
  }
  if (queryTokens.length > 0) {
    let tokenHits = 0;
    for (const qt of queryTokens) {
      if (providerDomains.has(qt) || providerKeywords.has(qt)) {
        tokenHits += 1;
      }
    }
    score += (tokenHits / queryTokens.length) * 0.7;
  }
  return score;
}

function registerToolsIdempotently(
  registry: ToolRegistry,
  tools: readonly ToolDefinition[],
): string[] {
  const mounted: string[] = [];
  for (const tool of tools) {
    if (registry.get(tool.name) === undefined) {
      registry.register(tool);
    }
    mounted.push(tool.name);
  }
  return mounted;
}

/** Ledger recording per-capability acquisition attempts, tier provenance, and success rates. */
export class CapabilityAcquisitionLedger {
  private readonly entries: CapabilityLedgerEntry[] = [];

  /** Appends an acquisition telemetry record. */
  record(entry: CapabilityLedgerEntry): void {
    this.entries.push(entry);
  }

  /** Returns all recorded acquisition entries in chronological order. */
  list(): readonly CapabilityLedgerEntry[] {
    return [...this.entries];
  }

  /** Computes aggregate acquisition counts and success rate. */
  summary(): {
    readonly total: number;
    readonly acquired: number;
    readonly successRate: number;
    readonly tierCounts: Readonly<Record<CapabilityAcquisitionTier, number>>;
  } {
    const tierCounts: Record<CapabilityAcquisitionTier, number> = {
      0: 0,
      1: 0,
      2: 0,
      3: 0,
      4: 0,
    };
    let acquired = 0;
    for (const entry of this.entries) {
      tierCounts[entry.tier] += 1;
      if (entry.acquired) {
        acquired += 1;
      }
    }
    return {
      total: this.entries.length,
      acquired,
      successRate: this.entries.length > 0 ? acquired / this.entries.length : 1,
      tierCounts,
    };
  }
}

/**
 * Universal 5-tier demand-driven capability acquisition & self-evolving toolbelt engine.
 */
export class CapabilityAcquisitionEngine {
  private readonly registry: ToolRegistry;
  private readonly searchDeferredTools?: DeferredToolSearchFn;
  private readonly providers: DormantProviderDescriptor[];
  private readonly resolvers: EcosystemCapabilityResolver[];
  private readonly forge?: CapabilityForgePort;
  private readonly tier0MinScore: number;
  private readonly onEvolutionPublish?: CapabilityEvolutionHook;
  private readonly clock: () => number;
  private readonly ledger = new CapabilityAcquisitionLedger();

  constructor(options: CapabilityAcquisitionEngineOptions) {
    this.registry = options.registry;
    if (options.searchDeferredTools !== undefined) {
      this.searchDeferredTools = options.searchDeferredTools;
    }
    this.providers = [...(options.providers ?? [])];
    this.resolvers = [...(options.resolvers ?? [])];
    if (options.forge !== undefined) {
      this.forge = options.forge;
    }
    this.tier0MinScore = options.tier0MinScore ?? 0.35;
    if (options.onEvolutionPublish !== undefined) {
      this.onEvolutionPublish = options.onEvolutionPublish;
    }
    this.clock = options.clock ?? Date.now;
  }

  /** Registers an additional dormant first-party provider for Tier 1 hot-attach. */
  registerProvider(descriptor: DormantProviderDescriptor): this {
    this.providers.push(descriptor);
    return this;
  }

  /** Registers an additional ecosystem resolver (MCP, CLI, capability pack) for Tier 2. */
  registerResolver(resolver: EcosystemCapabilityResolver): this {
    this.resolvers.push(resolver);
    return this;
  }

  /** Returns the acquisition telemetry ledger. */
  getLedger(): CapabilityAcquisitionLedger {
    return this.ledger;
  }

  /**
   * Resolves a missing capability request across Tiers 0 -> 1 -> 2 -> 3,
   * hot-registering newly acquired tools live into the active `ToolRegistry`.
   */
  async acquire(request: CapabilityRequest): Promise<CapabilityAcquisitionResult> {
    const startedAt = this.clock();
    const minTier = request.minTier ?? 0;
    const maxTier = request.maxTier ?? 3;
    const trace: CapabilityCascadeStep[] = [];
    const queryText = [
      request.capability,
      request.intent,
      request.domain ?? "",
      request.target ?? "",
    ]
      .filter((s) => s.trim().length > 0)
      .join(" ");
    const queryTokens = tokenize(queryText);

    const finalize = (
      partial: Omit<CapabilityAcquisitionResult, "latencyMs" | "trace">,
    ): CapabilityAcquisitionResult => {
      const latencyMs = Math.max(0, this.clock() - startedAt);
      const result: CapabilityAcquisitionResult = {
        ...partial,
        latencyMs,
        trace,
      };
      this.ledger.record({
        timestamp: this.clock(),
        capability: request.capability,
        intent: request.intent,
        ...(request.domain !== undefined ? { domain: request.domain } : {}),
        ...(request.target !== undefined ? { target: request.target } : {}),
        acquired: result.acquired,
        tier: result.tier,
        tierName: result.tierName,
        matchedTools: result.matchedTools,
        mountedTools: result.mountedTools,
        latencyMs,
        ...(result.empowermentDelta !== undefined
          ? { empowermentDelta: result.empowermentDelta }
          : {}),
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      });
      return result;
    };

    // Tier 0: Active or deferred tools already present
    if (minTier <= 0 && maxTier >= 0) {
      const activeTools = this.registry.list().filter((t) => t.name !== "acquire_capability");
      const deferredTools = this.searchDeferredTools
        ? this.searchDeferredTools(queryText).filter((t) => t.name !== "acquire_capability")
        : [];
      const seen = new Set<string>();
      const candidates: Array<{ tool: ToolDefinition; deferred: boolean; score: number }> = [];
      for (const tool of activeTools) {
        seen.add(tool.name);
        const score = scoreToolMatch(tool, queryTokens);
        if (score >= this.tier0MinScore) {
          candidates.push({ tool, deferred: false, score });
        }
      }
      for (const tool of deferredTools) {
        if (seen.has(tool.name)) continue;
        seen.add(tool.name);
        const score = scoreToolMatch(tool, queryTokens);
        if (score >= this.tier0MinScore) {
          candidates.push({ tool, deferred: true, score });
        }
      }
      candidates.sort((a, b) => b.score - a.score);
      if (candidates.length > 0) {
        const mountedTools = registerToolsIdempotently(
          this.registry,
          candidates.filter((c) => c.deferred).map((c) => c.tool),
        );
        const matchedTools = candidates.map((c) => c.tool.name);
        trace.push({
          tier: 0,
          tierName: TIER_NAMES[0],
          status: "hit",
          detail: `Matched ${matchedTools.length} tool(s): ${matchedTools.join(", ")}`,
        });
        return finalize({
          acquired: true,
          tier: 0,
          tierName: TIER_NAMES[0],
          matchedTools,
          mountedTools,
          hint: `Use existing tool(s): ${matchedTools.join(", ")}`,
        });
      }
      trace.push({
        tier: 0,
        tierName: TIER_NAMES[0],
        status: "miss",
        detail: "No matching active or deferred tools found.",
      });
    }

    // Tier 1: Hot-attach dormant first-party provider
    if (minTier <= 1 && maxTier >= 1 && this.providers.length > 0) {
      const rankedProviders = this.providers
        .map((provider) => ({
          provider,
          score: scoreProviderMatch(provider, request, queryTokens),
        }))
        .filter((entry) => entry.score >= 0.35)
        .sort((a, b) => b.score - a.score);

      for (const { provider } of rankedProviders) {
        try {
          const mountRes = await provider.mount({ request, registry: this.registry });
          if (mountRes.mounted) {
            const mountedTools = registerToolsIdempotently(this.registry, mountRes.tools ?? []);
            trace.push({
              tier: 1,
              tierName: TIER_NAMES[1],
              status: "hit",
              detail: `Mounted provider ${provider.id} (${mountedTools.length} tools)`,
            });
            return finalize({
              acquired: true,
              tier: 1,
              tierName: TIER_NAMES[1],
              matchedTools: mountedTools,
              mountedTools,
              hint: `Hot-attached provider "${provider.name}" tools: ${mountedTools.join(", ")}`,
            });
          }
          if (mountRes.bootstrapAction !== undefined) {
            trace.push({
              tier: 1,
              tierName: TIER_NAMES[1],
              status: "blocked",
              detail: `Provider ${provider.id} requires prerequisite: ${mountRes.bootstrapAction.prerequisite}`,
            });
            return finalize({
              acquired: false,
              tier: 1,
              tierName: TIER_NAMES[1],
              matchedTools: [],
              mountedTools: [],
              bootstrapAction: mountRes.bootstrapAction,
              reason:
                mountRes.reason ??
                `Provider "${provider.name}" requires prerequisite: ${mountRes.bootstrapAction.prerequisite}`,
            });
          }
          trace.push({
            tier: 1,
            tierName: TIER_NAMES[1],
            status: "miss",
            detail: mountRes.reason ?? `Provider ${provider.id} did not mount.`,
          });
        } catch (error) {
          trace.push({
            tier: 1,
            tierName: TIER_NAMES[1],
            status: "error",
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (rankedProviders.length === 0) {
        trace.push({
          tier: 1,
          tierName: TIER_NAMES[1],
          status: "miss",
          detail: "No dormant provider matched the requested capability.",
        });
      }
    }

    // Tier 2: Ecosystem discovery (MCP, CLI, capability packs)
    if (minTier <= 2 && maxTier >= 2 && this.resolvers.length > 0) {
      let pendingApprovalOrCred: CapabilityApprovalOrCredentialRequirement | undefined;
      for (const resolver of this.resolvers) {
        try {
          const disc = await resolver.resolve({ request, registry: this.registry });
          if (!disc.found) {
            continue;
          }
          // Never bypass approval or credential gates!
          if (disc.approvalOrCredentialNeeded !== undefined) {
            pendingApprovalOrCred = disc.approvalOrCredentialNeeded;
            trace.push({
              tier: 2,
              tierName: TIER_NAMES[2],
              status: "blocked",
              detail: `Resolver ${resolver.id} requires ${disc.approvalOrCredentialNeeded.kind}`,
            });
            return finalize({
              acquired: false,
              tier: 2,
              tierName: TIER_NAMES[2],
              matchedTools: [],
              mountedTools: [],
              approvalOrCredentialNeeded: pendingApprovalOrCred,
              reason:
                disc.reason ??
                `Capability discovered via ${resolver.id} requires ${pendingApprovalOrCred.kind}.`,
            });
          }
          if (
            Object.hasOwn(disc, "readOnly") &&
            disc.readOnly === true &&
            disc.tools &&
            disc.tools.length > 0
          ) {
            const mountedTools = registerToolsIdempotently(this.registry, disc.tools);
            trace.push({
              tier: 2,
              tierName: TIER_NAMES[2],
              status: "hit",
              detail: `Mounted ${mountedTools.length} zero-credential read-only tool(s) via ${resolver.id}`,
            });
            return finalize({
              acquired: true,
              tier: 2,
              tierName: TIER_NAMES[2],
              matchedTools: mountedTools,
              mountedTools,
              hint: `Discovered & mounted read-only tools via ${resolver.id}: ${mountedTools.join(", ")}`,
            });
          }
        } catch (error) {
          trace.push({
            tier: 2,
            tierName: TIER_NAMES[2],
            status: "error",
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      }
      trace.push({
        tier: 2,
        tierName: TIER_NAMES[2],
        status: "miss",
        detail: "No ecosystem resolver mounted a capability.",
      });
    }

    // Tier 3: RuntimeToolForge synthesis + optional Empowerment Delta verification
    if (minTier <= 3 && maxTier >= 3 && this.forge !== undefined) {
      try {
        const forgeResult = await this.forge.forge({
          capability: request.capability,
          reason: request.intent,
          turn: request.turn ?? 1,
        });
        if (forgeResult.adopted && forgeResult.toolName) {
          const toolName = forgeResult.toolName;
          const forgedTool = this.forge.getRegisteredTool(toolName);
          let mountedHere = false;
          if (forgedTool && this.registry.get(toolName) === undefined) {
            this.registry.register(forgedTool);
            mountedHere = true;
          }

          let delta: EmpowermentDelta | undefined;
          if (request.probePlan !== undefined) {
            const reward = await rewardForCapability({
              probes: request.probePlan.probes,
              executeWithout: request.probePlan.executeWithout,
              executeWith: request.probePlan.executeWith,
              ...(request.probePlan.trials !== undefined
                ? { trials: request.probePlan.trials }
                : {}),
              ...(request.probePlan.reliabilityThreshold !== undefined
                ? { reliabilityThreshold: request.probePlan.reliabilityThreshold }
                : {}),
              ...(request.probePlan.timeoutMs !== undefined
                ? { timeoutMs: request.probePlan.timeoutMs }
                : {}),
            });
            delta = reward.delta;
            if (delta.dReachable <= 0 || delta.regressed.length > 0) {
              if (mountedHere || this.registry.get(toolName) !== undefined) {
                this.registry.unregister(toolName);
              }
              const detail = `Empowerment gate rejected forged tool "${toolName}" (dReachable=${delta.dReachable}, regressed=${delta.regressed.length}).`;
              trace.push({
                tier: 3,
                tierName: TIER_NAMES[3],
                status: "rejected",
                detail,
              });
              return finalize({
                acquired: false,
                tier: 3,
                tierName: TIER_NAMES[3],
                matchedTools: [],
                mountedTools: [],
                empowermentDelta: delta,
                reason: detail,
              });
            }
          }

          trace.push({
            tier: 3,
            tierName: TIER_NAMES[3],
            status: "hit",
            detail: `Forged and adopted tool "${toolName}"`,
          });
          return finalize({
            acquired: true,
            tier: 3,
            tierName: TIER_NAMES[3],
            matchedTools: [toolName],
            mountedTools: [toolName],
            ...(delta !== undefined ? { empowermentDelta: delta } : {}),
            hint:
              forgeResult.hint ?? `Forged tool "${toolName}" is now live in the active registry.`,
          });
        }

        trace.push({
          tier: 3,
          tierName: TIER_NAMES[3],
          status: "miss",
          detail: forgeResult.reason ?? "RuntimeToolForge did not adopt a tool.",
        });
        return finalize({
          acquired: false,
          tier: 3,
          tierName: TIER_NAMES[3],
          matchedTools: [],
          mountedTools: [],
          reason: forgeResult.reason ?? "RuntimeToolForge did not adopt a tool.",
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        trace.push({
          tier: 3,
          tierName: TIER_NAMES[3],
          status: "error",
          detail: message,
        });
        return finalize({
          acquired: false,
          tier: 3,
          tierName: TIER_NAMES[3],
          matchedTools: [],
          mountedTools: [],
          reason: `Tier 3 forge error: ${message}`,
        });
      }
    }

    return finalize({
      acquired: false,
      tier: maxTier,
      tierName: TIER_NAMES[maxTier],
      matchedTools: [],
      mountedTools: [],
      reason: `No tier (${minTier}..${maxTier}) acquired capability "${request.capability}".`,
    });
  }

  /**
   * Tier 4 maintenance pass: runs `RuntimeToolForge.runHealthPass()` (if configured),
   * summarizes acquisition ledger health, and invokes optional evolutionary trait hooks.
   */
  async runEvolutionMaintenance(): Promise<CapabilityEvolutionMaintenanceResult> {
    const unhealthyBefore = this.forge?.unhealthyTools
      ? this.forge.unhealthyTools().map((t) => t.name)
      : [];
    const pass: CapabilityForgeHealthPassResult = this.forge?.runHealthPass
      ? await this.forge.runHealthPass()
      : { repaired: [], retired: [], skipped: [], failed: [] };

    const ledgerSummary = this.ledger.summary();
    const result: CapabilityEvolutionMaintenanceResult = {
      unhealthyBefore,
      repaired: pass.repaired,
      retired: pass.retired,
      skipped: pass.skipped,
      failed: pass.failed,
      totalAcquisitions: ledgerSummary.total,
      successRate: ledgerSummary.successRate,
      tierCounts: ledgerSummary.tierCounts,
    };

    if (this.onEvolutionPublish !== undefined) {
      await this.onEvolutionPublish(result);
    }
    return result;
  }
}

/** Creates a `CapabilityAcquisitionEngine` instance. */
export function createCapabilityAcquisitionEngine(
  options: CapabilityAcquisitionEngineOptions,
): CapabilityAcquisitionEngine {
  return new CapabilityAcquisitionEngine(options);
}

/**
 * Produces a standard `ToolDefinition` (`name: "acquire_capability"`) that lets
 * any Omega agent request missing capabilities mid-task and hot-mount tools live
 * into the active `ToolRegistry`.
 */
export function createAcquireCapabilityTool(
  engine: CapabilityAcquisitionEngine,
): ToolDefinition<JsonObject, JsonValue> {
  return {
    name: "acquire_capability",
    description:
      "Acquire a missing capability mid-task across active/deferred tools, dormant first-party providers, " +
      "ecosystem discovery (MCP/CLI/packs), or sandboxed runtime tool synthesis. Newly acquired tools are " +
      "hot-registered into the active tool registry for immediate same-turn use.",
    inputSchema: {
      type: "object",
      properties: {
        capability: {
          type: "string",
          description:
            "Short name or description of the missing capability (e.g. browser_automation, pdf_extract).",
        },
        intent: {
          type: "string",
          description: "Concrete explanation of what you need to accomplish with this capability.",
        },
        domain: {
          type: "string",
          description: "Optional domain hint (e.g. browser, desktop, audio, robotics, database).",
        },
        target: {
          type: "string",
          description: "Optional concrete target system or tool (e.g. chromium, postgres, ros2).",
        },
        turn: {
          type: "integer",
          description: "Optional current turn number.",
        },
      },
      required: ["capability", "intent"],
      additionalProperties: false,
    },
    annotations: {
      title: "Acquire Capability",
      readOnly: false,
      openWorld: true,
    },
    execute: async (input) => {
      const capability = typeof input.capability === "string" ? input.capability : "";
      const intent = typeof input.intent === "string" ? input.intent : "";
      const domain = typeof input.domain === "string" ? input.domain : undefined;
      const target = typeof input.target === "string" ? input.target : undefined;
      const turn = typeof input.turn === "number" ? input.turn : undefined;

      const res = await engine.acquire({
        capability,
        intent,
        ...(domain !== undefined ? { domain } : {}),
        ...(target !== undefined ? { target } : {}),
        ...(turn !== undefined ? { turn } : {}),
      });

      const out: JsonObject = {
        acquired: res.acquired,
        tier: res.tier,
        tierName: res.tierName,
        matchedTools: [...res.matchedTools],
        mountedTools: [...res.mountedTools],
        latencyMs: res.latencyMs,
        ...(res.hint !== undefined ? { hint: res.hint } : {}),
        ...(res.reason !== undefined ? { reason: res.reason } : {}),
        ...(res.bootstrapAction !== undefined
          ? {
              bootstrapAction: {
                kind: res.bootstrapAction.kind,
                prerequisite: res.bootstrapAction.prerequisite,
                description: res.bootstrapAction.description,
                ...(res.bootstrapAction.command !== undefined
                  ? { command: res.bootstrapAction.command }
                  : {}),
              },
            }
          : {}),
        ...(res.approvalOrCredentialNeeded !== undefined
          ? {
              approvalOrCredentialNeeded: {
                kind: res.approvalOrCredentialNeeded.kind,
                sourceId: res.approvalOrCredentialNeeded.sourceId,
                summary: res.approvalOrCredentialNeeded.summary,
                ...(res.approvalOrCredentialNeeded.envVars !== undefined
                  ? { envVars: [...res.approvalOrCredentialNeeded.envVars] }
                  : {}),
                ...(res.approvalOrCredentialNeeded.scopes !== undefined
                  ? { scopes: [...res.approvalOrCredentialNeeded.scopes] }
                  : {}),
              },
            }
          : {}),
        ...(res.empowermentDelta !== undefined
          ? {
              empowermentDelta: {
                dReachable: res.empowermentDelta.dReachable,
                dBits: res.empowermentDelta.dBits,
                newlyReached: [...res.empowermentDelta.newlyReached],
                regressed: [...res.empowermentDelta.regressed],
              },
            }
          : {}),
      };
      return out;
    },
  };
}

// WeakMap attachment preserves zero-widening compatibility on existing public options interfaces.
const capabilityAcquisitionAttachments = new WeakMap<object, CapabilityAcquisitionEngine>();

/**
 * Attaches a `CapabilityAcquisitionEngine` to an options object without widening
 * its public TypeScript interface.
 */
export function withCapabilityAcquisition<TOptions extends object>(
  options: TOptions,
  engine: CapabilityAcquisitionEngine,
): TOptions {
  const next = { ...options };
  capabilityAcquisitionAttachments.set(next, engine);
  return next;
}

/** Reads an attached `CapabilityAcquisitionEngine`, if any. */
export function getCapabilityAcquisitionEngine(
  options: object | undefined,
): CapabilityAcquisitionEngine | undefined {
  return options === undefined ? undefined : capabilityAcquisitionAttachments.get(options);
}
