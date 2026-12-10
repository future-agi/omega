/**
 * Runtime tool-skill adapter (`omega-runtime-tool-skill/v0`).
 *
 * Adapts the already-built compounding per-tool MASTERY engine (`./tool-skill.ts`
 * — Beta-posterior confidence, contrast-distilled hints, recipe compile, Thompson
 * bandit, budgeted recall) to the OmegaRuntime agent turn loop.
 *
 * The runtime calls:
 *   - `observeToolOutcome(...)` ONCE per tool call with REAL signals (toolName,
 *     ok, argsKey, turn). The adapter accumulates a per-(tool,argsKey) Beta
 *     posterior so mastery COMPOUNDS across calls, AND — when a failure is later
 *     followed by a success on the SAME tool — feeds that genuine fail→success
 *     CONTRAST PAIR into the engine's `acquire` distiller so a real
 *     pitfall/argument_prior hint is minted (with both call-ids as evidence).
 *   - `recall(...)` BEFORE the model picks args. For each candidate tool with
 *     enough signal, it reads the compounded posterior and the distilled record
 *     and surfaces ONE concise advisory line: a CAUTION ("tends to fail on X — do
 *     Y") for a tool the agent keeps failing, or a CONFIDENCE note for a tool the
 *     agent has mastered. Advisory only — NEVER auto-executed.
 *
 * Default-OFF posture is preserved at the runtime layer: a runtime that never
 * constructs a RuntimeToolSkill is byte-identical to today. This adapter is PURE
 * and deterministic given identical options + identical observe sequences — it
 * threads an injected clock/id/embedder into the engine and never calls Date.now
 * / Math.random itself.
 *
 * HONEST CAVEAT: this is a real FRAMEWORK capability (a real agent reuses what it
 * learned about its own tools across turns). It is NOT a benchmark score lever:
 * the benchmark anti-leak harness HASHES tool results into generic noise, so
 * per-tool mastery does not transfer to a fresh benchmark task.
 */

import { cosineSimilarity } from "@omega/memory/machinery";
import {
  acquire,
  compile,
  createToolSkillRecord,
  prune,
  recall as recallRecord,
  reinforce,
  thompsonPick,
  type ArgPriors,
  type CompileEvent,
  type OmegaToolSkillRecord,
  type RecallPacket,
  type SyncEmbedder,
  type ToolCallEvent,
  type ToolSkillPorts
} from "./tool-skill.js";
import type { ToolUseDefectKind } from "./tool-use-eval.js";
import type { JsonObject, JsonValue, ToolName } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol
// ---------------------------------------------------------------------------

export const OMEGA_RUNTIME_TOOL_SKILL_PROTOCOL = "omega-runtime-tool-skill/v0" as const;

// ---------------------------------------------------------------------------
// Public contract (mirrors RuntimeCuriosity's shape)
// ---------------------------------------------------------------------------

/** Options for `new RuntimeToolSkill(options)`, the component behind `OmegaRuntimeOptions.toolSkill`. */
export interface RuntimeToolSkillOptions {
  /**
   * How many outcomes a tool must have recorded before recall says anything about it, so a few calls
   * do not produce hints.
   *
   * @default 3
   */
  readonly minObservationsForHint?: number;
  /**
   * The estimated success rate (0 to 1) at or below which recall warns that a tool tends to fail.
   *
   * @default 0.5
   */
  readonly cautionBelowMastery?: number;
  /**
   * The estimated success rate (0 to 1) at or above which recall notes that a tool is reliable. Keep it
   * above `cautionBelowMastery`.
   *
   * @default 0.85
   */
  readonly confidenceAboveMastery?: number;
  /**
   * When true, suppress positive `"is RELIABLE"` confidence hints and emit only cautions for failing
   * tools, avoiding per-turn prompt churn that invalidates KV prefix caches on long healthy runs.
   *
   * @default false
   */
  readonly cautionsOnly?: boolean;
  /**
   * The embedder used to merge similar scenarios. When absent, a built-in deterministic embedder (no
   * I/O). Inject one to make tests fully deterministic.
   */
  readonly injectedEmbedder?: SyncEmbedder;
  /** Injected monotonic clock (engine hint ids). Absent ⇒ a pure internal counter. */
  readonly injectedClock?: () => number;
  /** Injected id generator (engine hint ids). Absent ⇒ a pure internal counter. */
  readonly injectedId?: () => string;
}

