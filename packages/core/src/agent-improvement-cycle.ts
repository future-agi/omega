/**
 * agent-improvement-cycle.ts
 *
 * Protocol: omega-agent-improvement-cycle/v0
 *
 * Program: omega-living-agents (docs/programs/omega-living-agents/) — PHASE 2: the scheduled learning cycle for a
 * deployed agent. PURE ORCHESTRATION ONLY: it turns one agent's accumulated, tenant-scoped, EXECUTION-GRADED
 * experience into an improved-version CANDIDATE — the *variation* step of the loop. It does NOT promote, gate, or
 * mutate the agent (that is Phase 3's `agent-version-promotion.ts`, the *selection by reality* step).
 *
 * The one law (RESEARCH.md §2) is honoured here by CONSTRUCTION: only experiences carrying a producer-independent
 * `executedScore` are "usable" — ungraded runs can never drive the candidate. The variation/selection split is
 * deliberate: this module emits a candidate (an `AgentSpecModificationProposal` + a memory consolidation delta);
 * Phase 3 materialises + gates it via `applyAgentSpecModification(baseSpec, proposal, heldOut)`.
 *
 * Design invariants (mirror the modules it composes):
 * - **Composition, not reimplementation (no live twins):** the three steps are INJECTED ports whose default
 *   wiring is the real, already-shipped `decideRestCycle` / `reconcileMemory` / `proposeAgentSpecModification`.
 *   This module re-implements none of them.
 * - **Deterministic when clocks are injected:** no I/O, no Math.random; the orchestrator itself reads no
 *   wall-clock. The default consolidator/spec-improver fall back to `Date.now()`/`nowIso()` ONLY when the caller
 *   omits `consolidateOptions.now` / `proposedAt` — inject both for a fully deterministic cycle (the tests do).
 * - **Byte-identical default:** returns `null` when the agent is NOT due, has no usable (graded) experience, or
 *   when nothing was learned (no spec change AND no memory proposal). No candidate ⇒ no change downstream.
 * - **No new organs:** improvement is spec/memory/route adaptation on the existing organ substrate.
 * - **Typed boundary:** the public input/output carry explicit types (no `Record<string, unknown>` across the edge).
 */

import type {
  AgentExperience,
  AgentExperienceStore,
  DeployedAgent
} from "./deployed-agent.js";
import {
  proposeAgentSpecModification,
  type AgentSpecAvailableTool,
  type AgentSpecModificationCriteria,
  type AgentSpecModificationProposal,
  type AgentSpecModificationSignals
} from "./agent-self-modification.js";
import {
  reconcileMemory,
  type ReconcileMemoryOptions,
  type ReconciliationResult
} from "@omega/memory/machinery";
import type { AgentSpec, MemoryRecord, ModelName } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_AGENT_IMPROVEMENT_CYCLE_PROTOCOL =
  "omega-agent-improvement-cycle/v0" as const;

// ---------------------------------------------------------------------------
// Output: the improved-version CANDIDATE
// ---------------------------------------------------------------------------

/**
 * A proposed next version for a deployed agent — the *variation* produced from consolidated experience. It is NOT
 * yet active: Phase 3 replays it on held-out past tasks, checks anti-forgetting, and promotes only on a robust
 * executed win. `spec` carries the typed `AgentSpecModificationProposal` (the variation), NOT a materialised
 * `AgentSpec` — Phase 3 materialises it via `applyAgentSpecModification(baseSpec, spec, heldOut)`, which is also
 * the gate. Keeping it un-materialised here is the clean variation/selection split (and avoids re-implementing the
 * private spec-mutation logic — no live twin).
 */
export interface CandidateVersion {
  readonly protocol: typeof OMEGA_AGENT_IMPROVEMENT_CYCLE_PROTOCOL;
  /** The active version this candidate was derived from (its lineage parent). */
  readonly baseVersion: string;
  /** The proposed spec change (variation). Materialised + gated by Phase 3, never auto-applied. */
  readonly spec: AgentSpecModificationProposal;
  /** The memory consolidation proposal derived from the agent's experience (advisory; never mutated here). */
  readonly memoryDelta: ReconciliationResult;
  /** A proposed model-route change, when the variation includes one (extracted from `spec`, not recomputed). */
  readonly route?: { readonly fromModel: ModelName; readonly toModel: ModelName };
  /**
   * Stable identifiers of the EXECUTION-GRADED experiences this candidate was derived from. Ungraded runs are
   * never included (the one law). `AgentExperience` has no id, so the identifier is `traceRef` when present, else
   * a deterministic composite `${version}|${at}|${index}`.
   */
  readonly derivedFromExperienceIds: readonly string[];
}

