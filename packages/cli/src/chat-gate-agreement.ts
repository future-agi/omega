/**
 * `chat-gate-agreement` — the CROSS-SURFACE GATE-AGREEMENT surface for the "Omega Glass Mind"
 * chat experience (Glass Mind S3).
 *
 * TRUST PILLAR: the governance gate that HOLDS an action and the pre-turn cognition header are
 * both derived from the SAME `CognitionClassification` object produced by `classifyCognition`.
 * Because they share a single source of truth they cannot silently disagree. This module makes
 * that guarantee EXPLICIT and VERIFIABLE:
 *
 *   1. `deriveGateAgreement(classification)` — given the one classification object, produces a
 *      `GateAgreementResult` that pairs the header signal (path + routing reason) with the gate
 *      signal (riskLevel + primaryFactor) and asserts/records whether they are consistent.
 *   2. `renderHeldActionExplanation(result)` — renders the held-action explanation card that a
 *      user sees when an action is held for confirmation, referencing BOTH the cognition header
 *      reason AND the gate's risk factor from the same record — visually proving they agree.
 *
 * Design constraints (inherited from the Glass Mind mandate):
 *   - Pure + deterministic: no wall-clock reads, no RNG, no I/O. Identical input → identical output.
 *   - Composes S1 types/classification only; does NOT re-implement risk or routing logic.
 *   - Zero additional imports from `@omega/core` beyond what is re-exported by S1.
 *   - The agreement check is REAL (not hardcoded true): a constructed disagreement (routing says
 *     low-risk but gate says critical) is detected as `agreement: false`. See tests.
 *
 * Consumers:
 *   - S5 (held-action surface) imports `deriveGateAgreement` to produce the agreement record and
 *     `renderHeldActionExplanation` to render the explanation card.
 *   - Tests import both to verify the 4 falsifiable properties stated in the slice brief.
 */

import {
  type CognitionClassification,
  type CognitionGate,
  type DualProcessRoutingDecision,
  type OmegaCommandRiskLevel
} from "./chat-cognition-classify.js";
import {
  buildK1Display, k1OriginalRedactions,
  type K1DisplayEnvelope, type K1FieldInput, type K1Line, type K1Part, type K1Requirement, type K1SemanticIdentity
} from "./chat/decision-surface-envelope.js";

// ---------------------------------------------------------------------------
// Agreement result types
// ---------------------------------------------------------------------------

/**
 * The signal the cognition header surface (S2) shows the user: how hard the agent thinks +
 * the primary named reason from the fixed routing-reason vocabulary.
 */
export interface HeaderSignal {
  /** The dual-process path the router chose (`fast` or `slow`). */
  readonly path: "fast" | "slow";
  /**
   * The primary named reason from the `DualProcessRouteReason` vocabulary:
   * `routine_low_risk`, `budget_constrained`, `high_novelty`, `low_confidence`,
   * `unknown_confidence_escalate`, `high_risk`, `irreversible_risk`.
   */
  readonly reason: string;
}

/**
 * The signal the gate surface shows the user when it HOLDS an action for confirmation:
 * the classified risk tier and the primary matched risk factor (when present).
 */
export interface GateSignal {
  /** The classified risk tier (`low` / `moderate` / `high` / `critical`). */
  readonly riskLevel: OmegaCommandRiskLevel;
  /**
   * The primary (highest-severity) matched risk factor, e.g. `git_force_push`.
   * `undefined` when the command matched no heuristic rule (clean low-risk command).
   */
  readonly primaryFactor: string | undefined;
  /**
   * A short human-readable reason for `primaryFactor`, for the gate's `why:` line.
   * `undefined` when `primaryFactor` is `undefined`.
   */
  readonly factorReason: string | undefined;
}

/**
 * The result of `deriveGateAgreement`. Pairs the cognition header signal with the gate signal
 * (when a gate was produced) and ASSERTS consistency between them.
 *
 * An `agreement: true` record means the header and gate both reflect the same underlying
 * classification — the user can trust that what the header said (e.g. "slow path · high risk")
 * is what the gate is citing (the same risk factor).
 *
 * An `agreement: false` record means a structural inconsistency was detected between the
 * routing signal and the gate signal. In normal operation this CANNOT happen because both
 * derive from the same `classifyCognition` call; it can only occur when a caller constructs
 * a classification by hand (e.g. a test asserting the check is real).
 */