/** One tool call's outcome, reported to `RuntimeToolSkill.observeToolOutcome`. */
export interface ToolOutcomeInput {
  /** The name of the tool that was called. */
  readonly toolName: ToolName;
  /** True when the call succeeded. */
  readonly ok: boolean;
  /** A stable key for this call's argument shape, such as the sorted argument names or a hash. */
  readonly argsKey: string;
  /** The turn number of the call. */
  readonly turn: number;
  /**
   * The goal or subgoal this call served. When set, hints about the tool are filed under it; when
   * absent, under a placeholder (`using <tool>`).
   */
  readonly scenario?: string;
  /**
   * This call's actual arguments, not only `argsKey`. On a failure they are kept as the failed
   * arguments; on a success, as the corrected ones when `correctedArgs` is absent. When absent, only
   * `argsKey` is kept.
   */
  readonly args?: JsonObject;
  /**
   * For a failed call, why it failed, in words (from an eval or the model). It is added to the hint as
   * `(reason: ...)`.
   */
  readonly failureReason?: string;
  /**
   * For a failed call, the defect kind from a tool-use eval: `redundant` or `missing` produce an
   * argument hint, anything else a pitfall hint. When absent, a pitfall hint.
   */
  readonly defect?: ToolUseDefectKind;
  /**
   * For a successful call, the corrected arguments. After an earlier failure of the same tool, they are
   * the "do this instead" half of the hint, and they seed the example argument values recall shows.
   * When absent, `args` is used, then `argsKey`.
   */
  readonly correctedArgs?: JsonObject;
}

export interface ToolSkillRecallResult {
  /**
   * A single advisory line summarizing what the agent has learned about the most
   * relevant candidate tool (highest-mastery recipe / a caution). Undefined when
   * no candidate has enough signal to say anything useful. Kept for back-compat —
   * callers that only want a one-line note ignore `packet`.
   */
  readonly hint?: string;
  /**
   * The FULL engine RecallPacket for the top (most-decisive) candidate tool: the
   * budgeted highlights, compiled recipes, and argPriors the engine distilled from
   * genuine fail→success contrasts. Present only when that tool has a distilled
   * record (i.e. a real fail→success pair fed it). Absent when the advisory is a
   * pure Beta-mean caution/confidence with no distilled record yet — so the
   * default (no deep inputs) path returns no packet, exactly as before.
   */
  readonly packet?: RecallPacket;
  /** The candidate tool names that had enough signal to be considered. */
  readonly recalledFor: readonly string[];
}

// ---------------------------------------------------------------------------
// Legible mastery summary (the READABLE projection of the learned state)
// ---------------------------------------------------------------------------

/**
 * The recent direction of an agent's competence with a tool, derived from the
 * tail of its raw outcomes (NOT the lifetime Beta mean):
 *   - 'new'       — too few recent outcomes to call a direction.
 *   - 'improving' — the recent half succeeded notably more than the older half.
 *   - 'declining' — the recent half failed notably more than the older half.
 *   - 'stable'    — no notable change between the two halves.
 */
export type ToolMasteryTrend = "improving" | "declining" | "stable" | "new";

/**
 * A human-legible competence snapshot for ONE tool, aggregated across every
 * arg-shape the agent used it with. This is what a `/skills` chat view renders so
 * a user can SEE the agent getting better (or worse) at each tool.
 */
export interface ToolMasterySummary {
  readonly tool: string;
  /** Beta posterior mean 0..1 (alpha/(alpha+beta)); the calibrated success rate. */
  readonly mastery: number;
  /** Total successful outcomes across all arg-shapes of this tool. */
  readonly successes: number;
  /** Total failed outcomes across all arg-shapes of this tool. */
  readonly failures: number;
  /** Recent direction of competence (see {@link ToolMasteryTrend}). */
  readonly trend: ToolMasteryTrend;
  /**
   * Up to ~3 short, human-readable distilled recipe / pitfall lines the agent
   * learned about this tool (from genuine fail→success contrasts). May be empty
   * when nothing has been distilled yet.
   */
  readonly recipes: readonly string[];
}

/**
 * The full legible projection of the tool-skill engine's learned state: the total
 * observation count and a per-tool competence snapshot, sorted by observations
 * (the tools the agent has used most appear first). Pure + deterministic.
 */
