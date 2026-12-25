import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import type { ExperimentVariant } from "./experiment.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * Imagination component (`omega-imagination/v0`).
 *
 * Discovery comes from IMAGINING — bold theories WITHOUT proof, challenging the unknown.
 * This is distinct from curiosity (`curiosity.ts`), which detects GAPS in the KNOWN.
 * Imagination GENERATES bold CONJECTURES BEYOND the known: proposals that are unproven,
 * potentially wrong, and precisely because of that, worth testing.
 *
 * Grounded in:
 *   - Popper's conjecture-and-refutation: a conjecture does not need proof to be proposed;
 *     it needs to be FALSIFIABLE to be worth testing. Imagination generates; experiment refutes.
 *   - Koestler's bisociation: creative insight comes from connecting two independent matrices
 *     of thought (knowledge items from different domains). The COMBINATION structure implements
 *     this: pair two knowledge items → a conjecture citing both.
 *   - Analogical transfer: a structural pattern from a source domain may hold in a target
 *     domain. The ANALOGY structure implements this: map a known pattern cross-domain.
 *   - Counterfactual / "what-if-not" reasoning: negate or relax an assumption. The
 *     COUNTERFACTUAL structure implements this: challenge a stated assumption by asking
 *     "what if NOT X?", opening the possibility space beyond the known.
 *   - Divergent thinking: generate many candidate conjectures; interestingness + testability
 *     (NOT proof/plausibility) determines which to pursue first.
 *
 * The imagine → conjecture → experiment arc: conjectures feed `experiment.ts` via
 * `conjectureToExperimentVariant`. An agent that imagines and never tests wastes the component;
 * an agent that tests without imagining is reactive. Both halves are required.
 *
 * Design constraints (match the house posture — same as curiosity/context-rot):
 *   - DEFAULT-OFF: nothing here runs unless a caller explicitly invokes it. No hot-path hooks,
 *     no auto-execution. The component PROPOSES conjectures; testing is an INJECTED port the caller
 *     owns and gates.
 *   - DETERMINISTIC + PURE structure: the three conjecture STRUCTURES (combination/analogy/
 *     counterfactual), the interestingness/testability SCORES, the ranking, and the experiment
 *     bridge are all pure functions of their inputs. The MODEL TEXT (the actual conjecture
 *     sentence) is an INJECTED port — callers supply a `ConjectureTextGenerator` or use the
 *     built-in deterministic template generator. Structure is testable without any LLM.
 *   - ADVISORY, never authoritative: conjectures are PROPOSALS with provenance + scores; they
 *     are NOT beliefs, NOT facts. Status is always "conjecture".
 *   - NOT BY PROOF: ranking is by interestingness × testability, explicitly NOT by
 *     plausibility or prior probability. A bold unproven-but-testable conjecture outranks a
 *     safe obvious one. This is the defining design choice.
 */
export const OMEGA_IMAGINATION_PROTOCOL = "omega-imagination/v0" as const;

/** Default cap on conjectures generated per `imagine` call (highest-ranked first). */
export const IMAGINATION_DEFAULT_MAX_CONJECTURES = 24;
/** Default minimum interestingness score for a conjecture to be returned. */
export const IMAGINATION_DEFAULT_MIN_INTERESTINGNESS = 0.05;

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

/**
 * The three deterministic imagination structures. Each produces a qualitatively
 * different kind of conjecture:
 *   - `combination`: Koestler bisociation — pair two knowledge items, propose a joint conjecture.
 *   - `analogy`: cross-domain transfer — a pattern from a source domain applied to a target.
 *   - `counterfactual`: assumption challenge — negate/relax a stated assumption ("what if NOT X?").
 */
export type ImaginationStructure = "combination" | "analogy" | "counterfactual";

export const IMAGINATION_STRUCTURES_ALL: readonly ImaginationStructure[] = [
  "combination",
  "analogy",
  "counterfactual"
];

/**
 * A unit of knowledge the imagination component can reason about. Kept intentionally minimal:
 * `id` and `content` are the only required fields. `domain` is used for analogy (cross-domain
 * transfer requires two items from different domains). `assumptions` is used for counterfactual
 * (each assumption in the list is a candidate for negation/relaxation).
 */