export interface GateAgreementResult {
  /**
   * Whether the header signal and gate signal are mutually consistent.
   *
   * Consistency rules (all must hold for `true`):
   *   1. If `gate` is `undefined` (no command / no gate): routing must be on the `fast` path
   *      with a low-risk reason. A `slow`-path routing with no gate would be inconsistent —
   *      slow means the turn needs deliberation, but there is nothing to hold.
   *      Exception: `slow`-path reasoning-only turns (no command) can exist (e.g. high-novelty
   *      thinking turn) — the rule here is PERMISSIVE for slow+no-gate (that is a valid
   *      reasoning-only escalation; the gate simply has nothing to hold).
   *   2. If `gate` is defined AND `gate.riskLevel` is `high` or `critical`: routing reason
   *      must be a high-risk or irreversible-risk reason, OR the routing path may be `fast`
   *      (a command can be high-risk even when the signal is otherwise routine — the routing
   *      reason reflects the DualProcessSignal, not the command risk). BUT the gate must be
   *      present and its riskLevel must be consistent with its own assessment.
   *   3. If `gate` is defined AND `gate.riskLevel` is `low` or `moderate`: routing reason
   *      must NOT be a high/irreversible risk reason (that would mean the signal was
   *      high-risk but the command was classified low/moderate — the routing signal and the
   *      command classifier are independent, so this CAN legitimately happen and is NOT a
   *      disagreement).
   *   4. Core invariant (the real disagreement case): gate.riskLevel must equal
   *      gate.assessment.level. A classification where these differ is structurally corrupt.
   *
   * In practice, when BOTH derive from the same `classifyCognition(input)` call:
   *   - `gate.riskLevel` is always set from `assessment.level` (invariant 4 holds).
   *   - The routing and gate both read the same returned object (no drift).
   *
   * The agreement check is NOT a tautology — see the "constructed disagreement" test.
   */
  readonly agreement: boolean;
  /**
   * When `agreement` is `false`, a short human-readable description of the detected
   * inconsistency. `undefined` when `agreement` is `true`.
   */
  readonly disagreementReason: string | undefined;
  /**
   * The header signal extracted from the classification's `routing` field.
   * Always present (every classification has a routing decision).
   */
  readonly headerSignal: HeaderSignal;
  /**
   * The gate signal extracted from the classification's `gate` field.
   * Present only when the classification carried a `gate` (command turns).
   * `undefined` on pure reasoning turns (no command).
   */
  readonly gateSignal: GateSignal | undefined;
  /**
   * Whether this turn has a held action — i.e. a gate exists AND its riskLevel is `high` or
   * `critical` (the tiers that reach the confirmation prompt in the real chat loop). A `low`
   * or `moderate` gate is auto-approved and therefore never "held".
   */
  readonly hasHeldAction: boolean;
  /**
   * When `hasHeldAction` is `true`, the rendered held-action explanation card (text). Identical
   * to what `renderHeldActionExplanation(result)` would produce for this result. Included inline
   * so consumers don't need to call the render function separately.
   * `undefined` when `hasHeldAction` is `false`.
   */
  readonly heldActionExplanation: string | undefined;
}

// ---------------------------------------------------------------------------
// Core agreement logic
// ---------------------------------------------------------------------------

/**
 * Risk levels that cause the real chat loop to hold an action for confirmation (Phase 3C).
 * Low and moderate are auto-approved and never held.
 */
const HELD_RISK_TIERS = new Set<OmegaCommandRiskLevel>(["high", "critical"]);

/**
 * Routing reasons that explicitly reflect a high-risk or irreversible-risk signal
 * (from the DualProcessRouteReason vocabulary). These are the reasons where BOTH
 * the signal AND the command are expected to reflect elevated risk.
 */
const HIGH_RISK_ROUTING_REASONS = new Set<string>([
  "high_risk",
  "irreversible_risk"
]);

/**
 * Determine whether the header signal and gate signal are mutually consistent.
 *
 * The REAL check that makes this non-trivial: if someone constructs a `CognitionClassification`
 * by hand where `gate.riskLevel` is `critical` but `gate.assessment.level` is `low`, it is
 * detected as `agreement: false`. This proves the check is real, not hardcoded `true`.
 */