export interface ToolSkillSummary {
  readonly observations: number;
  readonly tools: readonly ToolMasterySummary[];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_MIN_OBSERVATIONS = 3;
const DEFAULT_CAUTION_BELOW = 0.5;
const DEFAULT_CONFIDENCE_ABOVE = 0.85;
const PRUNE_EVERY_REINFORCES = 8;
const COMPILE_CONFIRMATIONS = 3;
const COMPILE_EVENT_WINDOW = 32;

/**
 * How many of the most-recent raw outcomes per tool are retained to derive a
 * legible mastery TREND for `summary()`. A small window so the trend reflects the
 * AGENT'S RECENT behavior with the tool, not its lifetime average.
 */
const RECENT_WINDOW = 8;
/**
 * Minimum recent outcomes before a directional ('improving'/'declining') trend is
 * reported instead of 'stable'/'new'. Below this we lack the two comparable halves
 * needed to call a direction honestly.
 */
const TREND_MIN_OBSERVATIONS = 4;

// ---------------------------------------------------------------------------
// Per-tool compounding mastery (Beta posterior over raw outcomes)
// ---------------------------------------------------------------------------

interface ToolMastery {
  /** Beta(alpha,beta): alpha grows on success, beta on failure. Prior (1,1). */
  alpha: number;
  beta: number;
  /** Total recorded outcomes (alpha+beta-2). */
  observations: number;
  /**
   * A bounded ring of the most recent raw outcomes (true=success), oldest→newest,
   * capped at RECENT_WINDOW. Used PURELY to derive a legible mastery TREND for the
   * `summary()` view — it does not influence the Beta posterior, recall, or any
   * existing behavior. Additive: a runtime that never calls `summary()` is
   * unaffected.
   */
  recent: boolean[];
  /** The argsKey of the most recent SUCCESS (the "do Y" recipe to surface). */
  lastSuccessArgsKey?: string;
  /** The argsKey of the most recent FAILURE (the "fails on X" to surface). */
  lastFailureArgsKey?: string;
  /**
   * A pending unpaired failure awaiting a later success (for contrast distillation).
   * Carries the REAL deep signals when the runtime provided them (scenario, args,
   * reason, defect); they are undefined in the pre-deepening path and the distiller
   * then falls back to the placeholder scenario + `{ argsKey }`.
   */
  pendingFailure?: PendingFailure;
}

/** A captured, unpaired failure awaiting a later success on the same tool. */
interface PendingFailure {
  readonly argsKey: string;
  readonly callId: string;
  /** The real turn goal at failure time (deep). Undefined ⇒ placeholder used. */
  readonly scenario?: string;
  /** The real failed arg map (deep). Undefined ⇒ `{ argsKey }` used. */
  readonly args?: JsonObject;
  /** The real failure reason (deep). Undefined ⇒ no reason clause. */
  readonly failureReason?: string;
  /** The eval defect kind (deep). Undefined ⇒ pitfall hint kind. */
  readonly defect?: ToolUseDefectKind;
}

/** Engine ids that were actually surfaced to the model for a tool on recall. */
interface PendingRecall {
  readonly hintIds: readonly string[];
  readonly recipeIds: readonly string[];
  readonly scenario: string;
}

/**
 * Beta-posterior mean = alpha / (alpha + beta). Pure. Exported so the
 * caution/confidence boundary is directly unit-testable without reaching into
 * private state.
 */
export function masteryMean(alpha: number, beta: number): number {
  const denom = alpha + beta;
  if (denom <= 0) return 0.5;
  return alpha / denom;
}

// ---------------------------------------------------------------------------
// Default deterministic ports (pure; no Date.now / Math.random / IO)
// ---------------------------------------------------------------------------

/**
 * A deterministic char-sum embedder for scenario dedup. Same string → identical
 * vector; different strings → (almost surely) different vectors. Pure. Exported
 * for direct testability.
 */
export function defaultToolSkillEmbedder(): SyncEmbedder {
  return {
    embed(text: string): readonly number[] {
      const dim = 8;
      const vec = new Array<number>(dim).fill(0);
      for (let i = 0; i < text.length; i += 1) {
        const idx = i % dim;
        vec[idx] = ((vec[idx] ?? 0) + text.charCodeAt(i)) % 256;
      }
      return vec;
    }
  };
}

// ---------------------------------------------------------------------------
// RuntimeToolSkill
// ---------------------------------------------------------------------------

export class RuntimeToolSkill {
  readonly protocol = OMEGA_RUNTIME_TOOL_SKILL_PROTOCOL;

  private readonly minObservationsForHint: number;
  private readonly cautionBelowMastery: number;
  private readonly confidenceAboveMastery: number;
  private readonly cautionsOnly: boolean;
  private readonly embedder: SyncEmbedder;
  private readonly ports: ToolSkillPorts;

