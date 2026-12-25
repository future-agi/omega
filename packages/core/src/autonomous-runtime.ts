/**
 * Autonomous Runtime Engines:
 *   1. Demand-Driven 5-Tier Capability Acquisition & `acquire_capability` tool
 *   2. Zero-Flag Expected-Value-of-Control (EVC) Cognitive Auto-Router
 *   3. Resilient Cross-Provider Failover & Silent Effort-Drop Guard
 *   4. Non-Polluting Git-Shadow Checkpoints & 1-Keystroke `/undo`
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
import { isProviderRefusalError } from "./dual-family-tribunal.js";
import { isOneKeyFailoverForbidden } from "./one-key-gateway.js";
import type {
  Modality,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
} from "./types.js";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

// ============================================================================
// Section: capability-acquisition.ts
// ============================================================================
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

// ============================================================================
// Section: cognitive-auto-router.ts
// ============================================================================
/**
 * Zero-Flag Expected Value of Computation (EVC) Cognitive Auto-Router.
 *
 * Deterministically maps any natural-language user prompt + lightweight workspace signals onto
 * the optimal execution tier (`solo_fast`, `solo_apex`, `advisor_watch`, `society_leased`,
 * `society_deliberation`) in <50 ms without requiring an LLM call or manual CLI flags, and
 * supports closed-loop mid-flight promotion on stagnation, policy risk, refusal, or effort drop.
 */

/** Execution tiers ordered from lowest latency/cost to highest cognitive investment. */
export type CognitiveExecutionTier =
  "solo_fast" | "solo_apex" | "advisor_watch" | "society_leased" | "society_deliberation";

/** Lightweight workspace context passed to the zero-flag EVC router. */
export interface CognitiveWorkspaceSignals {
  readonly dirtyFiles?: number;
  readonly changedFiles?: number;
  readonly fileCount?: number;
  readonly mentionedFiles?: readonly string[];
  readonly hasTests?: boolean;
  readonly historicalFailRate?: number;
  readonly availableModels?: readonly string[];
  readonly hasBrowserTools?: boolean;
  readonly hasComputerUseTools?: boolean;
}

/** Input to `routeTaskCognitively`. */
export interface CognitiveRoutingInput {
  readonly prompt: string;
  readonly workspaceSignals?: CognitiveWorkspaceSignals;
  /** Weight penalizing expected wall-clock latency cost (default: 0.25). */
  readonly latencyWeight?: number;
  /** Weight penalizing expected token/compute cost (default: 0.20). */
  readonly costWeight?: number;
}

/** Deterministic feature vector extracted from the prompt and workspace signals. */
export interface CognitiveTaskFeatures {
  readonly scope: number;
  readonly mutationRisk: number;
  readonly ambiguity: number;
  readonly decomposability: number;
  readonly highStakes: number;
  readonly requiredCapabilities: readonly string[];
}

/** Structured, transparent routing decision emitted by the EVC router. */
export interface CognitiveRoutingDecision {
  readonly tier: CognitiveExecutionTier;
  readonly evcScore: number;
  readonly tierScores: Readonly<Record<CognitiveExecutionTier, number>>;
  readonly confidence: number;
  readonly reasons: readonly string[];
  readonly requiredCapabilities: readonly string[];
  readonly suggestedApex: boolean;
  readonly suggestedDeliberation: boolean;
  readonly latencyMs: number;
}

/** Runtime anomaly signal that can trigger mid-flight tier promotion. */
export interface CognitiveEscalationSignal {
  readonly kind:
    | "stagnation"
    | "policy_violation"
    | "provider_refusal"
    | "effort_drop"
    | "repeated_test_failure";
  readonly detail?: string;
}

/** Options for `createCognitiveAutoRouter`. */
export interface CognitiveAutoRouterOptions {
  readonly latencyWeight?: number;
  readonly costWeight?: number;
  readonly defaultWorkspaceSignals?: CognitiveWorkspaceSignals;
}

/** Stateful zero-flag EVC cognitive router interface. */
export interface CognitiveAutoRouter {
  route(input: CognitiveRoutingInput): CognitiveRoutingDecision;
  promote(
    current: CognitiveExecutionTier,
    signal: CognitiveEscalationSignal,
    options?: { readonly availableModels?: readonly string[] },
  ): CognitiveExecutionTier;
}

const TIER_ORDER: readonly CognitiveExecutionTier[] = [
  "solo_fast",
  "solo_apex",
  "advisor_watch",
  "society_leased",
  "society_deliberation",
];

const TIER_LATENCY_COST: Readonly<Record<CognitiveExecutionTier, number>> = {
  solo_fast: 0.05,
  solo_apex: 0.22,
  advisor_watch: 0.42,
  society_leased: 0.52,
  society_deliberation: 0.72,
};

const TIER_TOKEN_COST: Readonly<Record<CognitiveExecutionTier, number>> = {
  solo_fast: 0.05,
  solo_apex: 0.24,
  advisor_watch: 0.45,
  society_leased: 0.62,
  society_deliberation: 0.85,
};

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function containsAnyKeyword(lower: string, keywords: readonly string[]): boolean {
  for (const kw of keywords) {
    if (lower.includes(kw)) return true;
  }
  return false;
}

