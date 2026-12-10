/**
 * runtime-society — a minimal runtime SEAM that runs ONE collaborative round of a
 * tiny agent SOCIETY on a hard sub-task and merges the members' contributions.
 *
 * This is the thin, agent-loop-facing adapter over the committed, heavy
 * `society-runtime.ts` (omega-society-runtime/v0). The full `runSociety(...)`
 * entry point is built for a different shape: it needs bidding CANDIDATES, an
 * emergence ModelProvider, a decomposition provider, a mailbox, a shared-memory
 * plane, Linda atomic claims, and a multi-WAVE loop. That is the right machine
 * for "decompose a TB task and execute it across waves", but it is far too heavy
 * to drop into a single agent turn that just wants a second/third opinion.
 *
 * So this seam wraps the THINNEST honest surface of that module:
 *
 *   REAL (composed verbatim, not reimplemented):
 *     - the society runtime's confidence-weighted MERGE/orchestration-gate logic,
 *       `weightedFusion(WeightedContribution[])` — the exact function `runSociety`
 *       uses at its STEP 5 (MERGE+GATE) to fuse per-subtask artifacts into one
 *       merged artifact. Contributions here are the members' outputs, weighted by
 *       a deterministic per-role confidence, and merged byte-for-byte the same way.
 *     - the protocol lineage constant `OMEGA_SOCIETY_RUNTIME_PROTOCOL`.
 *
 *   SIMPLIFIED (documented honestly, NOT faked depth):
 *     - we do NOT stand up the AgentRoom transport, the InMemoryAgentMailboxStore,
 *       the SharedMemoryPlane, or the wave/redelegation loop. A single
 *       collaborative round over a 2-3 member roster does not need them, and
 *       pulling them in would be ceremony, not capability.
 *     - "forming the society" here = bounding + de-duplicating the supplied member
 *       specs to a 2-3 member roster (the same min/max a real society respects),
 *       NOT role-bidding via formSociety/createMockEmergenceProvider.
 *     - members run ONCE, sequentially, via the injected `run(memberId, prompt)`;
 *       there is no peer-to-peer negotiation or recall from a shared plane.
 *
 * DEFAULT-OFF: nothing in the hot runtime constructs a RuntimeSociety. The lead
 * wires the optional seam + barrel; this file only defines the organ.
 *
 * FAIL-SOFT: collaborate() never throws. A member runner that throws (or returns
 * empty) is SKIPPED — the round still completes with the surviving contributions.
 * If every member fails, the round returns ran:false with an honest summary.
 *
 * DETERMINISTIC: no wall-clock, no RNG. The per-member prompt, the merge order
 * (confidence desc, then a stable roster index tie-break), and the summary are a
 * pure function of the input + options.
 */

import {
  weightedFusion,
  OMEGA_SOCIETY_RUNTIME_PROTOCOL,
  type WeightedContribution,
} from "./society-runtime.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

/** Protocol id stamped on every `CollaborateResult`. */
export const OMEGA_RUNTIME_SOCIETY_PROTOCOL = "omega-runtime-society/v0" as const;

// ---------------------------------------------------------------------------
// Roster bounds — a "society" is small by construction (2-3 members).
// ---------------------------------------------------------------------------

/** Minimum members for a collaborative round (below this it is not a society). */
export const MIN_SOCIETY_MEMBERS = 2;
/** Maximum members a single round forms (extra specs are trimmed). */
export const MAX_SOCIETY_MEMBERS = 3;

/** Separator used to fuse member contributions (mirrors weightedFusion's default). */
const MERGE_SEPARATOR = "\n---\n";

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

/** One candidate member of a `RuntimeSociety` round. */
export interface MemberSpec {
  /** Stable member id (used as the runner key and for ordering tie-breaks). */
  readonly id: string;
  /** The member's role on the sub-task (e.g. "implementer", "critic"). */
  readonly role: string;
}

/** Options for `RuntimeSociety`. */
export interface RuntimeSocietyOptions {
  /** Max members per round. Clamped to [MIN, MAX]. Default MAX_SOCIETY_MEMBERS (3). */
  readonly maxMembers?: number;
  /**
   * Optional per-role confidence weights used by the merge (higher merges first).
   * Absent roles default to NEUTRAL_CONFIDENCE. Deterministic; no RNG.
   */
  readonly roleConfidence?: Readonly<Record<string, number>>;
}