  /** Compounding per-tool Beta posterior over raw outcomes. */
  private readonly mastery = new Map<ToolName, ToolMastery>();
  /** Distilled engine records (hints/recipes from genuine fail→success pairs). */
  private readonly records = new Map<ToolName, OmegaToolSkillRecord>();
  /** Recalled packet ids awaiting the later real outcome for that tool. */
  private readonly pendingRecalls = new Map<ToolName, PendingRecall>();
  /** Bounded raw firing log used by the engine's ACT-R `compile` pass. */
  private readonly compileEvents = new Map<ToolName, CompileEvent[]>();
  /**
   * The REAL scenario most recently distilled for a tool (the genuine turn goal
   * from a fail→success pair). Used as the recall sub-goal so the packet retrieves
   * by the learned context, not the placeholder. Falls back to `using <tool>`.
   */
  private readonly scenarios = new Map<ToolName, string>();

  private _observations = 0;
  private _reinforcesSincePrune = 0;
  /** Pure monotonic counters backing the default clock/id (no wall-clock). */
  private _seq = 0;

  constructor(options: RuntimeToolSkillOptions = {}) {
    this.minObservationsForHint = Math.max(1, options.minObservationsForHint ?? DEFAULT_MIN_OBSERVATIONS);
    this.cautionBelowMastery = options.cautionBelowMastery ?? DEFAULT_CAUTION_BELOW;
    this.confidenceAboveMastery = options.confidenceAboveMastery ?? DEFAULT_CONFIDENCE_ABOVE;
    this.cautionsOnly = options.cautionsOnly === true;
    this.embedder = options.injectedEmbedder ?? defaultToolSkillEmbedder();

    const clock = options.injectedClock ?? (() => (this._seq += 1));
    const newId = options.injectedId ?? (() => `rts-${(this._seq += 1).toString()}`);
    this.ports = {
      clock,
      newId,
      embedder: this.embedder,
      // Used only by thompsonPick as a deterministic tie-breaker in recall.
      rng: { next: () => 0.5 }
    };
  }

  /** Total outcomes recorded across all tools. */
  get observations(): number {
    return this._observations;
  }

  /**
   * Record ONE tool-call outcome. Per-(tool) mastery COMPOUNDS via the Beta
   * posterior, and a genuine failure→later-success contrast pair is distilled
   * into a real engine hint. NEVER throws — fail-soft no-op on any error.
   */
  observeToolOutcome(input: ToolOutcomeInput): void {
    try {
      const tool = input.toolName;
      const recalled = this.pendingRecalls.get(tool);
      const activeHintIds = recalled?.hintIds ?? [];
      const activeRecipeIds = recalled?.recipeIds ?? [];
      const recalledIds = [...activeHintIds, ...activeRecipeIds];
      if (recalledIds.length > 0) {
        this.reinforceRecalled(tool, recalledIds, input.ok);
        this.pendingRecalls.delete(tool);
      }

      const m = this.mastery.get(tool) ?? { alpha: 1, beta: 1, observations: 0, recent: [] };

      // Record this raw outcome in the bounded recent ring (legible-trend signal
      // only; never feeds the posterior). Oldest is dropped past the window.
      m.recent.push(input.ok);
      if (m.recent.length > RECENT_WINDOW) m.recent.shift();

      if (input.ok) {
        m.alpha += 1;
        m.lastSuccessArgsKey = input.argsKey;
        // If there was an unpaired earlier failure on this tool, we now have a
        // genuine fail→success CONTRAST PAIR. Feed it to the engine's distiller so
        // a real pitfall hint (with both call-ids as evidence) compounds.
        const pending = m.pendingFailure;
        if (pending !== undefined) {
          this.distillContrast(tool, pending, input);
          delete m.pendingFailure;
        }
      } else {
        m.beta += 1;
        m.lastFailureArgsKey = input.argsKey;
        // Remember the most recent unpaired failure so a later success can pair
        // with it. callId is derived purely from the monotonic sequence. The deep
        // signals (real scenario/args/reason/defect) are carried ONLY when the
        // runtime provided them; conditional spread keeps the field absent (not
        // `undefined`) under exactOptionalPropertyTypes, so the placeholder path
        // stays byte-identical.
        m.pendingFailure = {
          argsKey: input.argsKey,
          callId: `fail-${(this._seq += 1).toString()}`,
          ...(input.scenario !== undefined ? { scenario: input.scenario } : {}),
          ...(input.args !== undefined ? { args: input.args } : {}),
          ...(input.failureReason !== undefined ? { failureReason: input.failureReason } : {}),
          ...(input.defect !== undefined ? { defect: input.defect } : {})
        };
      }
      m.observations += 1;
      this.mastery.set(tool, m);
      this._observations += 1;
      this.recordCompileEvent(tool, input, activeHintIds, recalled?.scenario);
    } catch {
      // Fail-soft: a low-priority background organ must never break the turn loop.
    }
  }