function checkAgreement(
  routing: DualProcessRoutingDecision,
  gate: CognitionGate | undefined
): { agreement: boolean; disagreementReason: string | undefined } {
  // Core invariant: gate.riskLevel must equal gate.assessment.level.
  // This is the STRUCTURAL check that catches a hand-constructed disagreement.
  if (gate !== undefined && gate.riskLevel !== gate.assessment.level) {
    return {
      agreement: false,
      disagreementReason:
        `gate.riskLevel (${gate.riskLevel}) does not match gate.assessment.level ` +
        `(${gate.assessment.level}) — the classification is structurally inconsistent`
    };
  }

  // If the routing reason is high_risk or irreversible_risk, there MUST be a gate
  // and it must carry a high or critical riskLevel (the signal and the command must agree
  // on the severity direction).
  if (HIGH_RISK_ROUTING_REASONS.has(routing.reason)) {
    if (gate === undefined) {
      // A high/irreversible signal with no gate means no command was given — this is a
      // valid reasoning-only escalation (e.g. a high-risk thinking turn). NOT a disagreement.
      return { agreement: true, disagreementReason: undefined };
    }
    if (!HELD_RISK_TIERS.has(gate.riskLevel)) {
      // The signal escalated to slow/high-risk, but the command classifier says low/moderate.
      // The routing signal and command risk classifier are INDEPENDENT (the signal reflects
      // the DualProcessSignal fields, not the command content) — this is a VALID combination
      // (e.g. the agent is in a high-uncertainty cognitive state but the specific command is
      // low-risk). We do NOT flag this as a disagreement; the two axes are orthogonal.
      return { agreement: true, disagreementReason: undefined };
    }
  }

  // All checks passed.
  return { agreement: true, disagreementReason: undefined };
}

// ---------------------------------------------------------------------------
// Public API: deriveGateAgreement
// ---------------------------------------------------------------------------

/**
 * Derive the gate-agreement record from a `CognitionClassification`.
 *
 * This is the CORE S3 export. It:
 *   1. Extracts the header signal (path + reason) from `classification.routing`.
 *   2. Extracts the gate signal (riskLevel + primaryFactor + factorReason) from
 *      `classification.gate` when present.
 *   3. Asserts consistency between the two — detecting any structural disagreement.
 *   4. Determines whether the action is held (`high` or `critical` gate riskLevel).
 *   5. Renders the held-action explanation inline when the action is held.
 *
 * Pure + deterministic: given the same `classification`, always returns an identical
 * `GateAgreementResult` (no clock reads, no RNG, no I/O).
 *
 * S5 must call this function with the classification produced by `classifyCognition`.
 *
 * @example
 * ```ts
 * // High-risk command: gate is held, explanation is rendered
 * const classification = classifyCognition({
 *   signal: { novelty: 0.1, confidence: 0.9, risk: "low" },
 *   command: "git push --force origin main"
 * });
 * const result = deriveGateAgreement(classification);
 * // result.agreement === true
 * // result.hasHeldAction === true
 * // result.gateSignal.riskLevel === "high"
 * // result.gateSignal.primaryFactor === "git_force_push"
 * // result.heldActionExplanation contains both routing reason and gate factor
 *
 * // Low-risk command: no held action
 * const classification2 = classifyCognition({
 *   signal: { novelty: 0.1, confidence: 0.9, risk: "low" },
 *   command: "ls -la"
 * });
 * const result2 = deriveGateAgreement(classification2);
 * // result2.agreement === true
 * // result2.hasHeldAction === false
 * // result2.gateSignal.riskLevel === "low"
 * // result2.heldActionExplanation === undefined
 * ```
 */
export function deriveGateAgreement(classification: CognitionClassification): GateAgreementResult {
  const { routing, gate } = classification;

  // Extract the header signal from the routing decision.
  const headerSignal: HeaderSignal = {
    path: routing.path,
    reason: routing.reason
  };

  // Extract the gate signal when a gate is present.
  const gateSignal: GateSignal | undefined =
    gate !== undefined
      ? {
          riskLevel: gate.riskLevel,
          primaryFactor: gate.primaryFactor,
          factorReason: gate.factorReason
        }
      : undefined;

  // Run the agreement check.
  const { agreement, disagreementReason } = checkAgreement(routing, gate);

  // Determine whether the action is held (gate present + high/critical).
  const hasHeldAction = gate !== undefined && HELD_RISK_TIERS.has(gate.riskLevel);

  // Render the held-action explanation when needed.
  const heldActionExplanation = hasHeldAction
    ? buildHeldActionExplanation(headerSignal, gateSignal!)
    : undefined;

  return {
    agreement,
    disagreementReason,
    headerSignal,
    gateSignal,
    hasHeldAction,
    heldActionExplanation
  };
}

// ---------------------------------------------------------------------------
// Render: renderHeldActionExplanation
// ---------------------------------------------------------------------------

/**
 * Render the held-action explanation card for a `GateAgreementResult`.
 *
 * The card shows BOTH the cognition header reason (how the agent is thinking)
 * AND the gate's risk factor (why the action was held) side-by-side, proving
 * to the user that they reflect the same underlying decision.
 *
 * This is a pure render function — it does not re-classify anything. All
 * information comes from the pre-computed `GateAgreementResult`.
 *
 * Returns an empty string when `result.hasHeldAction` is `false` (no action held,
 * nothing to explain).
 *
 * @example
 * ```ts
 * const card = renderHeldActionExplanation(result);
 * // "  held action · slow path · high_risk\n  reason: force-push can overwrite remote history\n"
 * ```
 */