/**
 * Deterministically extract task scope, mutation risk, ambiguity, decomposability, stakes,
 * and required capabilities from a user prompt and lightweight workspace signals.
 */
export function extractCognitiveFeatures(input: CognitiveRoutingInput): CognitiveTaskFeatures {
  const prompt = input.prompt.trim();
  const lower = prompt.toLowerCase();
  const ws = input.workspaceSignals;

  const isReadOnlyQuestion =
    containsAnyKeyword(lower, [
      "explain ",
      "what is ",
      "what does ",
      "how does ",
      "summarize ",
      "where is ",
      "list ",
      "show me ",
    ]) &&
    !containsAnyKeyword(lower, [
      "fix ",
      "implement ",
      "refactor",
      "migrate",
      "edit ",
      "update ",
      "delete ",
      "deploy",
      "rewrite",
      "build ",
      "add ",
    ]);

  const isMutating = containsAnyKeyword(lower, [
    "fix ",
    "implement",
    "refactor",
    "migrate",
    "rewrite",
    "build ",
    "create ",
    "update ",
    "add ",
    "delete ",
    "remove ",
    "patch ",
    "wire ",
  ]);

  const isHighStakes = containsAnyKeyword(lower, [
    "security",
    "auth",
    "billing",
    "payment",
    "production",
    "database",
    "schema",
    "migration",
    "cryptograph",
    "secret",
    "permission",
    "access control",
    "mission-critical",
    "audit",
  ]);

  const isMultiModule = containsAnyKeyword(lower, [
    "across all",
    "multiple packages",
    "end-to-end",
    "parallel",
    "multi-file",
    "monorepo",
    "entire ",
    "full-stack",
    "refactor ",
    "redesign",
    "architecture",
  ]);

  const isAmbiguous =
    containsAnyKeyword(lower, [
      "tradeoff",
      "design ",
      "architect",
      "best approach",
      "compare ",
      "evaluate ",
      "investigate",
      "root cause",
      "why is ",
      "flaky",
      "intermittent",
    ]) ||
    (prompt.length < 35 && isMutating);

  const mentionedCount = ws?.mentionedFiles?.length ?? 0;
  const dirtyCount = ws?.dirtyFiles ?? ws?.changedFiles ?? 0;
  const historicalFailRate = clamp01(ws?.historicalFailRate ?? 0);

  let scope = isReadOnlyQuestion ? 0.1 : isMutating ? 0.45 : 0.25;
  if (mentionedCount >= 3 || dirtyCount >= 4) scope += 0.35;
  else if (mentionedCount >= 2 || dirtyCount >= 2) scope += 0.2;
  if (isMultiModule) scope += 0.3;
  if (prompt.length > 260) scope += 0.1;

  let mutationRisk = isReadOnlyQuestion ? 0.05 : isMutating ? 0.4 : 0.15;
  if (isHighStakes) mutationRisk += 0.4;
  if (ws?.hasTests === false && isMutating) mutationRisk += 0.1;
  if (historicalFailRate > 0.25) mutationRisk += 0.2;

  let ambiguity = isAmbiguous ? 0.65 : isReadOnlyQuestion ? 0.1 : 0.25;
  if (historicalFailRate > 0.35) ambiguity += 0.15;

  let decomposability = isMultiModule ? 0.78 : mentionedCount >= 3 ? 0.65 : 0.18;
  if (containsAnyKeyword(lower, [" and ", " plus ", " also ", " as well as "]) && isMutating) {
    decomposability += 0.15;
  }

  let highStakes = isHighStakes ? 0.85 : isMutating ? 0.35 : 0.1;
  if (containsAnyKeyword(lower, ["verify", "adversarial", "critical", "sota", "consensus"])) {
    highStakes += 0.2;
  }

  const capabilities: string[] = [];
  if (
    containsAnyKeyword(lower, [
      "http://",
      "https://",
      "website",
      "webpage",
      "browser",
      "playwright",
      "screenshot",
      "scrape",
      "dom",
      "web app",
      "live ui",
    ])
  ) {
    capabilities.push("browser");
  }
  if (
    containsAnyKeyword(lower, [
      "desktop",
      "gui",
      "native window",
      "click on screen",
      "mac app",
      "computer use",
      "operating system",
    ])
  ) {
    capabilities.push("computer-use");
  }
  if (
    containsAnyKeyword(lower, [
      ".mp3",
      ".wav",
      ".m4a",
      ".mp4",
      "audio",
      "transcribe",
      "podcast",
      "youtube",
      "video",
    ])
  ) {
    capabilities.push("audio");
  }
  if (
    containsAnyKeyword(lower, [
      ".png",
      ".jpg",
      ".jpeg",
      ".webp",
      "image",
      "diagram",
      "screenshot",
      "visual",
    ])
  ) {
    capabilities.push("vision");
  }
  if (containsAnyKeyword(lower, ["mcp", "connector", "slack", "jira", "linear", "notion"])) {
    capabilities.push("mcp");
  }
  if (containsAnyKeyword(lower, ["sql", "postgres", "sqlite", "database", "migration"])) {
    capabilities.push("database");
  }
  if (isHighStakes) {
    capabilities.push("security");
  }

  return {
    scope: clamp01(scope),
    mutationRisk: clamp01(mutationRisk),
    ambiguity: clamp01(ambiguity),
    decomposability: clamp01(decomposability),
    highStakes: clamp01(highStakes),
    requiredCapabilities: [...new Set(capabilities)],
  };
}