  /**
   * Read the compounded mastery for the candidate tools and surface ONE advisory
   * line about the single MOST-decisive tool: a CAUTION for a tool the agent keeps
   * failing (with the corrected recipe when one is known), else a CONFIDENCE note
   * for a tool it has mastered. Returns no hint when no candidate has enough
   * signal. NEVER throws — fail-soft empty result on any error.
   */
  recall(input: { candidateTools: readonly string[]; turn: number }): ToolSkillRecallResult {
    try {
      const recalledFor: string[] = [];
      // Rank candidates by DECISIVENESS: distance of the posterior mean from the
      // neutral 0.5, weighted toward cautions (a likely-failing tool is the most
      // valuable thing to warn about). Deterministic tie-break by tool name.
      type Scored = { tool: ToolName; mean: number; decisiveness: number; isCaution: boolean };
      const scored: Scored[] = [];

      for (const tool of input.candidateTools) {
        const m = this.mastery.get(tool);
        if (m === undefined || m.observations < this.minObservationsForHint) continue;
        recalledFor.push(tool);
        const mean = masteryMean(m.alpha, m.beta);
        const isCaution = mean <= this.cautionBelowMastery;
        const isConfidence = !this.cautionsOnly && mean >= this.confidenceAboveMastery;
        if (!isCaution && !isConfidence) continue; // in the neutral band — say nothing
        // Cautions get a +1 decisiveness bonus so a failing tool always outranks a
        // mastered one when both are present.
        const decisiveness = Math.abs(mean - 0.5) + (isCaution ? 1 : 0);
        scored.push({ tool, mean, decisiveness, isCaution });
      }

      if (scored.length === 0) {
        return { recalledFor };
      }

      scored.sort((a, b) => {
        if (b.decisiveness !== a.decisiveness) return b.decisiveness - a.decisiveness;
        return a.tool.localeCompare(b.tool);
      });

      const top = this.pickTopScored(scored);
      const m = this.mastery.get(top.tool)!;
      const hint = top.isCaution
        ? this.renderCaution(top.tool, top.mean, m)
        : this.renderConfidence(top.tool, top.mean, m);

      // DEEP: surface the FULL engine packet (compiled recipes + argPriors +
      // budgeted highlights) for the top tool, not just the one-line hint. Present
      // only when a distilled record exists (a genuine fail→success pair fed it);
      // absent in the pure-Beta-mean path so the default behavior is unchanged.
      const packet = this.packetFor(top.tool, this.scenarioFor(top.tool), 3);
      this.rememberRecall(top.tool, packet);

      return {
        hint,
        ...(packet !== null ? { packet } : {}),
        recalledFor
      };
    } catch {
      return { recalledFor: [] };
    }
  }

  /**
   * Project the learned state into a READABLE per-tool mastery snapshot — what a
   * `/skills` chat view renders so a user can SEE the agent getting better at each
   * tool. PURE + deterministic; NEVER throws (fail-soft empty summary on any
   * error). Tools are sorted by total observations descending (then tool name) so
   * the most-exercised tools lead.
   */
  summary(): ToolSkillSummary {
    try {
      const tools: ToolMasterySummary[] = [];
      for (const [tool, m] of this.mastery) {
        // Raw successes/failures derive from the Beta posterior minus its (1,1)
        // uniform prior — these are the genuine observed counts.
        const successes = Math.max(0, m.alpha - 1);
        const failures = Math.max(0, m.beta - 1);
        tools.push({
          tool,
          mastery: masteryMean(m.alpha, m.beta),
          successes,
          failures,
          trend: this.trendFor(m),
          recipes: this.recipeLinesFor(tool)
        });
      }
      // Most-used tools first; deterministic tie-break by tool name.
      tools.sort((a, b) => {
        const aObs = a.successes + a.failures;
        const bObs = b.successes + b.failures;
        if (bObs !== aObs) return bObs - aObs;
        return a.tool.localeCompare(b.tool);
      });
      return { observations: this._observations, tools };
    } catch {
      return { observations: 0, tools: [] };
    }
  }

  /**
   * Derive a legible TREND from the tail of a tool's recent raw outcomes: compare
   * the success rate of the newer half to the older half. Returns 'new' until we
   * have enough recent signal to split into two comparable halves.
   */
  private trendFor(m: ToolMastery): ToolMasteryTrend {
    const recent = m.recent;
    if (recent.length < TREND_MIN_OBSERVATIONS) return "new";
    const mid = Math.floor(recent.length / 2);
    const older = recent.slice(0, mid);
    const newer = recent.slice(mid);
    if (older.length === 0 || newer.length === 0) return "stable";
    const rate = (xs: readonly boolean[]): number =>
      xs.reduce((acc, ok) => acc + (ok ? 1 : 0), 0) / xs.length;
    const delta = rate(newer) - rate(older);
    // A modest deadband so noise (a single flip) does not read as a direction.
    const THRESHOLD = 0.2;
    if (delta >= THRESHOLD) return "improving";
    if (delta <= -THRESHOLD) return "declining";
    return "stable";
  }