/**
 * Runs one member on its prompt and returns its text. It may throw or return empty text; that member is
 * then skipped.
 */
export interface SocietyMemberRunner {
  /** Run one member against a built prompt. May throw / return empty — handled fail-soft. */
  (memberId: string, prompt: string): Promise<string>;
}

/** Input to `RuntimeSociety.collaborate`. */
export interface CollaborateInput {
  /** The hard sub-task the society collaborates on. */
  readonly task: string;
  /** The candidate members (2-3 are formed; duplicates by id are dropped). */
  readonly members: readonly MemberSpec[];
  /** Injected member runner (offline + deterministic in tests). */
  readonly run: SocietyMemberRunner;
}

/** One member's surviving contribution to a round. */
export interface SocietyContribution {
  /** The member id that produced this text. */
  readonly member: string;
  /** The member's contribution (non-empty; failed/empty members are excluded). */
  readonly text: string;
}

/** The result of one `RuntimeSociety.collaborate` round. */
export interface CollaborateResult {
  /** True iff at least one member contributed (the round produced a merged result). */
  readonly ran: boolean;
  /** Human-readable one-line summary of the round (members formed, ran, merged). */
  readonly summary: string;
  /** Surviving member contributions, ordered as merged (confidence desc, stable tie-break). */
  readonly contributions: readonly SocietyContribution[];
  /** The merged artifact (weightedFusion of the contributions). "" when none ran. */
  readonly merged: string;
  /** Protocol lineage. */
  readonly protocol: typeof OMEGA_RUNTIME_SOCIETY_PROTOCOL;
}

/** Confidence used for a role that has no explicit weight. */
export const NEUTRAL_CONFIDENCE = 0.5;

// ---------------------------------------------------------------------------
// Pure helpers (exported for direct unit testing)
// ---------------------------------------------------------------------------

/**
 * Form a bounded society roster from candidate specs: drop empty/blank ids,
 * de-duplicate by id (first wins), and cap at `maxMembers` (clamped to
 * [MIN_SOCIETY_MEMBERS, MAX_SOCIETY_MEMBERS]). Pure + order-preserving.
 *
 * Returns the formed roster (possibly fewer than MIN when too few valid specs
 * were supplied — collaborate() reports that honestly rather than padding).
 */
export function formRoster(
  members: readonly MemberSpec[],
  maxMembers: number,
): readonly MemberSpec[] {
  const cap = Math.max(MIN_SOCIETY_MEMBERS, Math.min(MAX_SOCIETY_MEMBERS, Math.trunc(maxMembers)));
  const seen = new Set<string>();
  const roster: MemberSpec[] = [];
  for (const m of members) {
    const id = m.id.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    roster.push({ id, role: m.role.trim() });
    if (roster.length >= cap) break;
  }
  return roster;
}

/**
 * Build the per-member collaborative prompt: the shared task plus the member's
 * role framing so each member knows it is one voice in a society. Pure.
 */
export function buildMemberPrompt(task: string, role: string): string {
  const roleLine = role.length > 0 ? role : "contributor";
  return (
    `[SOCIETY ROUND] You are the "${roleLine}" in a small collaborating society. ` +
    `Contribute your part to this shared sub-task; another member will be merged with you.\n` +
    `Sub-task: ${task}`
  );
}

// ---------------------------------------------------------------------------
// RuntimeSociety
// ---------------------------------------------------------------------------

/**
 * A lightweight society for a single agent turn: two or three members answer the same sub-task once, in
 * sequence, and their answers are merged by confidence. It has no bidding, planning, waves, mailbox or
 * shared memory; use `runSociety` for those.
 *
 * @example
 * ```ts
 * import { RuntimeSociety } from "@omega/core";
 *
 * const society = new RuntimeSociety({ roleConfidence: { critic: 0.9 } });
 * const round = await society.collaborate({
 *   task: "Check this migration plan for data loss",
 *   members: [{ id: "a", role: "implementer" }, { id: "b", role: "critic" }],
 *   run: (memberId, prompt) => askModel(memberId, prompt)
 * });
 * if (round.ran) console.log(round.merged);
 * ```
 */