function predictedPassProbability(
  tier: CognitiveExecutionTier,
  f: CognitiveTaskFeatures,
  distinctModelCount: number,
): number {
  const difficulty = clamp01(
    0.35 * f.scope + 0.3 * f.mutationRisk + 0.2 * f.ambiguity + 0.15 * f.highStakes,
  );
  switch (tier) {
    case "solo_fast":
      return clamp01(0.96 - 0.78 * difficulty);
    case "solo_apex":
      return clamp01(0.97 - 0.42 * difficulty + 0.08 * (1 - f.decomposability));
    case "advisor_watch":
      return clamp01(0.95 - 0.24 * difficulty + 0.12 * f.ambiguity);
    case "society_leased":
      return clamp01(0.84 - 0.26 * difficulty + 0.18 * f.decomposability - 0.12 * f.highStakes);
    case "society_deliberation": {
      const diversityBonus = distinctModelCount >= 2 ? 0.16 : -0.25;
      return clamp01(0.92 - 0.08 * difficulty + 0.14 * f.highStakes + diversityBonus);
    }
  }
}

/**
 * Compute the Expected Value of Computation across all 5 tiers and select the optimal
 * zero-flag execution tier in <50 ms.
 */
export function routeTaskCognitively(input: CognitiveRoutingInput): CognitiveRoutingDecision {
  const start = performance.now();
  const f = extractCognitiveFeatures(input);
  const latencyWeight = input.latencyWeight ?? 0.25;
  const costWeight = input.costWeight ?? 0.2;
  const availableModels = input.workspaceSignals?.availableModels ?? [];
  const distinctModels = new Set(
    availableModels.map((m) => m.trim().toLowerCase()).filter(Boolean),
  );
  const distinctModelCount = distinctModels.size;

  const taskValue =
    0.6 + 1.4 * clamp01(0.4 * f.highStakes + 0.35 * f.mutationRisk + 0.25 * f.scope);

  const scores: Record<CognitiveExecutionTier, number> = {
    solo_fast: 0,
    solo_apex: 0,
    advisor_watch: 0,
    society_leased: 0,
    society_deliberation: 0,
  };

  for (const tier of TIER_ORDER) {
    const pPass = predictedPassProbability(tier, f, distinctModelCount);
    const evc =
      pPass * taskValue -
      latencyWeight * TIER_LATENCY_COST[tier] -
      costWeight * TIER_TOKEN_COST[tier];
    scores[tier] = Number(evc.toFixed(4));
  }

  let bestTier: CognitiveExecutionTier = "solo_fast";
  let bestScore = scores.solo_fast;
  let secondBestScore = Number.NEGATIVE_INFINITY;

  for (const tier of TIER_ORDER) {
    const score = scores[tier];
    if (score > bestScore) {
      secondBestScore = bestScore;
      bestScore = score;
      bestTier = tier;
    } else if (tier !== bestTier && score > secondBestScore) {
      secondBestScore = score;
    }
  }

  if (bestTier === "society_deliberation" && distinctModelCount < 2) {
    bestTier = f.decomposability >= 0.65 ? "society_leased" : "advisor_watch";
    bestScore = scores[bestTier];
  }

  const margin = Number.isFinite(secondBestScore) ? Math.max(0, bestScore - secondBestScore) : 0.25;
  const confidence = Number(clamp01(0.55 + margin * 1.5).toFixed(3));

  const reasons: string[] = [];
  if (bestTier === "solo_fast") {
    reasons.push("low scope and mutation risk favor immediate single-turn fast path");
  } else if (bestTier === "solo_apex") {
    reasons.push("code mutation warrants Apex verification (B1/B2/B3 falsifier)");
  } else if (bestTier === "advisor_watch") {
    reasons.push("elevated ambiguity or stakes benefit from an orthogonal advisor pass");
  } else if (bestTier === "society_leased") {
    reasons.push("high decomposability favors parallel leased multi-agent execution");
  } else {
    reasons.push(
      `high-stakes task with ${distinctModelCount} distinct models favors N-agent deliberation`,
    );
  }
  if (f.requiredCapabilities.length > 0) {
    reasons.push(`detected capabilities: ${f.requiredCapabilities.join(", ")}`);
  }

  const latencyMs = Number(Math.max(0, performance.now() - start).toFixed(3));

  return {
    tier: bestTier,
    evcScore: bestScore,
    tierScores: scores,
    confidence,
    reasons,
    requiredCapabilities: f.requiredCapabilities,
    suggestedApex: bestTier !== "solo_fast",
    suggestedDeliberation: bestTier === "society_deliberation",
    latencyMs,
  };
}

/**
 * Closed-loop mid-flight tier promotion when a run encounters stagnation, policy violations,
 * provider refusals, silent effort drops, or repeated test failures.
 */