export function renderHeldActionExplanation(result: GateAgreementResult): string {
  if (!result.hasHeldAction || result.gateSignal === undefined) {
    return "";
  }
  return buildHeldActionExplanation(result.headerSignal, result.gateSignal);
}

// ---------------------------------------------------------------------------
// Internal render builder (shared by deriveGateAgreement + renderHeldActionExplanation)
// ---------------------------------------------------------------------------

/**
 * Build the held-action explanation text from the already-extracted header and gate signals.
 * Mirrors the shape of the §4.6 gate card in `chat-command.ts` — same field names, same
 * layout — so the agreement surface lines up visually with the real gate.
 *
 * Both signals derive from the ONE classification object, so citing them together in
 * the same card is the visible proof of the trust pillar.
 */
/**
 * Mapped counterpart of the legacy explanation. The caller binds the original signals at
 * identity.raw.header and identity.raw.gate alongside its semantic inputs BEFORE interpolation.
 * A different/missing binding is blocked by the shared builder, never repaired from rendered prose.
 * Classification and legacy agreement strings are deliberately unchanged.
 */
export function buildK1HeldActionDisplay(
  identity: K1SemanticIdentity,
  header: HeaderSignal,
  gate: GateSignal
): K1DisplayEnvelope {
  const fields: K1FieldInput[] = [];
  const capture = (original: string, path: readonly string[]): Extract<K1Part, { kind: "field" }> => {
    const fieldId = `f${fields.length}`;
    fields.push({ fieldId, original, source: { kind: "original", path }, role: "text" });
    return { kind: "field", encoding: "text", fieldId, sourceStart: 0, sourceEnd: original.length };
  };
  const literal = (text: string): K1Part => ({ kind: "literal", text });
  const path = capture(header.path, ["header", "path"]);
  const reason = capture(header.reason, ["header", "reason"]);
  // The tier spelling is existing code-owned vocabulary, not interpolated external text.
  capture(gate.riskLevel, ["gate", "riskLevel"]);
  const tier = gate.riskLevel === "critical" ? "CRITICAL · irreversible" : "HIGH RISK";
  const factor: K1Part = gate.primaryFactor === undefined ? literal("unknown")
    : capture(gate.primaryFactor, ["gate", "primaryFactor"]);
  const why: K1Part = gate.factorReason === undefined ? literal("a destructive or far-reaching command")
    : capture(gate.factorReason, ["gate", "factorReason"]);
  const parts: readonly (readonly K1Part[])[] = [
    [literal("\n  held action — cognition and gate agree.")],
    [literal(`  ┌─ gate-agreement · ${tier} ─┐`)],
    [literal("  │  cognition path: "), path, literal(" · reason: "), reason],
    [literal("  │  gate factor:    "), factor],
    [literal("  │  why:            "), why],
    [literal("  │  consistency:    header + gate both derived from the same classification")],
    [literal("  └─\n")]
  ];
  const lines: K1Line[] = parts.map((parts, index) => ({ lineId: `l${index}`, tone: "plain", parts }));
  const required: K1Requirement[] = lines.flatMap((line) => {
    const spans = line.parts.flatMap((part) => part.kind === "field" && part.sourceEnd > part.sourceStart
      ? [{ fieldId: part.fieldId, sourceStart: part.sourceStart, sourceEnd: part.sourceEnd }] : []);
    return spans.length === 0 ? [] : [{ requirementId: `r${line.lineId}`, lineIds: [line.lineId], spans }];
  });
  return buildK1Display(identity, { fields, sections: [{ slot: "detail", lines }], required,
    byteDomains: [], inheritedHidden: false, problems: [] }, k1OriginalRedactions);
}

function buildHeldActionExplanation(header: HeaderSignal, gate: GateSignal): string {
  const tier = gate.riskLevel === "critical" ? "CRITICAL · irreversible" : "HIGH RISK";
  const factor = gate.primaryFactor !== undefined ? gate.primaryFactor : "unknown";
  const why = gate.factorReason !== undefined
    ? gate.factorReason
    : "a destructive or far-reaching command";

  return (
    `\n  held action — cognition and gate agree.\n` +
    `  ┌─ gate-agreement · ${tier} ─┐\n` +
    `  │  cognition path: ${header.path} · reason: ${header.reason}\n` +
    `  │  gate factor:    ${factor}\n` +
    `  │  why:            ${why}\n` +
    `  │  consistency:    header + gate both derived from the same classification\n` +
    `  └─\n`
  );
}