export class RuntimeSociety {
  /** Always `OMEGA_RUNTIME_SOCIETY_PROTOCOL`. */
  readonly protocol = OMEGA_RUNTIME_SOCIETY_PROTOCOL;
  private readonly maxMembers: number;
  private readonly roleConfidence: Readonly<Record<string, number>>;

  /**
   * @param options - Roster size and per-role confidence weights. Both optional.
   */
  constructor(options: RuntimeSocietyOptions = {}) {
    this.maxMembers = options.maxMembers ?? MAX_SOCIETY_MEMBERS;
    this.roleConfidence = options.roleConfidence ?? {};
  }

  /** Deterministic per-role confidence weight in (0,1]. */
  private confidenceFor(role: string): number {
    const w = this.roleConfidence[role];
    return typeof w === "number" && Number.isFinite(w) ? w : NEUTRAL_CONFIDENCE;
  }

  /**
   * Form a 2-3 member society, run ONE collaborative round via the injected
   * runner, and merge the surviving contributions with the society runtime's
   * confidence-weighted fusion. NEVER throws.
   */
  async collaborate(input: CollaborateInput): Promise<CollaborateResult> {
    const noop = (summary: string): CollaborateResult => ({
      ran: false,
      summary,
      contributions: [],
      merged: "",
      protocol: OMEGA_RUNTIME_SOCIETY_PROTOCOL,
    });

    const task = input.task.trim();
    if (task.length === 0) {
      return noop("no task to collaborate on");
    }

    const roster = formRoster(input.members, this.maxMembers);
    if (roster.length < MIN_SOCIETY_MEMBERS) {
      return noop(
        `too few members to form a society (have ${roster.length}, need ${MIN_SOCIETY_MEMBERS})`,
      );
    }

    // Run each member ONCE, fail-soft. A thrown / empty result excludes that
    // member; the round still completes with the survivors. Stable roster index
    // is retained for the merge tie-break (no RNG).
    const weighted: Array<WeightedContribution & { idx: number }> = [];
    let failures = 0;
    for (let i = 0; i < roster.length; i += 1) {
      const member = roster[i];
      if (member === undefined) continue;
      const prompt = buildMemberPrompt(task, member.role);
      let text = "";
      try {
        text = await input.run(member.id, prompt);
      } catch {
        failures += 1;
        continue;
      }
      const trimmed = typeof text === "string" ? text.trim() : "";
      if (trimmed.length === 0) {
        failures += 1;
        continue;
      }
      weighted.push({
        agentId: member.id,
        value: trimmed,
        confidence: this.confidenceFor(member.role),
        idx: i,
      });
    }

    if (weighted.length === 0) {
      return noop(`society round produced no contributions (${roster.length} members, all failed/empty)`);
    }

    // Order EXACTLY as the society runtime's MERGE step would: confidence
    // descending, with a stable roster-index tie-break so equal-confidence
    // members merge in deterministic roster order (weightedFusion's sort is not
    // guaranteed stable across engines, so we pre-sort with the explicit key).
    const ordered = [...weighted].sort((a, b) =>
      b.confidence !== a.confidence ? b.confidence - a.confidence : a.idx - b.idx,
    );

    // Compose the REAL merge from society-runtime.ts (not a reimplementation).
    const merged = weightedFusion(
      ordered.map((c) => ({ agentId: c.agentId, value: c.value, confidence: c.confidence })),
      MERGE_SEPARATOR,
    );

    const contributions: SocietyContribution[] = ordered.map((c) => ({
      member: c.agentId,
      text: c.value,
    }));

    const summary = renderSummary(roster.length, contributions.length, failures);

    return {
      ran: true,
      summary,
      contributions,
      merged,
      protocol: OMEGA_RUNTIME_SOCIETY_PROTOCOL,
    };
  }
}

// ---------------------------------------------------------------------------
// Summary rendering
// ---------------------------------------------------------------------------

/** Render a deterministic one-line round summary. Pure. */
function renderSummary(formed: number, contributed: number, failures: number): string {
  const failNote = failures > 0 ? `, ${failures} skipped (failed/empty)` : "";
  return (
    `[SOCIETY] formed ${formed} members, ${contributed} contributed${failNote}; ` +
    `merged ${contributed} contribution${contributed === 1 ? "" : "s"} via ${OMEGA_SOCIETY_RUNTIME_PROTOCOL}.`
  );
}