export interface ImaginationKnowledgeItem {
  /** Stable identifier used for provenance and deterministic fingerprinting. */
  readonly id: string;
  /** Human-readable content — the substance of this knowledge. */
  readonly content: string;
  /**
   * Domain label (e.g. "biology", "economics", "software"). Used by the ANALOGY structure to
   * identify cross-domain pairs. Items without a domain are treated as domain "general".
   */
  readonly domain?: string;
  /**
   * Explicit assumptions embedded in this knowledge item. Each is a candidate for the
   * COUNTERFACTUAL structure to negate/relax. If absent, the component infers a default assumption
   * from the content.
   */
  readonly assumptions?: readonly string[];
  readonly metadata?: JsonObject;
}

/**
 * An imagination conjecture: a PROPOSAL/hypothesis generated by one of the three structures.
 * Status is always "conjecture" — never a belief, never a proven claim.
 *
 * Provenance:
 *   - `structure`: which of the three mechanisms generated it.
 *   - `sourceIds`: the knowledge item ids that were combined/analogized/challenged.
 *   - For COMBINATION: two source ids, the conjunction of the two items.
 *   - For ANALOGY: two source ids — sourceIds[0] is the source-domain item, sourceIds[1] is
 *     the target-domain item.
 *   - For COUNTERFACTUAL: one source id, the item whose assumption was challenged.
 *
 * Scores (both in [0,1]):
 *   - `interestingness`: novelty × potentialImpact. Measures how much this conjecture, if true,
 *     would CHANGE what we know or can do. NOT plausibility (an unproven conjecture can be
 *     maximally interesting). This is the primary ranking key.
 *   - `testability`: how readily the conjecture can be turned into an experiment. A conjecture
 *     that cannot be tested is unfalsifiable (Popper: not science). High testability = clear
 *     prediction that experiment can probe. The COMBINATION of interestingness + testability is
 *     the final rank: bold AND testable wins.
 *   - `plausibility`: explicit for reference ONLY — NOT used for ranking. Kept visible so a
 *     caller can see it and choose to filter, but the component deliberately does not rank by it.
 */