  /**
   * Surface up to 3 short, human-readable distilled recipe / pitfall lines for a
   * tool from its engine record (the genuine fail→success contrast hints). Indexed
   * by the learned scenario. Empty when nothing has been distilled yet.
   */
  private recipeLinesFor(tool: ToolName): readonly string[] {
    const packet = this.packetFor(tool, this.scenarioFor(tool), 3);
    if (packet === null) return [];
    return [
      ...packet.highlights.map((h) => h.text),
      ...packet.recipes.map((r) => this.renderRecipeLine(r))
    ].slice(0, 3);
  }

  private pickTopScored<T extends { tool: ToolName; decisiveness: number }>(scored: readonly T[]): T {
    const top = scored[0]!;
    const tied = scored.filter((s) => s.decisiveness === top.decisiveness);
    if (tied.length <= 1) return top;
    const picked = thompsonPick(tied.map((s) => s.tool), this.records, this.ports.rng);
    return tied.find((s) => s.tool === picked) ?? top;
  }

  // -------------------------------------------------------------------------
  // Internal: contrast distillation into the engine record
  // -------------------------------------------------------------------------

  private distillContrast(tool: ToolName, failure: PendingFailure, success: ToolOutcomeInput): void {
    const existing = this.records.get(tool) ?? createToolSkillRecord(tool);

    // SCENARIO: prefer the genuine turn goal from either half of the contrast; fall
    // back to the placeholder when neither was supplied (pre-deepening behavior).
    const scenario = success.scenario ?? failure.scenario ?? `using ${tool}`;

    // ARGS: prefer the REAL arg maps the runtime captured; fall back to the
    // display-only `{ argsKey }` so the placeholder path is byte-identical.
    const failArgs: JsonObject = failure.args ?? { argsKey: failure.argsKey };
    const correctedArgs: JsonObject =
      success.correctedArgs ?? success.args ?? { argsKey: success.argsKey };

    // The engine's `acquire` uses the defect to choose argument_prior vs pitfall and
    // weaves the failureReason into the hint text. Conditional spread keeps these
    // fields ABSENT (not `undefined`) when the runtime did not supply them, so the
    // distilled hint is byte-identical to today in the placeholder path.
    const failEvent: ToolCallEvent = {
      traceId: `rts-trace`,
      callId: failure.callId,
      toolName: tool,
      outcome: "failure",
      scenario,
      args: failArgs,
      ...(failure.failureReason !== undefined ? { failureReason: failure.failureReason } : {}),
      ...(failure.defect !== undefined ? { defect: failure.defect } : {})
    };
    const successCallId = `ok-${(this._seq += 1).toString()}`;
    const successEvent: ToolCallEvent = {
      traceId: `rts-trace`,
      callId: successCallId,
      toolName: tool,
      outcome: "success",
      scenario,
      args: correctedArgs,
      // `correctedArgs` is the engine's typed slot for the corrected arg map; it
      // lets a real deployment build argument_prior hints from the success half.
      correctedArgs
    };

    let updated = acquire(tool, [failEvent, successEvent], existing, this.ports);

    // ARG PRIORS: `acquire` mints HINTS but never writes argPriors. When the
    // runtime gave us a real corrected arg map, fold each corrected arg's value
    // into the record's argPriors as a sample (deduped, capped) so a later recall
    // packet surfaces the LEARNED correction as a per-arg prior — not just prose.
    // The failure's defect (when present) is recorded as the per-arg CONSTRAINT so
    // the engine's recall (which gates priors on `constraint !== undefined OR
    // samples.length >= 2`) surfaces the learned prior immediately on the first
    // genuine correction. Skipped entirely when no real corrected args exist
    // (placeholder path) so the default behavior is byte-identical.
    if (success.correctedArgs !== undefined || success.args !== undefined) {
      const constraint = failure.defect !== undefined ? `corrected after '${failure.defect}' defect` : undefined;
      updated = this.foldArgPriors(updated, correctedArgs, constraint);
    }

    this.records.set(tool, updated);
    this.scenarios.set(tool, scenario);
  }

