/**
 * Society ROSTER seeding (v2/L2 structural seed) — the proven/derived set of specialist roles the society is STAFFED
 * with, persisted + recalled as STRUCTURED SEMANTIC data (role names), NOT parsed back out of the lossy display
 * topology. (An empirical probe showed the folded tree's member labels are opaque engine ids — `agent`,
 * `agent-2-implementer`, post-cull — so a roster must be captured at FORMATION time, semantically, not reverse-engineered.)
 *
 * The loop:
 *   1. RECALL a roster a prior similar task converged on → reuse it (same kind of task → same proven shape).
 *   2. else DERIVE a task-specific roster via one cheap model call (a new kind of task self-derives its own shape).
 *   3. SEED `runSociety({ roles })` with it so formation staffs THOSE specialists instead of the generic default.
 *   4. PERSIST the formed roster (pre-cull → no survivor-collapse ratchet) so the next similar task recalls it.
 */
import { runAgent, type ModelProvider } from "@omega/core";
import type { BrainRecall } from "./brain.js";

/** The generic default staffing when nothing is recalled/derived (mirrors `run-society.ts` DEFAULT_ROLES). */
export const DEFAULT_SOCIETY_ROSTER: readonly string[] = ["manager", "researcher", "implementer", "critic"];

/** A roster needs at least this many distinct roles to be worth seeding (else fall back to the default). */
export const MIN_ROSTER = 2;
/** The most roles a task usually needs, as the roster call is told; a reply with more keeps them all. */
export const USUAL_ROSTER = 5;
/** A recalled roster only seeds when its ORIGIN task is at least this similar to the current one — so a loosely-related
 *  prior in the fuzzy top-K doesn't seed the wrong specialists (the per-roster similarity gate). */
export const DEFAULT_ROSTER_SIMILARITY = 0.3;

/** Common words that carry no task signal — excluded from the similarity overlap so they can't inflate a match. */
const SIM_STOPWORDS: ReadonlySet<string> = new Set([
  "the", "a", "an", "and", "or", "of", "to", "for", "in", "on", "with", "my", "is", "are", "how", "should",
  "what", "please", "can", "you", "do", "it", "that", "this", "be", "as", "at", "by", "me", "our",
]);

function significantTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const t of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (t.length >= 3 && !SIM_STOPWORDS.has(t)) out.add(t);
  }
  return out;
}

/** Overlap coefficient on significant tokens (|A∩B| / min(|A|,|B|)) — lenient to length differences. Pure, 0..1. */
export function taskSimilarity(a: string, b: string): number {
  const ta = significantTokens(a);
  const tb = significantTokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  return inter / Math.min(ta.size, tb.size);
}

/** The origin task an insight was distilled from (`For a request like "<goal>"`), or the whole base as a fallback. */
export function originGoalOfInsight(insightBase: string): string {
  const m = /request like "([^"]+)"/.exec(insightBase);
  return m !== null ? m[1]! : insightBase;
}

/** The marker that joins a distilled insight to the society ROSTER that produced it (the SOFT, unverified prior — a
 *  text-only chat turn's only channel through the fail-closed gate). Shared so producer + consumer never drift. */
export const SOCIETY_ROSTER_MARKER = " · society roster: ";
/** The L3 quality-ratchet marker: a roster whose turn was EXECUTION-VERIFIED (a tool/test actually passed). Recall
 *  prefers these over soft rosters, so the loop evolves toward the roster that produced a verified result rather than
 *  merely the first one a model proposed. Grounded in the real verdict, NOT same-model self-grading. */
export const SOCIETY_VERIFIED_ROSTER_MARKER = " · society roster (execution-verified): ";

/** Which marker to persist a formed roster with — the verified one only when a tool/test actually passed this turn. */
export function rosterMarkerFor(executionVerified: boolean): string {
  return executionVerified ? SOCIETY_VERIFIED_ROSTER_MARKER : SOCIETY_ROSTER_MARKER;
}

/** Split a roster suffix off an insight. The verified marker is matched FIRST (it is the more specific string). */
export function splitRosterFromInsight(insight: string): { base: string; roster?: string; verified: boolean } {
  const markers: ReadonlyArray<readonly [string, boolean]> = [
    [SOCIETY_VERIFIED_ROSTER_MARKER, true],
    [SOCIETY_ROSTER_MARKER, false],
  ];
  for (const [marker, verified] of markers) {
    const at = insight.indexOf(marker);
    if (at >= 0) {
      return { base: insight.slice(0, at).trim(), roster: insight.slice(at + marker.length).trim(), verified };
    }
  }
  return { base: insight, verified: false };
}

/** Normalize a free-text / comma-or-newline list into clean, distinct, hyphenated role tokens. Pure + total. */
export function parseRoster(raw: string): string[] {
  return raw
    .split(/[,\n]/)
    .map((r) =>
      r
        .trim()
        .toLowerCase()
        .replace(/^[-*\d.)\s]+/, "") // strip list bullets / numbering ("1. ", "- ", "* ")
        .replace(/\s+/g, "-") // "data analyst" → "data-analyst"
        .replace(/[^a-z0-9-]/g, "") // drop stray punctuation
        .replace(/^-+|-+$/g, "") // trim leading/trailing hyphens
    )
    // A real role name is short and ≤ 4 words; reject prose fragments a malformed model reply can produce (e.g. an
    // echoed sentence "propose-the-specialist-roster") so garbage never reaches formation — the caller falls back.
    .filter((r) => r.length > 0 && r.length <= 32 && r.split("-").length <= 4)
    .filter((r, i, a) => a.indexOf(r) === i); // dedupe, keep first occurrence
  // No cap: every role the task named is staffed.
}