export interface ImaginationConjecture {
  readonly protocol: typeof OMEGA_IMAGINATION_PROTOCOL;
  readonly conjectureId: string;
  readonly structure: ImaginationStructure;
  /** The conjecture text (PROPOSAL — NOT a belief, NOT a fact). */
  readonly text: string;
  /** Which knowledge items this conjecture was derived from, by id. */
  readonly sourceIds: readonly string[];
  /**
   * For ANALOGY: the source domain (the pattern came from here) and the target domain
   * (the pattern is being proposed to apply here). Absent for other structures.
   */
  readonly analogyDomains?: { readonly source: string; readonly target: string };
  /**
   * For COUNTERFACTUAL: the assumption that was negated/relaxed. Absent for other structures.
   */
  readonly challengedAssumption?: string;
  /**
   * Interestingness score in [0,1] = novelty × potentialImpact. The primary ranking key.
   * Explicitly NOT by plausibility.
   */
  readonly interestingness: number;
  /**
   * Testability score in [0,1]: how readily this conjecture can be turned into a falsifiable
   * experiment. High = clear prediction the experiment component can probe.
   */
  readonly testability: number;
  /**
   * Plausibility in [0,1]. Surfaced for reference ONLY. The component does NOT rank by it.
   * A bold unproven conjecture may have low plausibility and high interestingness.
   */
  readonly plausibility: number;
  /**
   * The rank score used for ordering: interestingness × testability. Deliberately excludes
   * plausibility. Higher = more worth pursuing next (bold + testable, not merely safe).
   */
  readonly rankScore: number;
  /** Status: always "conjecture". Never a belief or proven claim. */
  readonly status: "conjecture";
  readonly createdAt: string;
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Injected text generation port
// ---------------------------------------------------------------------------

/**
 * The port for generating the actual conjecture TEXT. The STRUCTURE (which items to combine,
 * the domain transfer, the assumption negation) is deterministic and pure; only the TEXT needs
 * a generator, which may be a deterministic template (built-in), a model call (production),
 * or a test double (tests). Injecting this port keeps the component pure and testable.
 */
export interface ConjectureTextGenerator {
  combination(itemA: ImaginationKnowledgeItem, itemB: ImaginationKnowledgeItem): string;
  analogy(source: ImaginationKnowledgeItem, target: ImaginationKnowledgeItem): string;
  counterfactual(item: ImaginationKnowledgeItem, assumption: string): string;
}

/**
 * The built-in deterministic template generator. Produces grammatically simple but structurally
 * correct conjecture text from the knowledge items and the imagination structure. Used as the
 * default when no generator is injected — pure, no model required.
 */
export const defaultConjectureTextGenerator: ConjectureTextGenerator = {
  combination(itemA: ImaginationKnowledgeItem, itemB: ImaginationKnowledgeItem): string {
    return (
      `What if combining "${truncate(itemA.content, 80)}" and "${truncate(itemB.content, 80)}" ` +
      `reveals a novel principle not present in either alone?`
    );
  },
  analogy(source: ImaginationKnowledgeItem, target: ImaginationKnowledgeItem): string {
    const srcDomain = source.domain ?? "general";
    const tgtDomain = target.domain ?? "general";
    return (
      `What if the pattern "${truncate(source.content, 80)}" (from ${srcDomain}) ` +
      `applies structurally to "${truncate(target.content, 80)}" (in ${tgtDomain})?`
    );
  },
  counterfactual(item: ImaginationKnowledgeItem, assumption: string): string {
    return (
      `What if it is NOT the case that "${truncate(assumption, 100)}"? ` +
      `How would that change our understanding of "${truncate(item.content, 80)}"?`
    );
  }
};

// ---------------------------------------------------------------------------
// Scoring policies
// ---------------------------------------------------------------------------

/**
 * Per-structure scoring hints. The component always computes structural defaults; these hints
 * allow a caller to up-/down-weight novelty, impact, or testability on a per-structure basis.
 * All hints are optional multipliers in [0, 2] applied AFTER the structural baseline is
 * computed. A multiplier of 1.0 (the default) is byte-identical to not supplying the hint.
 */
export interface ImaginationScoringHints {
  /** Multiplier on novelty for the COMBINATION structure (default 1.0). */
  readonly combinationNoveltyWeight?: number;
  /** Multiplier on impact for the COMBINATION structure (default 1.0). */
  readonly combinationImpactWeight?: number;
  /** Multiplier on novelty for the ANALOGY structure (default 1.0). */
  readonly analogyNoveltyWeight?: number;
  /** Multiplier on impact for the ANALOGY structure (default 1.0). */
  readonly analogyImpactWeight?: number;
  /** Multiplier on novelty for the COUNTERFACTUAL structure (default 1.0). */
  readonly counterfactualNoveltyWeight?: number;
  /** Multiplier on impact for the COUNTERFACTUAL structure (default 1.0). */
  readonly counterfactualImpactWeight?: number;
}

export interface ImagineOptions {
  /**
   * Which imagination structures to use. Default: all three.
   * A caller can narrow to just COUNTERFACTUAL to challenge assumptions, etc.
   */
  readonly structures?: readonly ImaginationStructure[];
  /**
   * Text generator port. Default: `defaultConjectureTextGenerator` (deterministic templates).
   * Inject a model-backed generator for richer text in production.
   */
  readonly generator?: ConjectureTextGenerator;
  /** Per-structure scoring hints. Default: all weights 1.0. */
  readonly scoringHints?: ImaginationScoringHints;
  /** Minimum interestingness score for a conjecture to be returned. Default 0.05. */
  readonly minInterestingness?: number;
  /** Cap on conjectures returned (highest rankScore first). Default 24. */
  readonly maxConjectures?: number;
  /** Injected timestamp for determinism. Default nowIso(). */
  readonly at?: string;
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Core function: imagine
// ---------------------------------------------------------------------------

/**
 * Generate novel "what-if" CONJECTURES from a knowledge base using three deterministic
 * imagination structures (COMBINATION, ANALOGY, COUNTERFACTUAL). PURE given a fixed `at`.
 *
 * The component does NOT rank by plausibility or proof — it ranks by INTERESTINGNESS × TESTABILITY.
 * A bold unproven conjecture that is clearly testable outranks a safe, plausible, obvious one.
 * This is the defining choice: imagination proposes; experiment refutes.
 *
 * Structure summary:
 *   COMBINATION: for each pair of knowledge items, conjecture a novel principle combining them,
 *     citing both as sources. Cross-domain pairs get a novelty boost.
 *   ANALOGY: for each pair of items from DIFFERENT domains, propose that the source domain's
 *     pattern applies to the target domain. Pure cross-domain transfer.
 *   COUNTERFACTUAL: for each item that has explicit assumptions (or infers a default assumption),
 *     negate/relax the assumption and ask "what if NOT X?".
 *
 * DEFAULT-OFF: this function does nothing unless explicitly called. No runtime hooks.
 */
export function imagine(knowledge: readonly ImaginationKnowledgeItem[], options: ImagineOptions = {}): ImaginationConjecture[] {
  const structures = new Set(options.structures ?? IMAGINATION_STRUCTURES_ALL);
  const generator = options.generator ?? defaultConjectureTextGenerator;
  const hints = options.scoringHints ?? {};
  const minInterestingness = options.minInterestingness ?? IMAGINATION_DEFAULT_MIN_INTERESTINGNESS;
  const maxConjectures = Math.max(0, options.maxConjectures ?? IMAGINATION_DEFAULT_MAX_CONJECTURES);
  const at = options.at ?? nowIso();

  const conjectures: ImaginationConjecture[] = [];

  // COMBINATION: pair every distinct pair of knowledge items.
  if (structures.has("combination")) {
    for (let i = 0; i < knowledge.length; i++) {
      for (let j = i + 1; j < knowledge.length; j++) {
        const itemA = knowledge[i]!;
        const itemB = knowledge[j]!;
        const text = generator.combination(itemA, itemB);
        const scores = scoreCombination(itemA, itemB, hints);
        const c = buildConjecture({
          structure: "combination",
          text,
          sourceIds: [itemA.id, itemB.id],
          scores,
          at,
          metadata: options.metadata
        });
        if (c.interestingness >= minInterestingness) {
          conjectures.push(c);
        }
      }
    }
  }

  // ANALOGY: pair items from DIFFERENT domains. sourceIds[0] is source-domain, [1] is target.
  if (structures.has("analogy")) {
    for (let i = 0; i < knowledge.length; i++) {
      for (let j = 0; j < knowledge.length; j++) {
        if (i === j) continue;
        const source = knowledge[i]!;
        const target = knowledge[j]!;
        const srcDomain = source.domain ?? "general";
        const tgtDomain = target.domain ?? "general";
        // Only cross-domain pairs produce an analogy conjecture.
        if (srcDomain === tgtDomain) continue;
        const text = generator.analogy(source, target);
        const scores = scoreAnalogy(source, target, hints);
        const c = buildConjecture({
          structure: "analogy",
          text,
          sourceIds: [source.id, target.id],
          analogyDomains: { source: srcDomain, target: tgtDomain },
          scores,
          at,
          metadata: options.metadata
        });
        if (c.interestingness >= minInterestingness) {
          conjectures.push(c);
        }
      }
    }
  }

  // COUNTERFACTUAL: one item per assumption per item.
  if (structures.has("counterfactual")) {
    for (const item of knowledge) {
      const assumptions = resolveAssumptions(item);
      for (const assumption of assumptions) {
        const text = generator.counterfactual(item, assumption);
        const scores = scoreCounterfactual(item, assumption, hints);
        const c = buildConjecture({
          structure: "counterfactual",
          text,
          sourceIds: [item.id],
          challengedAssumption: assumption,
          scores,
          at,
          metadata: options.metadata
        });
        if (c.interestingness >= minInterestingness) {
          conjectures.push(c);
        }
      }
    }
  }

  // Rank by rankScore desc, then conjectureId asc (deterministic tie-break).
  conjectures.sort((a, b) => b.rankScore - a.rankScore || (a.conjectureId < b.conjectureId ? -1 : 1));

  return maxConjectures === 0 ? [] : conjectures.slice(0, maxConjectures);
}

// ---------------------------------------------------------------------------
// Experiment bridge: conjectureToExperimentVariant
// ---------------------------------------------------------------------------

/**
 * Bridge a conjecture into an `ExperimentVariant` (the link in the imagine → test arc).
 *
 * The variant's `descriptor` carries the conjecture's structure, provenance, and text so the
 * experiment evaluator can design a test from it. The `id` is the `conjectureId` (stable).
 * The caller supplies the goal for the experiment via `runExperiment`.
 *
 * This bridge is PURE and DETERMINISTIC: same conjecture → same variant. No model call.
 */
export function conjectureToExperimentVariant(conjecture: ImaginationConjecture): ExperimentVariant {
  return {
    id: conjecture.conjectureId,
    name: `[${conjecture.structure}] ${truncate(conjecture.text, 80)}`,
    descriptor: {
      protocol: conjecture.protocol,
      structure: conjecture.structure,
      conjectureText: conjecture.text,
      sourceIds: conjecture.sourceIds as string[],
      interestingness: conjecture.interestingness,
      testability: conjecture.testability,
      plausibility: conjecture.plausibility,
      rankScore: conjecture.rankScore,
      ...(conjecture.analogyDomains !== undefined
        ? { analogyDomains: conjecture.analogyDomains as unknown as JsonObject }
        : {}),
      ...(conjecture.challengedAssumption !== undefined
        ? { challengedAssumption: conjecture.challengedAssumption }
        : {}),
      status: conjecture.status
    }
  };
}

// ---------------------------------------------------------------------------
// Guard
// ---------------------------------------------------------------------------

export function isImaginationConjecture(value: unknown): value is ImaginationConjecture {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_IMAGINATION_PROTOCOL &&
    typeof value.conjectureId === "string" &&
    typeof value.interestingness === "number" &&
    value.status === "conjecture"
  );
}

// ---------------------------------------------------------------------------
// Scoring (pure, deterministic)
// ---------------------------------------------------------------------------

interface ConjectureScores {
  readonly interestingness: number;
  readonly testability: number;
  readonly plausibility: number;
}

/**
 * COMBINATION scoring:
 *   - Novelty: cross-domain pairs are more novel than same-domain. We detect this via the `domain`
 *     field. Base novelty = 0.6; cross-domain boost = 0.3.
 *   - PotentialImpact: estimated from average content length (longer items imply richer knowledge,
 *     more surface area for a novel principle). Normalized to [0, 1] with a 200-char saturation.
 *   - Testability: COMBINATION conjectures are highly testable — they predict a joint effect.
 *     Base = 0.7.
 *   - Plausibility: deliberately LOW (we don't know if the combination is true) — default 0.3.
 *     This is intentional: the organ does NOT filter by plausibility.
 */
function scoreCombination(itemA: ImaginationKnowledgeItem, itemB: ImaginationKnowledgeItem, hints: ImaginationScoringHints): ConjectureScores {
  const crossDomain = (itemA.domain ?? "general") !== (itemB.domain ?? "general");
  const noveltyBase = crossDomain ? 0.9 : 0.6;
  const novelty = clamp01(noveltyBase * (hints.combinationNoveltyWeight ?? 1.0));

  const avgLen = (itemA.content.length + itemB.content.length) / 2;
  const impactBase = clamp01(avgLen / 200);
  const impact = clamp01(impactBase * (hints.combinationImpactWeight ?? 1.0));

  const interestingness = clamp01(novelty * impact);
  const testability = 0.7;
  const plausibility = 0.3; // deliberately low — not a filter criterion

  return { interestingness, testability, plausibility };
}

/**
 * ANALOGY scoring:
 *   - By construction, ANALOGY always crosses domains (same-domain pairs are excluded).
 *   - Novelty: always high (cross-domain = inherently novel). Base 0.85.
 *   - PotentialImpact: cross-domain analogies have historically high impact (plate tectonics ←
 *     continental drift; evolution ← selection). Base 0.8, scaled slightly by content richness.
 *   - Testability: moderate — an analogy makes a structural prediction but the mapping may not
 *     be direct. Base 0.6.
 *   - Plausibility: low — analogies are often wrong; that's why we test them. Default 0.25.
 */
function scoreAnalogy(source: ImaginationKnowledgeItem, _target: ImaginationKnowledgeItem, hints: ImaginationScoringHints): ConjectureScores {
  const novelty = clamp01(0.85 * (hints.analogyNoveltyWeight ?? 1.0));
  const richness = clamp01(source.content.length / 150);
  const impact = clamp01(0.8 * richness * (hints.analogyImpactWeight ?? 1.0));
  const interestingness = clamp01(novelty * impact);
  const testability = 0.6;
  const plausibility = 0.25;

  return { interestingness, testability, plausibility };
}

/**
 * COUNTERFACTUAL scoring:
 *   - Novelty: challenging an EXPLICIT assumption (provided by the caller) is more novel than
 *     challenging a default inferred one (the item itself has NOT told us the assumption yet).
 *     Explicit assumptions: novelty 0.8. Inferred: novelty 0.65.
 *   - PotentialImpact: if an assumption is WRONG, the consequences are large (this is the
 *     "leaping to the unknown" design). Base impact 0.75.
 *   - Testability: HIGH — a counterfactual makes a crisp "if NOT X then Y" prediction.
 *     Base 0.8.
 *   - Plausibility: by design LOW — we are challenging the assumed truth. Default 0.2.
 */
function scoreCounterfactual(
  item: ImaginationKnowledgeItem,
  assumption: string,
  hints: ImaginationScoringHints
): ConjectureScores {
  const explicitAssumption = (item.assumptions ?? []).includes(assumption);
  const noveltyBase = explicitAssumption ? 0.8 : 0.65;
  const novelty = clamp01(noveltyBase * (hints.counterfactualNoveltyWeight ?? 1.0));
  const impact = clamp01(0.75 * (hints.counterfactualImpactWeight ?? 1.0));
  const interestingness = clamp01(novelty * impact);
  const testability = 0.8;
  const plausibility = 0.2;

  return { interestingness, testability, plausibility };
}

// ---------------------------------------------------------------------------
// Builder (pure)
// ---------------------------------------------------------------------------

interface BuildConjectureInput {
  readonly structure: ImaginationStructure;
  readonly text: string;
  readonly sourceIds: readonly string[];
  readonly analogyDomains?: { readonly source: string; readonly target: string } | undefined;
  readonly challengedAssumption?: string | undefined;
  readonly scores: ConjectureScores;
  readonly at: string;
  readonly metadata?: JsonObject | undefined;
}

function buildConjecture(input: BuildConjectureInput): ImaginationConjecture {
  const fingerprint = stableFingerprint({
    protocol: OMEGA_IMAGINATION_PROTOCOL,
    structure: input.structure,
    sourceIds: input.sourceIds as string[],
    challengedAssumption: input.challengedAssumption ?? null,
    analogyDomains: input.analogyDomains ?? null
  });
  const conjectureId = `imag-${fingerprint.slice(0, 16)}`;
  const { interestingness, testability, plausibility } = input.scores;
  const rankScore = round4(clamp01(interestingness * testability));

  return cleanObject<ImaginationConjecture>({
    protocol: OMEGA_IMAGINATION_PROTOCOL,
    conjectureId,
    structure: input.structure,
    text: input.text,
    sourceIds: input.sourceIds,
    analogyDomains: input.analogyDomains,
    challengedAssumption: input.challengedAssumption,
    interestingness: round4(interestingness),
    testability: round4(testability),
    plausibility: round4(plausibility),
    rankScore,
    status: "conjecture",
    createdAt: input.at,
    metadata: input.metadata
  });
}

// ---------------------------------------------------------------------------
// Helpers (pure)
// ---------------------------------------------------------------------------

/** Extract the set of assumptions to challenge from a knowledge item. */
function resolveAssumptions(item: ImaginationKnowledgeItem): string[] {
  if (item.assumptions && item.assumptions.length > 0) {
    return Array.from(item.assumptions);
  }
  // Infer a default assumption from the item content itself.
  return [`${truncate(item.content, 120)} is the correct or complete understanding`];
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return textStart(text, maxLen - 1) + "…";
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
import { textStart } from "./society-text-cut.js";