  private reinforceRecalled(tool: ToolName, ids: readonly string[], ok: boolean): void {
    const existing = this.records.get(tool);
    if (existing === undefined) return;

    let updated = existing;
    let changed = 0;
    for (const id of ids) {
      const next = reinforce(updated, id, ok);
      if (next !== updated) changed += 1;
      updated = next;
    }
    if (changed === 0) return;

    this.records.set(tool, updated);
    this._reinforcesSincePrune += changed;
    if (this._reinforcesSincePrune >= PRUNE_EVERY_REINFORCES) {
      this.pruneRecords();
    }
  }

  private pruneRecords(): void {
    for (const [tool, record] of this.records) {
      const pruned = prune(record);
      if (pruned !== record) {
        this.records.set(tool, pruned);
      }
    }
    this._reinforcesSincePrune = 0;
  }

  private recordCompileEvent(
    tool: ToolName,
    input: ToolOutcomeInput,
    activeHintIds: readonly string[],
    recalledScenario?: string
  ): void {
    const scenarioKey = input.scenario ?? recalledScenario ?? this.scenarioFor(tool);
    const event: CompileEvent = {
      toolName: tool,
      scenarioKey,
      argTemplate: this.argsForCompile(input),
      success: input.ok,
      activeHintIds
    };
    const events = [...(this.compileEvents.get(tool) ?? []), event];
    if (events.length > COMPILE_EVENT_WINDOW) {
      events.splice(0, events.length - COMPILE_EVENT_WINDOW);
    }
    this.compileEvents.set(tool, events);

    const existing = this.records.get(tool);
    const base = existing ?? createToolSkillRecord(tool);
    const compiled = compile(base, events, {
      k: COMPILE_CONFIRMATIONS,
      newId: () => this.nextRecipeId()
    });
    if (compiled !== base) {
      this.records.set(tool, compiled);
      if (!this.scenarios.has(tool)) {
        this.scenarios.set(tool, scenarioKey);
      }
    }
  }

  private argsForCompile(input: ToolOutcomeInput): JsonObject {
    return input.correctedArgs ?? input.args ?? { argsKey: input.argsKey };
  }

  private nextRecipeId(): string {
    return `${this.ports.newId()}-recipe-${(this._seq += 1).toString()}`;
  }

  /**
   * Fold a corrected arg map into a record's argPriors: append each value as a
   * sample under its arg name (deduped by stable serialization, hard-capped at 4
   * samples to bound growth). PURE/deterministic; returns a new record. The engine
   * recall surfaces a prior once it has >=2 samples or a constraint.
   */
  private foldArgPriors(
    record: OmegaToolSkillRecord,
    correctedArgs: JsonObject,
    constraint?: string
  ): OmegaToolSkillRecord {
    const SAMPLE_CAP = 4;
    const nextPriors: ArgPriors = { ...record.argPriors };
    let changed = false;
    for (const [argName, value] of Object.entries(correctedArgs)) {
      const existingPrior = nextPriors[argName];
      const samples: JsonValue[] = existingPrior !== undefined ? [...existingPrior.samples] : [];
      const serialized = JSON.stringify(value);
      const already = samples.some((s) => JSON.stringify(s) === serialized);
      if (!already) {
        samples.push(value);
        if (samples.length > SAMPLE_CAP) samples.shift();
        changed = true;
      }
      // Keep the most specific constraint we know: a freshly-derived one wins,
      // else preserve any existing constraint.
      const effectiveConstraint = constraint ?? existingPrior?.constraint;
      if (effectiveConstraint !== existingPrior?.constraint) changed = true;
      nextPriors[argName] =
        effectiveConstraint !== undefined ? { samples, constraint: effectiveConstraint } : { samples };
    }
    if (!changed) return record;
    return { ...record, argPriors: nextPriors };
  }

  /** The recall sub-goal scenario for a tool: the learned one, else the placeholder. */
  private scenarioFor(tool: ToolName): string {
    return this.scenarios.get(tool) ?? `using ${tool}`;
  }

  // -------------------------------------------------------------------------
  // Internal: recall packet from the distilled record (engine-backed)
  // -------------------------------------------------------------------------

  /**
   * Pull the engine's budgeted recall packet for a tool (or null when no record).
   * `maxHighlights` defaults to 1 (the caution one-liner only needs the top hint);
   * the public recall passes the full budget (3) so recipes/argPriors/all hints are
   * exposed to the caller.
   */
  private packetFor(tool: ToolName, scenario: string, maxHighlights = 1): RecallPacket | null {
    const record = this.records.get(tool);
    if (record === undefined) return null;
    if (record.hints.length === 0 && record.recipes.length === 0 && Object.keys(record.argPriors).length === 0) {
      return null;
    }
    const subGoalEmbedding = this.embedder.embed(scenario);
    // cosineSimilarity reference keeps the engine's embedding contract honest even
    // though recallRecord uses a keyword proxy internally.
    void cosineSimilarity(subGoalEmbedding, subGoalEmbedding);
    return recallRecord(record, subGoalEmbedding, { maxHighlights });
  }