export function promoteCognitiveTier(
  current: CognitiveExecutionTier,
  signal: CognitiveEscalationSignal,
  options?: { readonly availableModels?: readonly string[] },
): CognitiveExecutionTier {
  const distinctModels = new Set(
    (options?.availableModels ?? []).map((m) => m.trim().toLowerCase()).filter(Boolean),
  ).size;

  if (signal.kind === "provider_refusal" || signal.kind === "effort_drop") {
    if (distinctModels >= 2) return "society_deliberation";
    return current === "solo_fast" || current === "solo_apex" ? "advisor_watch" : current;
  }

  if (signal.kind === "policy_violation") {
    if (current === "solo_fast" || current === "solo_apex") return "advisor_watch";
    return distinctModels >= 2 ? "society_deliberation" : "advisor_watch";
  }

  switch (current) {
    case "solo_fast":
      return "solo_apex";
    case "solo_apex":
      return "advisor_watch";
    case "advisor_watch":
      return distinctModels >= 2 ? "society_deliberation" : "society_leased";
    case "society_leased":
      return distinctModels >= 2 ? "society_deliberation" : "society_leased";
    case "society_deliberation":
      return "society_deliberation";
  }
}

/** Create a reusable `CognitiveAutoRouter` with optional default weights and workspace signals. */
export function createCognitiveAutoRouter(
  options: CognitiveAutoRouterOptions = {},
): CognitiveAutoRouter {
  return {
    route(input: CognitiveRoutingInput): CognitiveRoutingDecision {
      return routeTaskCognitively({
        ...input,
        ...(input.latencyWeight === undefined && options.latencyWeight !== undefined
          ? { latencyWeight: options.latencyWeight }
          : {}),
        ...(input.costWeight === undefined && options.costWeight !== undefined
          ? { costWeight: options.costWeight }
          : {}),
        ...(options.defaultWorkspaceSignals !== undefined
          ? {
              workspaceSignals: {
                ...options.defaultWorkspaceSignals,
                ...input.workspaceSignals,
              },
            }
          : {}),
      });
    },
    promote(current, signal, promoteOptions) {
      return promoteCognitiveTier(current, signal, {
        ...(promoteOptions?.availableModels !== undefined
          ? { availableModels: promoteOptions.availableModels }
          : options.defaultWorkspaceSignals?.availableModels !== undefined
            ? { availableModels: options.defaultWorkspaceSignals.availableModels }
            : {}),
      });
    },
  };
}

const attachedAutoRouters = new WeakMap<object, CognitiveAutoRouter>();

/** Attach a `CognitiveAutoRouter` to an options/config carrier without widening existing interfaces. */
export function withCognitiveAutoRouter<T extends object>(
  target: T,
  router: CognitiveAutoRouter,
): T {
  const copy = { ...target };
  attachedAutoRouters.set(copy, router);
  return copy;
}

/** Retrieve a `CognitiveAutoRouter` previously attached via `withCognitiveAutoRouter`. */
export function getCognitiveAutoRouter(
  target: object | undefined,
): CognitiveAutoRouter | undefined {
  return target !== undefined ? attachedAutoRouters.get(target) : undefined;
}

// ============================================================================
// Section: resilient-provider-router.ts
// ============================================================================
/**
 * Silent Cross-Provider Failover & Effort-Drop Guard.
 *
 * Wraps an ordered pool of `ModelProvider`s into a single resilient `ModelProvider` that
 * transparently fails over on HTTP 429 rate-limit/cooldown, 403/503 transient outages,
 * provider refusals (`isProviderRefusalError`), or silent `reasoning_tokens === 0` effort
 * drops on high-effort turns — while respecting the one-key replay safety gate.
 */

/** Machine-readable reason why the resilient router failed over to a backup provider. */
export type ProviderFailoverReason =
  "rate_limit_429" | "transient_403_503" | "provider_refusal" | "effort_drop" | "provider_error";

/** Telemetry record emitted whenever the router transparently switches providers. */
export interface ProviderFailoverEvent {
  readonly fromProviderId: string;
  readonly toProviderId: string;
  readonly reason: ProviderFailoverReason;
  readonly statusCode?: number;
  readonly detail?: string;
  readonly cooldownUntilMs?: number;
  readonly timestampMs: number;
}

/** Configuration for `createResilientProviderRouter`. */
export interface ResilientProviderRouterOptions {
  /** Logical provider id exposed by the router (defaults to `resilient:<first.id>`). */
  readonly id?: string;
  /** Cooldown duration (ms) after a 429 or 403/503 outage on a provider. Default: 60,000 ms. */
  readonly cooldownMs?: number;
  /** Maximum failover hops per request (defaults to `providers.length - 1`). */
  readonly maxFailovers?: number;
  /** Detect silent `reasoning_tokens === 0` effort drops on high-effort requests. Default: true. */
  readonly detectEffortDrop?: boolean;
  /** Deterministic clock hook (defaults to `Date.now`). */
  readonly now?: () => number;
  /** Optional callback notified whenever transparent failover occurs. */
  readonly onFailover?: (event: ProviderFailoverEvent) => void;
}