// ---------------------------------------------------------------------------
// Injected ports (defaults = the real shipped organs; tests fake only clock/ids/verdict)
// ---------------------------------------------------------------------------

/**
 * Is this agent due for a learning cycle? Phase 2 keeps the experience→pressure mapping OUT of this module (the
 * scheduler's `MemoryRestCyclePressure` is memory-consolidation pressure, not run experience — forcing one into
 * the other is a semantic mismatch). The caller wires `decideRestCycle` (or any policy) behind this port; the
 * cycle only reads the boolean verdict.
 */
export type DueDecider = (agent: DeployedAgent) => { readonly due: boolean; readonly reason?: string };

/**
 * Derive the agent-spec weakness signals from the agent's USABLE (execution-graded) experience. Trace-level
 * counts (`toolFailures`/`errorClasses`/latency) live out-of-band (the store holds only `traceRef` + outcome +
 * score), so the default reads them from `experience.metadata.weakness` when a producer stamped them; callers may
 * inject a trace-resolving deriver. Ungraded experiences are filtered out BEFORE this port is called.
 */
export type WeaknessDeriver = (
  gradedExperience: readonly AgentExperience[]
) => AgentSpecModificationSignals;

/** Map one usable experience to a MemoryRecord the consolidator can reconcile (default below). */
export type ExperienceToMemoryRecord = (
  experience: AgentExperience,
  index: number
) => MemoryRecord;

/** The spec-improvement (variation) port. Default = the real `proposeAgentSpecModification` (deterministic). */
export type SpecImprover = typeof proposeAgentSpecModification;

/** The consolidation port. Default = the real `reconcileMemory` (deterministic, advisory, proposal-only). */
export type MemoryConsolidator = typeof reconcileMemory;

export interface ImprovementCycleDeps {
  /** Is-due (a). Default has no safe wall-clock-free default, so it is REQUIRED. */
  readonly dueDecider: DueDecider;
  /** Consolidate (b). Defaults to `reconcileMemory`. */
  readonly consolidator?: MemoryConsolidator;
  /** Derive an improved spec (c). Defaults to `proposeAgentSpecModification`. */
  readonly specImprover?: SpecImprover;
  /** Weakness-signal source for (c). Defaults to reading `experience.metadata.weakness`. */
  readonly deriveWeakness?: WeaknessDeriver;
  /** Operator criteria gating which spec changes are even proposed (default-OFF per kind when empty). */
  readonly criteria?: AgentSpecModificationCriteria;
  /** Experience → MemoryRecord mapping for (b). Defaults to {@link defaultExperienceToMemoryRecord}. */
  readonly experienceToMemoryRecord?: ExperienceToMemoryRecord;
  /** Options forwarded to the consolidator (clock + ids — keep deterministic in tests). */
  readonly consolidateOptions?: ReconcileMemoryOptions;
  /** ISO timestamp forwarded to the spec-improver for purity. */
  readonly proposedAt?: string;
  /**
   * Tools registered with the runtime that executes this agent, forwarded to `specImprover`
   * for live fallback selection (`criteria.fallbackSelection: "live"`). Ignored otherwise.
   */
  readonly availableTools?: readonly AgentSpecAvailableTool[];
}

export interface RunImprovementCycleInput {
  readonly agent: DeployedAgent;
  readonly store: AgentExperienceStore;
  readonly deps: ImprovementCycleDeps;
}

// ---------------------------------------------------------------------------
// The orchestrator
// ---------------------------------------------------------------------------

/**
 * Run ONE learning cycle for ONE deployed agent. Returns a {@link CandidateVersion} (the variation) or `null`.
 *
 * Steps:
 *   (a) is-due — via the injected {@link DueDecider}. Not due ⇒ `null` (byte-identical; the agent is untouched).
 *   (b) consolidate — tenant-scoped, execution-graded experience → {@link reconcileMemory} proposal (the "sleep").
 *   (c) derive an improved spec — measured weakness × operator criteria → {@link proposeAgentSpecModification}.
 *
 * Returns `null` (byte-identical default) when: not due, OR no usable (graded) experience, OR nothing was learned
 * (no spec change AND no memory proposal). USABLE = `executedScore` present — ungraded runs never drive the
 * candidate (the one law). Pure: all non-determinism is injected via `deps`.
 */