/** Encode a roster for durable persistence (semantic, comma-joined). */
export function formatRoster(roster: readonly string[]): string {
  return roster.join(",");
}

/** Map a folded member label back to its seeded ROLE via the engine's candidate-id convention `agent-<i>-<role>`.
 *  Returns undefined for the unmapped fallback memberId ("agent") or any label that doesn't fit — callers treat that
 *  as "no per-member signal for this member" and simply skip it (fail-safe). Pure. */
export function roleOfMemberLabel(label: string): string | undefined {
  const m = /^agent-\d+-(.+)$/.exec(label);
  return m !== null ? m[1] : undefined;
}

/**
 * L3 per-MEMBER evolution: prune roles whose staffed members WHOLLY failed this run, so the persisted roster sheds
 * specialists that didn't contribute and converges over runs toward the team that actually works. This is the
 * per-member-outcome granularity (vs the roster-level verified-preference): it acts on which INDIVIDUAL roles
 * succeeded/failed, not just whether the whole turn was verified.
 *
 * Conservative + fail-safe: only prunes when there's a POSITIVE signal (≥1 role succeeded — so a wholly-failed run
 * doesn't gut the roster on noise), never drops below MIN_ROSTER, and returns the roster unchanged when there's
 * nothing to act on. Pure + testable.
 */
export function evolveRosterFromOutcomes(
  roster: readonly string[],
  succeededRoles: ReadonlySet<string>,
  failedRoles: ReadonlySet<string>
): string[] {
  if (succeededRoles.size === 0) return [...roster]; // no positive signal → don't prune on a noisy/failed run
  const pruned = roster.filter((r) => !(failedRoles.has(r) && !succeededRoles.has(r)));
  return pruned.length >= MIN_ROSTER ? pruned : [...roster];
}

/** A recalled roster + whether it came from an EXECUTION-VERIFIED prior (vs a soft, unverified one). */
export interface RecalledRoster {
  readonly roster: string[];
  readonly verified: boolean;
}

/**
 * The roster a recall carries WITH its provenance, applying the L3 quality ratchet: an EXECUTION-VERIFIED roster is
 * preferred over a soft (unverified) one — two passes over the recalled insights, verified first. Returns an empty
 * roster (and `verified:false`) when none was recalled. Pure.
 *
 * Similarity gate: when `taskText` is given, a candidate roster is only used if its origin task is at least
 * `minSimilarity` similar to the current one — so a loosely-related prior in the fuzzy top-K doesn't seed the wrong
 * specialists. Omit `taskText` to skip the gate (pure-helper use).
 */
export function rosterFromRecallDetailed(recall: BrainRecall, taskText?: string, minSimilarity: number = DEFAULT_ROSTER_SIMILARITY): RecalledRoster {
  const pick = (wantVerified: boolean): string[] => {
    for (const insight of recall.insights) {
      const { base, roster, verified } = splitRosterFromInsight(insight);
      if (roster === undefined || verified !== wantVerified) continue;
      if (taskText !== undefined && taskSimilarity(taskText, originGoalOfInsight(base)) < minSimilarity) continue;
      const parsed = parseRoster(roster);
      if (parsed.length >= MIN_ROSTER) return parsed;
    }
    return [];
  };
  const verified = pick(true);
  if (verified.length >= MIN_ROSTER) return { roster: verified, verified: true };
  return { roster: pick(false), verified: false };
}

/** The roster a recall carries (verified-preferred), without the provenance flag. Thin wrapper — see the detailed form. */
export function rosterFromRecall(recall: BrainRecall, taskText?: string, minSimilarity: number = DEFAULT_ROSTER_SIMILARITY): string[] {
  return rosterFromRecallDetailed(recall, taskText, minSimilarity).roster;
}

/**
 * Ask the live model to propose a small, task-specific specialist roster — the VARIATION SOURCE that lets "a new kind
 * of task self-derive a different shape". One cheap call. Fail-soft: any error / too-few-roles → the default roster,
 * so the society never breaks on a malformed reply.
 */
export async function deriveTaskRoster(provider: ModelProvider, taskText: string, signal?: AbortSignal): Promise<string[]> {
  try {
    const out = await runAgent(
      {
        id: "society-roster-planner",
        name: "RosterPlanner",
        instructions:
          `You staff a specialist team for a task. Reply with ONLY a comma-separated list of at least ${MIN_ROSTER} (usually no more than ${USUAL_ROSTER}, and every role the task asks for) distinct, ` +
          "lowercase, hyphenated role names tailored to the task (e.g. 'researcher, data-analyst, brief-writer'). " +
          "No prose, no numbering, no explanation — just the roles.",
        model: provider.id,
        tools: [],
      },
      `Task: ${taskText}\n\nPropose the specialist roster:`,
      { providers: [provider], ...(signal !== undefined ? { run: { signal } } : {}) }
    );
    const text = typeof out.content === "string" ? out.content : "";
    const roster = parseRoster(text);
    return roster.length >= MIN_ROSTER ? roster : [...DEFAULT_SOCIETY_ROSTER];
  } catch {
    return [...DEFAULT_SOCIETY_ROSTER];
  }
}