/** Resilient `ModelProvider` with cooldown inspection and reset controls. */
export interface ResilientModelProvider extends ModelProvider {
  /** Snapshot of active provider cooldown expirations (`providerId -> expiresAtMs`). */
  getCooldowns(): ReadonlyMap<string, number>;
  /** Clear a provider active cooldown immediately. */
  resetCooldown(providerId: string): void;
}

const HIGH_EFFORT_LEVELS: ReadonlySet<string> = new Set(["high", "xhigh", "max"]);

function extractStatusCode(error: unknown): number | undefined {
  if (error !== null && typeof error === "object") {
    const rec = error as Record<string, unknown>;
    for (const key of ["status", "statusCode", "httpStatus"]) {
      if (Object.hasOwn(rec, key)) {
        const val = rec[key];
        if (typeof val === "number" && Number.isInteger(val) && val >= 100 && val <= 599) {
          return val;
        }
      }
    }
  }
  const msg = error instanceof Error ? error.message : String(error ?? "");
  for (const code of [429, 503, 502, 504, 403]) {
    if (msg.includes(String(code))) return code;
  }
  return undefined;
}

/**
 * Classify whether a provider error warrants transparent failover to another healthy provider.
 */
export function classifyProviderFailoverError(error: unknown): {
  readonly retryable: boolean;
  readonly reason: ProviderFailoverReason;
  readonly statusCode?: number;
} {
  if (isProviderRefusalError(error)) {
    return { retryable: true, reason: "provider_refusal" };
  }
  const statusCode = extractStatusCode(error);
  const msg = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  if (
    statusCode === 429 ||
    msg.includes("rate limit") ||
    msg.includes("model_cooldown") ||
    msg.includes("too many requests") ||
    msg.includes("quota exceeded")
  ) {
    return {
      retryable: true,
      reason: "rate_limit_429",
      ...(statusCode !== undefined ? { statusCode } : {}),
    };
  }
  if (
    statusCode === 403 ||
    statusCode === 503 ||
    statusCode === 502 ||
    statusCode === 504 ||
    msg.includes("service unavailable") ||
    msg.includes("overloaded") ||
    msg.includes("oauth authentication is currently not allowed")
  ) {
    return {
      retryable: true,
      reason: "transient_403_503",
      ...(statusCode !== undefined ? { statusCode } : {}),
    };
  }
  return {
    retryable: false,
    reason: "provider_error",
    ...(statusCode !== undefined ? { statusCode } : {}),
  };
}

function isHighEffortRequest(request: ModelRequest): boolean {
  const rec = request as unknown as Record<string, unknown>;
  if (Object.hasOwn(rec, "reasoningEffort") && typeof rec.reasoningEffort === "string") {
    return HIGH_EFFORT_LEVELS.has(rec.reasoningEffort.toLowerCase());
  }
  if (Object.hasOwn(rec, "effort") && typeof rec.effort === "string") {
    return HIGH_EFFORT_LEVELS.has(rec.effort.toLowerCase());
  }
  if (
    Object.hasOwn(rec, "reasoning") &&
    rec.reasoning !== null &&
    typeof rec.reasoning === "object"
  ) {
    const reasoning = rec.reasoning as Record<string, unknown>;
    if (Object.hasOwn(reasoning, "effort") && typeof reasoning.effort === "string") {
      return HIGH_EFFORT_LEVELS.has(reasoning.effort.toLowerCase());
    }
  }
  return false;
}

/**
 * Detect a silent reasoning effort drop: a high-effort request whose response reports
 * `reasoningTokens === 0` (or `reasoning_tokens === 0`) with no reasoning blocks.
 */
export function detectSilentEffortDrop(response: ModelResponse, request?: ModelRequest): boolean {
  if (request !== undefined && !isHighEffortRequest(request)) return false;
  if (response.reasoning !== undefined && response.reasoning.length > 0) return false;
  const usage = response.usage as unknown as Record<string, unknown> | undefined;
  if (usage === undefined || usage === null || typeof usage !== "object") return false;
  for (const key of ["reasoningTokens", "reasoning_tokens"]) {
    if (Object.hasOwn(usage, key)) {
      const val = usage[key];
      if (typeof val === "number" && val === 0) return true;
    }
  }
  return false;
}

/**
 * Create a self-healing `ModelProvider` router over an ordered list of providers.
 * Transparently fails over on 429 cooldowns, 403/503 outages, refusals, and high-effort drops.
 */