export function runImprovementCycle(input: RunImprovementCycleInput): CandidateVersion | null {
  const { agent, store, deps } = input;

  // --- (a) is-due ----------------------------------------------------------
  if (!deps.dueDecider(agent).due) {
    return null; // not due ⇒ no candidate, agent unchanged.
  }

  // --- usable experience: tenant-scoped + EXECUTION-GRADED only (the one law) ---
  const tenantExperience = store.read(agent.tenantScope, { agentId: agent.agentId });
  const graded = tenantExperience.filter((e) => typeof e.executedScore === "number");
  if (graded.length === 0) {
    return null; // no usable experience (none / only ungraded) ⇒ no candidate.
  }

  // --- (b) consolidate the graded experience ------------------------------
  const consolidator = deps.consolidator ?? reconcileMemory;
  const toRecord = deps.experienceToMemoryRecord ?? defaultExperienceToMemoryRecord;
  const records = graded.map((e, i) => toRecord(e, i));
  const memoryDelta = consolidator(records, deps.consolidateOptions ?? {});

  // --- (c) derive an improved spec from measured weakness × criteria -------
  const deriveWeakness = deps.deriveWeakness ?? defaultDeriveWeakness;
  const specImprover = deps.specImprover ?? proposeAgentSpecModification;
  const signals = deriveWeakness(graded);
  const criteria = deps.criteria ?? {};
  const availableTools =
    criteria.fallbackSelection === "live"
      ? normalizeAvailableTools(deps.availableTools)
      : undefined;
  const improverOptions =
    deps.proposedAt !== undefined || availableTools !== undefined
      ? {
          ...(deps.proposedAt !== undefined ? { proposedAt: deps.proposedAt } : {}),
          ...(availableTools !== undefined ? { availableTools } : {})
        }
      : undefined;
  const spec = specImprover(
    deployedAgentToSpec(agent),
    signals,
    criteria,
    ...(improverOptions !== undefined ? [improverOptions] : [])
  );

  // --- byte-identical default: nothing learned ⇒ no candidate -------------
  if (spec.changes.length === 0 && memoryDelta.summary.totalProposals === 0) {
    return null;
  }

  const route = extractRoute(spec);
  return {
    protocol: OMEGA_AGENT_IMPROVEMENT_CYCLE_PROTOCOL,
    baseVersion: agent.activeVersion,
    spec,
    memoryDelta,
    ...(route !== undefined ? { route } : {}),
    derivedFromExperienceIds: graded.map(experienceId)
  };
}

// ---------------------------------------------------------------------------
// Defaults (pure, deterministic)
// ---------------------------------------------------------------------------

/**
 * The active spec of a deployed agent rendered as an {@link AgentSpec} the spec-improver can vary. `instructions`
 * is the deployed `spec` string; `version` carries the active version so the proposal's baseline is traceable.
 *
 * EXPORTED because the candidate's `spec` is an `AgentSpecModificationProposal` whose `baselineSpecFingerprint` is
 * computed against EXACTLY this rendering. Phase 3 (`agent-version-promotion.ts`) materialises + gates the
 * candidate via `applyAgentSpecModification(deployedAgentToSpec(agent), candidate.spec, heldOut)`, which throws on
 * any fingerprint mismatch — so Phase 3 MUST reconstruct the identical baseline through this same function.
 */
export function deployedAgentToSpec(agent: DeployedAgent): AgentSpec {
  return {
    id: agent.agentId,
    name: agent.agentId,
    instructions: agent.spec,
    model: "" as ModelName,
    version: agent.activeVersion,
    tools: [...agent.tools]
  };
}

/**
 * Default weakness deriver: reads producer-stamped counts from `experience.metadata.weakness`, summing across the
 * graded window. Absent metadata ⇒ empty signals ⇒ the proposer emits no change (byte-identical). This keeps the
 * REAL proposer running over real, deterministic inputs rather than faking the variation step.
 */
function defaultDeriveWeakness(
  graded: readonly AgentExperience[]
): AgentSpecModificationSignals {
  const toolFailures: Record<string, number> = {};
  const errorClasses: Record<string, number> = {};
  let latencyMsP95: number | undefined;
  let toolCallsPerTurn: number | undefined;

  for (const e of graded) {
    const weakness = readWeakness(e.metadata);
    if (weakness === undefined) continue;
    accumulateCounts(toolFailures, weakness["toolFailures"]);
    accumulateCounts(errorClasses, weakness["errorClasses"]);
    latencyMsP95 = maxDefined(latencyMsP95, asFiniteNumber(weakness["latencyMsP95"]));
    toolCallsPerTurn = maxDefined(toolCallsPerTurn, asFiniteNumber(weakness["toolCallsPerTurn"]));
  }

  return {
    ...(Object.keys(toolFailures).length > 0 ? { toolFailures } : {}),
    ...(Object.keys(errorClasses).length > 0 ? { errorClasses } : {}),
    ...(latencyMsP95 !== undefined ? { latencyMsP95 } : {}),
    ...(toolCallsPerTurn !== undefined ? { toolCallsPerTurn } : {})
  };
}