  private rememberRecall(tool: ToolName, packet: RecallPacket | null): void {
    if (packet === null) {
      this.pendingRecalls.delete(tool);
      return;
    }
    const hintIds = packet.highlights.map((h) => h.id);
    const recipeIds = packet.recipes.map((r) => r.id);
    if (hintIds.length === 0 && recipeIds.length === 0) {
      this.pendingRecalls.delete(tool);
      return;
    }
    this.pendingRecalls.set(tool, {
      hintIds,
      recipeIds,
      scenario: this.scenarioFor(tool)
    });
  }

  private renderRecipeLine(recipe: RecallPacket["recipes"][number]): string {
    const firstStep = recipe.steps[0];
    const args = firstStep !== undefined ? JSON.stringify(firstStep.argTemplate) : "{}";
    return `RECIPE: In scenario '${recipe.scenario}', call '${firstStep?.tool ?? "tool"}' with args ${args}.`;
  }

  // -------------------------------------------------------------------------
  // Internal: hint rendering
  // -------------------------------------------------------------------------

  private renderCaution(tool: ToolName, mean: number, m: ToolMastery): string {
    const rate = Math.round(mean * 100);
    const onX = m.lastFailureArgsKey !== undefined ? ` on args \`${m.lastFailureArgsKey}\`` : "";
    // Prefer the distilled engine hint text (the real "do Y" recipe) when present.
    // Index by the LEARNED scenario when one exists (falls back to the placeholder
    // `using <tool>` in the pre-deepening path, so the rendered text is unchanged).
    const packet = this.packetFor(tool, this.scenarioFor(tool));
    const recipe = packet?.highlights[0]?.text;
    const doY =
      recipe !== undefined
        ? ` Learned fix: ${recipe}`
        : m.lastSuccessArgsKey !== undefined
          ? ` What worked before: args \`${m.lastSuccessArgsKey}\`.`
          : "";
    return (
      `[TOOL-SKILL] "${tool}" tends to FAIL${onX} (success ~${rate}% over ${m.observations} calls). ` +
      `Reconsider the arguments before calling it again.${doY}`
    );
  }

  private renderConfidence(tool: ToolName, mean: number, m: ToolMastery): string {
    const rate = Math.round(mean * 100);
    const recipe =
      m.lastSuccessArgsKey !== undefined ? ` Proven recipe: args \`${m.lastSuccessArgsKey}\`.` : "";
    return (
      `[TOOL-SKILL] "${tool}" is RELIABLE (success ~${rate}% over ${m.observations} calls). ` +
      `Reuse the working pattern.${recipe}`
    );
  }
}

// ---------------------------------------------------------------------------
// Pure renderer — a compact human-readable mastery block for a /skills view
// ---------------------------------------------------------------------------

/** Map a trend to a single legible glyph for the one-line summary. */
function trendGlyph(trend: ToolMasteryTrend): string {
  switch (trend) {
    case "improving":
      return "▲"; // ▲
    case "declining":
      return "▼"; // ▼
    case "stable":
      return "▬"; // ▬
    case "new":
      return "·"; // ·
  }
}

/**
 * Format a {@link ToolSkillSummary} into a compact, human-readable block suitable
 * for a chat `/skills` view — one line per tool, e.g.
 *
 *   bash  mastery 0.82 ▲  (41✓/9✗)  · recipe: prefer absolute paths
 *
 * The empty state renders a single friendly line. PURE + deterministic; never
 * throws (fail-soft to the friendly empty line on any error).
 */
export function renderToolSkillSummary(summary: ToolSkillSummary): string {
  const EMPTY = "No tool mastery learned yet.";
  try {
    if (summary.tools.length === 0) return EMPTY;
    const lines: string[] = [];
    for (const t of summary.tools) {
      const mastery = t.mastery.toFixed(2);
      const glyph = trendGlyph(t.trend);
      let line = `${t.tool}  mastery ${mastery} ${glyph}  (${t.successes.toString()}✓/${t.failures.toString()}✗)`;
      // Surface the first distilled recipe/pitfall inline when one exists.
      const firstRecipe = t.recipes[0];
      if (firstRecipe !== undefined && firstRecipe.length > 0) {
        line += `  · recipe: ${firstRecipe}`;
      }
      lines.push(line);
    }
    return lines.join("\n");
  } catch {
    return EMPTY;
  }
}