export function createResilientProviderRouter(
  providers: readonly ModelProvider[],
  options: ResilientProviderRouterOptions = {},
): ResilientModelProvider {
  if (providers.length === 0) {
    throw new RangeError("createResilientProviderRouter requires at least one ModelProvider.");
  }

  const now = options.now ?? (() => Date.now());
  const cooldownMs = Math.max(1, Math.floor(options.cooldownMs ?? 60_000));
  const maxFailovers = Math.max(
    0,
    Math.min(providers.length - 1, Math.floor(options.maxFailovers ?? providers.length - 1)),
  );
  const detectEffortDrop = options.detectEffortDrop ?? true;
  const cooldowns = new Map<string, number>();

  const supportsSet = new Set<Modality>();
  for (const p of providers) {
    for (const m of p.supports) supportsSet.add(m);
  }
  const primary = providers[0]!;

  function selectCandidates(): readonly ModelProvider[] {
    const t = now();
    const healthy: ModelProvider[] = [];
    const cooling: Array<{ readonly provider: ModelProvider; readonly until: number }> = [];
    for (const provider of providers) {
      const until = cooldowns.get(provider.id);
      if (until === undefined || until <= t) {
        cooldowns.delete(provider.id);
        healthy.push(provider);
      } else {
        cooling.push({ provider, until });
      }
    }
    if (healthy.length > 0) return healthy;
    cooling.sort((a, b) => a.until - b.until);
    return cooling.map((entry) => entry.provider);
  }

  function recordCooldown(providerId: string, reason: ProviderFailoverReason): number | undefined {
    if (reason === "rate_limit_429" || reason === "transient_403_503") {
      const until = now() + cooldownMs;
      cooldowns.set(providerId, until);
      return until;
    }
    return undefined;
  }

  const router: ResilientModelProvider = {
    id: options.id ?? `resilient:${primary.id}`,
    supports: [...supportsSet],
    ...(primary.capabilities !== undefined ? { capabilities: primary.capabilities } : {}),
    ...(primary.limits !== undefined ? { limits: primary.limits } : {}),
    ...(primary.billing !== undefined ? { billing: primary.billing } : {}),
    ...(primary.billingSource !== undefined ? { billingSource: primary.billingSource } : {}),

    async generate(request: ModelRequest): Promise<ModelResponse> {
      const candidates = selectCandidates();
      const attemptLimit = Math.min(candidates.length, maxFailovers + 1);
      let lastError: unknown;
      let lastEffortDropResponse: ModelResponse | undefined;

      for (let i = 0; i < attemptLimit; i += 1) {
        const current = candidates[i]!;
        const next = i + 1 < attemptLimit ? candidates[i + 1] : undefined;
        try {
          const response = await current.generate(request);
          if (detectEffortDrop && detectSilentEffortDrop(response, request) && next !== undefined) {
            lastEffortDropResponse = response;
            options.onFailover?.({
              fromProviderId: current.id,
              toProviderId: next.id,
              reason: "effort_drop",
              detail: "high-effort request returned reasoningTokens === 0",
              timestampMs: now(),
            });
            continue;
          }
          return response;
        } catch (error) {
          lastError = error;
          if (next === undefined) throw error;
          if (
            isOneKeyFailoverForbidden(error, {
              from: current.billingSource,
              to: next.billingSource,
            })
          ) {
            throw error;
          }
          const classified = classifyProviderFailoverError(error);
          if (!classified.retryable) throw error;
          const cooldownUntilMs = recordCooldown(current.id, classified.reason);
          options.onFailover?.({
            fromProviderId: current.id,
            toProviderId: next.id,
            reason: classified.reason,
            ...(classified.statusCode !== undefined ? { statusCode: classified.statusCode } : {}),
            detail: error instanceof Error ? error.message : String(error),
            ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
            timestampMs: now(),
          });
        }
      }

      if (lastEffortDropResponse !== undefined) return lastEffortDropResponse;
      throw lastError ?? new Error("All providers failed in ResilientModelProvider.");
    },

    async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const candidates = selectCandidates();
      const attemptLimit = Math.min(candidates.length, maxFailovers + 1);
      let lastError: unknown;

      for (let i = 0; i < attemptLimit; i += 1) {
        const current = candidates[i]!;
        const next = i + 1 < attemptLimit ? candidates[i + 1] : undefined;
        let yieldedAny = false;
        try {
          if (typeof current.stream === "function") {
            for await (const event of current.stream(request)) {
              yieldedAny = true;
              yield event;
            }
            return;
          }
          const response = await current.generate(request);
          const text = typeof response.content === "string" ? response.content : "";
          if (text.length > 0) {
            yieldedAny = true;
            yield { kind: "model.stream.delta", content: text } as ModelStreamEvent;
          }
          yield { kind: "model.stream.completed", response } as ModelStreamEvent;
          return;
        } catch (error) {
          lastError = error;
          if (yieldedAny || next === undefined) throw error;
          if (
            isOneKeyFailoverForbidden(error, {
              from: current.billingSource,
              to: next.billingSource,
            })
          ) {
            throw error;
          }
          const classified = classifyProviderFailoverError(error);
          if (!classified.retryable) throw error;
          const cooldownUntilMs = recordCooldown(current.id, classified.reason);
          options.onFailover?.({
            fromProviderId: current.id,
            toProviderId: next.id,
            reason: classified.reason,
            ...(classified.statusCode !== undefined ? { statusCode: classified.statusCode } : {}),
            detail: error instanceof Error ? error.message : String(error),
            ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
            timestampMs: now(),
          });
        }
      }

      throw lastError ?? new Error("All providers failed during streaming.");
    },

    getCooldowns(): ReadonlyMap<string, number> {
      const t = now();
      const active = new Map<string, number>();
      for (const [id, until] of cooldowns.entries()) {
        if (until > t) active.set(id, until);
        else cooldowns.delete(id);
      }
      return active;
    },

    resetCooldown(providerId: string): void {
      cooldowns.delete(providerId);
    },
  };

  return router;
}