/**
 * Default experience → MemoryRecord mapping for consolidation. The record content is the run input + outcome; the
 * scope is `agent`; importance reflects the executed score (a failed graded run is a higher-importance lesson).
 * Deterministic: `createdAt`/`updatedAt` come from the experience's own `at`.
 */
function defaultExperienceToMemoryRecord(experience: AgentExperience, index: number): MemoryRecord {
  const id = experienceId(experience, index);
  const score = experience.executedScore ?? 0;
  return {
    id,
    kind: "episodic",
    scope: "agent",
    agentId: experience.agentId,
    content: `[${experience.outcome}] ${experience.input}`,
    tags: [experience.outcome, `v:${experience.version}`],
    importance: score >= 1 ? 0.4 : 0.7,
    createdAt: experience.at,
    updatedAt: experience.at
  };
}

// ---------------------------------------------------------------------------
// Internal helpers (pure)
// ---------------------------------------------------------------------------

/** Stable id for an experience: `traceRef` when present, else deterministic composite. `index` disambiguates ties. */
function experienceId(experience: AgentExperience, index: number): string {
  if (experience.traceRef !== undefined && experience.traceRef !== "") return experience.traceRef;
  return `${experience.version}|${experience.at}|${index}`;
}

/**
 * Pull a model-route change out of the proposal so `route` is extracted, not recomputed. Returns `undefined`
 * unless the change names a meaningful (non-empty) source model: a `DeployedAgent` has no `model` field today, so
 * `deployedAgentToSpec` renders `model: ""` and a route from `""` is semantically empty — surfacing it would be a
 * meaningless artifact. When deployed agents gain a real model, this surfaces the route automatically.
 */
function extractRoute(
  proposal: AgentSpecModificationProposal
): { readonly fromModel: ModelName; readonly toModel: ModelName } | undefined {
  for (const change of proposal.changes) {
    if (change.detail.kind === "adjust_model_route" && change.detail.fromModel !== "") {
      return { fromModel: change.detail.fromModel, toModel: change.detail.toModel };
    }
  }
  return undefined;
}

function readWeakness(metadata: AgentExperience["metadata"]): { [key: string]: unknown } | undefined {
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const weakness = (metadata as { [key: string]: unknown })["weakness"];
  if (weakness === null || typeof weakness !== "object" || Array.isArray(weakness)) return undefined;
  return weakness as { [key: string]: unknown };
}

function accumulateCounts(into: Record<string, number>, raw: unknown): void {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return;
  for (const [key, value] of Object.entries(raw as { [k: string]: unknown })) {
    const n = asFiniteNumber(value);
    if (n !== undefined) into[key] = (into[key] ?? 0) + n;
  }
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function maxDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

function normalizeAvailableTools(
  tools: readonly AgentSpecAvailableTool[] | undefined
): AgentSpecAvailableTool[] | undefined {
  if (tools === undefined) return undefined;
  const seen = new Set<string>();
  const result: AgentSpecAvailableTool[] = [];
  for (const tool of tools) {
    if (typeof tool?.name !== "string" || tool.name.length === 0 || seen.has(tool.name)) continue;
    seen.add(tool.name);
    const readOnly = typeof tool.annotations?.readOnly === "boolean" ? tool.annotations.readOnly : undefined;
    const destructive = typeof tool.annotations?.destructive === "boolean" ? tool.annotations.destructive : undefined;
    const annotations =
      readOnly !== undefined || destructive !== undefined
        ? {
            ...(readOnly !== undefined ? { readOnly } : {}),
            ...(destructive !== undefined ? { destructive } : {})
          }
        : undefined;
    const inputSchema =
      tool.inputSchema !== undefined &&
      tool.inputSchema !== null &&
      typeof tool.inputSchema === "object" &&
      !Array.isArray(tool.inputSchema)
        ? tool.inputSchema
        : undefined;
    result.push({
      name: tool.name,
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      ...(inputSchema !== undefined ? { inputSchema } : {}),
      ...(annotations !== undefined ? { annotations } : {}),
      ...(typeof tool.mutating === "boolean" ? { mutating: tool.mutating } : {})
    });
  }
  return result;
}