// ============================================================================
// Section: shadow-undo.ts
// ============================================================================
/**
 * Non-Polluting Git-Shadow Checkpoint & 1-Keystroke `/undo` Engine.
 *
 * Captures working-tree + untracked file snapshots into `refs/omega/shadow/<turnId>` using an
 * isolated temporary `GIT_INDEX_FILE` + `git write-tree` + `git commit-tree` + `git update-ref`.
 * NEVER mutates user `HEAD`, real `.git/index`, `git stash`, or branch commit history.
 */

const execFileAsync = promisify(execFile);

/** Metadata for a single non-polluting git-shadow checkpoint. */
export interface ShadowCheckpoint {
  readonly turnId: string;
  readonly refName: string;
  readonly commitSha: string;
  readonly treeSha: string;
  readonly createdAtIso: string;
  readonly label?: string;
}

/** Result of restoring a workspace from a git-shadow checkpoint. */
export interface ShadowUndoResult {
  readonly ok: boolean;
  readonly turnId: string;
  readonly refName: string;
  readonly restoredFiles: number;
  readonly removedUntrackedFiles: number;
  readonly durationMs: number;
}

/** Configuration for `createShadowUndoManager`. */
export interface ShadowUndoManagerOptions {
  /** Git ref namespace for shadow snapshots (default: `"refs/omega/shadow"`). */
  readonly refPrefix?: string;
  /** Default number of recent shadow checkpoints kept by `pruneOldShadows` (default: 50). */
  readonly maxCheckpoints?: number;
  /** Path to the `git` executable (default: `"git"`). */
  readonly gitBin?: string;
}

/** Non-polluting git-shadow checkpoint and instant `/undo` manager. */
export interface ShadowUndoManager {
  /** Snapshot working tree + untracked files into `refs/omega/shadow/<turnId>`. */
  checkpoint(options?: {
    readonly turnId?: string;
    readonly label?: string;
  }): Promise<ShadowCheckpoint>;
  /** List existing shadow checkpoints, newest first. */
  listCheckpoints(): Promise<readonly ShadowCheckpoint[]>;
  /** Return unified diff between the shadow checkpoint and the current working tree. */
  diffFromCheckpoint(turnId: string): Promise<string>;
  /** Restore working tree to the exact state captured in `turnId` without touching `HEAD` or `.git/index`. */
  undo(turnId: string): Promise<ShadowUndoResult>;
  /** Delete oldest shadow refs beyond `keepCount`. */
  pruneOldShadows(keepCount?: number): Promise<number>;
}

function isValidTurnId(value: string): boolean {
  if (value.length === 0 || value.includes("..")) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const ok =
      (code >= 48 && code <= 57) || // 0-9
      (code >= 65 && code <= 90) || // A-Z
      (code >= 97 && code <= 122) || // a-z
      code === 45 || // -
      code === 46 || // .
      code === 95; // _
    if (!ok) return false;
  }
  return true;
}

function sanitizeTurnId(raw?: string): string {
  if (raw === undefined || raw.trim().length === 0) {
    return randomUUID();
  }
  const trimmed = raw.trim();
  if (!isValidTurnId(trimmed)) {
    throw new TypeError(`Invalid shadow checkpoint turnId: "${raw}".`);
  }
  return trimmed;
}

/**
 * Create a `ShadowUndoManager` bound to a git repository root.
 * All operations use an isolated temporary `GIT_INDEX_FILE` so `.git/index`, `HEAD`, and `git stash`
 * are never modified.
 */
export function createShadowUndoManager(
  repoRoot: string,
  options: ShadowUndoManagerOptions = {},
): ShadowUndoManager {
  const cwd = resolve(repoRoot);
  const gitBin = options.gitBin ?? "git";
  let refPrefix = options.refPrefix ?? "refs/omega/shadow";
  while (refPrefix.endsWith("/")) {
    refPrefix = refPrefix.slice(0, -1);
  }
  const defaultKeepCount = Math.max(1, Math.floor(options.maxCheckpoints ?? 50));

  async function runGit(
    args: readonly string[],
    extraEnv?: Readonly<Record<string, string>>,
  ): Promise<string> {
    const env = extraEnv !== undefined ? { ...process.env, ...extraEnv } : process.env;
    const { stdout } = await execFileAsync(gitBin, [...args], {
      cwd,
      env,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  }

  async function withTempIndex<T>(fn: (indexFile: string) => Promise<T>): Promise<T> {
    const indexFile = join(tmpdir(), `omega-shadow-idx-${randomUUID()}`);
    try {
      return await fn(indexFile);
    } finally {
      await unlink(indexFile).catch(() => undefined);
    }
  }

  async function resolveRefCommit(
    turnId: string,
  ): Promise<{ readonly refName: string; readonly commitSha: string; readonly treeSha: string }> {
    const safeId = sanitizeTurnId(turnId);
    const refName = `${refPrefix}/${safeId}`;
    const commitSha = (await runGit(["rev-parse", "--verify", refName])).trim();
    const treeSha = (await runGit(["rev-parse", "--verify", `${commitSha}^{tree}`])).trim();
    return { refName, commitSha, treeSha };
  }

  return {
    async checkpoint(checkpointOptions?: {
      readonly turnId?: string;
      readonly label?: string;
    }): Promise<ShadowCheckpoint> {
      const turnId = sanitizeTurnId(checkpointOptions?.turnId);
      const refName = `${refPrefix}/${turnId}`;
      const label = checkpointOptions?.label;
      const createdAtIso = new Date().toISOString();

      return withTempIndex(async (indexFile) => {
        const idxEnv = { GIT_INDEX_FILE: indexFile };
        await runGit(["add", "-A"], idxEnv);
        const treeSha = (await runGit(["write-tree"], idxEnv)).trim();
        const message =
          label !== undefined && label.length > 0
            ? `omega-shadow:${turnId}:${label}`
            : `omega-shadow:${turnId}`;
        const commitSha = (
          await runGit(["commit-tree", treeSha, "-m", message], {
            ...idxEnv,
            GIT_AUTHOR_NAME: "Omega Shadow",
            GIT_AUTHOR_EMAIL: "shadow@omega.local",
            GIT_COMMITTER_NAME: "Omega Shadow",
            GIT_COMMITTER_EMAIL: "shadow@omega.local",
          })
        ).trim();
        await runGit(["update-ref", refName, commitSha]);
        return {
          turnId,
          refName,
          commitSha,
          treeSha,
          createdAtIso,
          ...(label !== undefined ? { label } : {}),
        };
      });
    },

    async listCheckpoints(): Promise<readonly ShadowCheckpoint[]> {
      const out = await runGit([
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname)\t%(objectname)\t%(tree)\t%(committerdate:iso-strict)\t%(contents:subject)",
        `${refPrefix}/`,
      ]);
      const checkpoints: ShadowCheckpoint[] = [];
      for (const rawLine of out.split("\n")) {
        const line = rawLine.trim();
        if (line.length === 0) continue;
        const parts = line.split("\t");
        if (parts.length < 4) continue;
        const refName = parts[0]!;
        const commitSha = parts[1]!;
        const treeSha = parts[2]!;
        const createdAtIso = parts[3]!;
        const subject = parts[4] ?? "";
        const prefixWithSlash = `${refPrefix}/`;
        const turnId = refName.startsWith(prefixWithSlash)
          ? refName.slice(prefixWithSlash.length)
          : refName;
        const labelPrefix = `omega-shadow:${turnId}:`;
        const label = subject.startsWith(labelPrefix)
          ? subject.slice(labelPrefix.length)
          : undefined;
        checkpoints.push({
          turnId,
          refName,
          commitSha,
          treeSha,
          createdAtIso,
          ...(label !== undefined ? { label } : {}),
        });
      }
      return checkpoints;
    },

    async diffFromCheckpoint(turnId: string): Promise<string> {
      const { treeSha } = await resolveRefCommit(turnId);
      return withTempIndex(async (indexFile) => {
        const idxEnv = { GIT_INDEX_FILE: indexFile };
        await runGit(["add", "-A"], idxEnv);
        const currentTreeSha = (await runGit(["write-tree"], idxEnv)).trim();
        if (currentTreeSha === treeSha) return "";
        return runGit(["diff-tree", "-p", treeSha, currentTreeSha]);
      });
    },

    async undo(turnId: string): Promise<ShadowUndoResult> {
      const start = performance.now();
      const { refName, treeSha } = await resolveRefCommit(turnId);

      return withTempIndex(async (indexFile) => {
        const idxEnv = { GIT_INDEX_FILE: indexFile };
        await runGit(["add", "-A"], idxEnv);
        const currentFilesRaw = await runGit(["ls-files", "-z"], idxEnv);
        const currentFiles = currentFilesRaw.split("\0").filter((p) => p.length > 0);

        const shadowFilesRaw = await runGit(["ls-tree", "-r", "--name-only", "-z", treeSha]);
        const shadowFiles = shadowFilesRaw.split("\0").filter((p) => p.length > 0);
        const shadowFileSet = new Set(shadowFiles);

        let removedUntrackedFiles = 0;
        for (const relPath of currentFiles) {
          if (!shadowFileSet.has(relPath)) {
            await rm(resolve(cwd, relPath), { force: true });
            removedUntrackedFiles += 1;
          }
        }

        await runGit(["read-tree", "--empty"], idxEnv);
        await runGit(["read-tree", treeSha], idxEnv);
        if (shadowFiles.length > 0) {
          await runGit(["checkout-index", "-a", "-f"], idxEnv);
        }

        const durationMs = Number(Math.max(0, performance.now() - start).toFixed(3));
        return {
          ok: true,
          turnId,
          refName,
          restoredFiles: shadowFiles.length,
          removedUntrackedFiles,
          durationMs,
        };
      });
    },

    async pruneOldShadows(keepCount: number = defaultKeepCount): Promise<number> {
      const keep = Math.max(0, Math.floor(keepCount));
      const all = await this.listCheckpoints();
      if (all.length <= keep) return 0;
      const toDelete = all.slice(keep);
      for (const cp of toDelete) {
        await runGit(["update-ref", "-d", cp.refName]);
      }
      return toDelete.length;
    },
  };
}
