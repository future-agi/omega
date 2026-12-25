/**
 * Candidate verification at finalize (OMEGA_CANDIDATE_VERIFY=1) — the Deep-Research-class
 * consistency pass, done the governed way.
 *
 * WHEN. A research-type turn (the evidence ledger saw internet-research calls or opened web
 * origins) settles a factual answer. Before the turn ships, ONE bounded NO-TOOLS continuation
 * asks the model to restate the evidence basis of its answer and offer up to two alternative
 * answers drawn from the SAME collected evidence — no new retrieval, so the pass cannot widen
 * the evidence it audits.
 *
 * WHO DECIDES. A deterministic selector — never the model's own preference, never a grader or
 * any reference knowledge. Each candidate carries a verbatim quote the model claims supports it;
 * the selector ships the FIRST candidate (current answer, then alternatives in order) whose
 * quote is verbatim-present in the turn's opened-source texts (`EvidenceLedger.hasSourceQuote`).
 * When no candidate's quote verifies, the original answer ships unchanged: it is the
 * best-evidence candidate the turn produced, and this pass must never worsen a settle.
 *
 * BOUNDEDNESS. Structural: the gate runs at most once per submitted turn (host-side flag), the
 * continuation is tools-off, and it draws from the same post-answer audit budget as every other
 * finalize gate. The audit block the model emits is never the shipped answer — the host replaces
 * the output content with the selected candidate (or restores the draft) after parsing.
 */
import type { EvidenceLedger } from "@omega/core";

/** Env gate: "1" enables one candidate-verification pass per research turn; anything else keeps today's settle. */
export const OMEGA_CANDIDATE_VERIFY_ENV = "OMEGA_CANDIDATE_VERIFY" as const;

/** How many ALTERNATIVE candidates the model may offer on top of the current answer. */
export const CANDIDATE_VERIFY_MAX_ALTERNATIVES = 2 as const;

export function candidateVerifyEnabled(env: NodeJS.ProcessEnv): boolean {
  return String(env[OMEGA_CANDIDATE_VERIFY_ENV] ?? "").trim() === "1";
}

export interface CandidateVerifyCandidate {
  /** The candidate's full final-answer text, in the task's required format. */
  readonly answer: string;
  /** The verbatim quote from an opened source the model claims supports this answer. */
  readonly quote: string;
  /** `current` restates the settled draft; `alternative` is a same-evidence replacement offer. */
  readonly source: "current" | "alternative";
}

export interface CandidateVerifySelection {
  /** The final answer text to ship (the draft unless a verified alternative displaced it). */
  readonly answer: string;
  /** True when a verified ALTERNATIVE displaced the draft. */
  readonly replaced: boolean;
  /** True when the shipped answer's evidence quote verified against opened sources. */
  readonly verified: boolean;
  /** Parsed candidates that carried both an answer and a quote. */
  readonly candidatesConsidered: number;
}

export interface CandidateVerifyDecisionInput {
  readonly enabled: boolean;
  /** The ledger marks this as an internet-research turn (research calls or opened origins). */
  readonly researchTurn: boolean;
  /** The settled answer is empty — nothing to verify. */
  readonly answerEmpty: boolean;
  /** The ledger overflowed, so quote absence is unprovable; skip rather than guess. */
  readonly truncated: boolean;
  /** The one verification pass per turn is already spent. */
  readonly alreadyRan: boolean;
}

/** Pure, structural decision: at most one tools-off verification pass per research turn. */
export function shouldRunCandidateVerification(input: CandidateVerifyDecisionInput): boolean {
  return input.enabled
    && input.researchTurn
    && !input.answerEmpty
    && !input.truncated
    && !input.alreadyRan;
}

/** A label line opening a candidate block field, e.g. `ALTERNATIVE 1:` or `CURRENT QUOTE:`. */
const CANDIDATE_LABEL_RE =
  /^(CURRENT ANSWER|CURRENT QUOTE|ALTERNATIVE(?:\s+\d+)?|QUOTE(?:\s+\d+)?)\s*:\s*(?!\s)(.*)$/iu;

/** Values meaning "no alternative / no quote" — they carry no evidence and never verify. */
const EMPTY_FIELD_RE = /^(?:none|n\/?a|no\s+alternative|no\s+change|same)[.\s]*$/iu;

/**
 * Parse the model's audit block into ordered candidates: the restated current answer first,
 * then up to {@link CANDIDATE_VERIFY_MAX_ALTERNATIVES} alternatives. Tolerant of prose around
 * the block and of multi-line field values; a field runs until the next recognized label line.
 * Candidates missing an answer or a quote are kept for the count but can never verify.
 */
export function parseCandidateVerifyResponse(text: string): readonly CandidateVerifyCandidate[] {
  const fields = new Map<string, string>();
  let activeKey: string | undefined;
  for (const line of String(text ?? "").split(/\r?\n/u)) {
    const label = line.trim().match(CANDIDATE_LABEL_RE);
    if (label !== null) {
      const kind = (label[1] ?? "").toUpperCase().replace(/\s+/gu, " ");
      activeKey = kind;
      fields.set(kind, (label[2] ?? "").trim());
      continue;
    }
    if (activeKey !== undefined && line.trim().length > 0) {
      fields.set(activeKey, fields.get(activeKey) ? `${fields.get(activeKey)}\n${line.trim()}` : line.trim());
    }
  }
  const candidates: CandidateVerifyCandidate[] = [];
  const currentAnswer = fields.get("CURRENT ANSWER") ?? "";
  const currentQuote = fields.get("CURRENT QUOTE") ?? "";
  if (currentAnswer.length > 0 && !EMPTY_FIELD_RE.test(currentAnswer)) {
    candidates.push({
      answer: currentAnswer,
      quote: EMPTY_FIELD_RE.test(currentQuote) ? "" : currentQuote,
      source: "current",
    });
  }
  const alternatives: { readonly answer: string; readonly quote: string }[] = [];
  for (const [key, value] of fields) {
    const index = key.match(/^ALTERNATIVE(?:\s+(\d+))?$/u)?.[1];
    if (!key.startsWith("ALTERNATIVE")) continue;
    if (value.length === 0 || EMPTY_FIELD_RE.test(value)) continue;
    const quoteKey = index === undefined ? "QUOTE" : `QUOTE ${index}`;
    const quote = fields.get(quoteKey) ?? "";
    alternatives.push({ answer: value, quote: EMPTY_FIELD_RE.test(quote) ? "" : quote });
  }
  for (const alternative of alternatives.slice(0, CANDIDATE_VERIFY_MAX_ALTERNATIVES)) {
    candidates.push({ ...alternative, source: "alternative" });
  }
  return candidates;
}

/**
 * The deterministic selection: ship the first candidate whose evidence quote is verbatim-present
 * in the turn's opened sources. A verified CURRENT candidate keeps the original draft text (the
 * model's restatement is never substituted for the settled answer); a verified ALTERNATIVE ships
 * its answer text; no verified candidate ships the draft unchanged.
 */
export function selectVerifiedCandidate(input: {
  readonly draft: string;
  readonly candidates: readonly CandidateVerifyCandidate[];
  readonly hasQuote: (quote: string) => boolean;
}): CandidateVerifySelection {
  const draft = input.draft.trim();
  const verifiable = input.candidates.filter(
    (candidate) => candidate.answer.trim().length > 0 && candidate.quote.trim().length > 0,
  );
  for (const candidate of verifiable) {
    if (!input.hasQuote(candidate.quote)) continue;
    if (candidate.source === "current" || candidate.answer.trim() === draft) {
      return {
        answer: draft,
        replaced: false,
        verified: true,
        candidatesConsidered: input.candidates.length,
      };
    }
    return {
      answer: candidate.answer.trim(),
      replaced: true,
      verified: true,
      candidatesConsidered: input.candidates.length,
    };
  }
  return { answer: draft, replaced: false, verified: false, candidatesConsidered: input.candidates.length };
}

/** True when the ledger marks this turn as internet research (the gate's only research signal). */
export function candidateVerifyResearchTurn(ledger: EvidenceLedger): boolean {
  const snap = ledger.snapshot();
  return snap.internetResearchCalls > 0 || snap.distinctOrigins > 0;
}

/** The model-facing instruction for the one no-tools candidate-verification pass. */
export function candidateVerifyInstruction(): string {
  return [
    "[candidate verification] Do NOT call tools and do NOT browse — use only the evidence already collected in this turn.",
    "Audit the current candidate answer against that evidence, then report candidate answers in EXACTLY this labeled format (one label per line, values may wrap onto following lines):",
    "CURRENT ANSWER: <the current candidate answer, verbatim, in the exact final-answer format the task requires>",
    "CURRENT QUOTE: <one verbatim sentence or phrase copied exactly from an opened source that directly supports it>",
    "ALTERNATIVE 1: <a different answer the SAME collected evidence could better support, in the same required format — or the word none>",
    "QUOTE 1: <the verbatim quote from an opened source supporting ALTERNATIVE 1>",
    "ALTERNATIVE 2: <a second different answer, or the word none>",
    "QUOTE 2: <the verbatim quote from an opened source supporting ALTERNATIVE 2>",
    "Rules: every quote must be copied character-for-character from a page you actually opened this turn — never from memory, never from a search snippet, never paraphrased.",
    "Offer an alternative only when the same evidence genuinely supports it better; otherwise write none.",
    "Output ONLY the labeled block — no preamble, no commentary, no restated reasoning.",
  ].join("\n");
}

/** The operator-visible receipt emitted when the verification pass opens its one continuation. */
export function candidateVerifyReceipt(): string {
  return (
    "Candidate verification: checking the answer's evidence quote — and up to " +
    `${CANDIDATE_VERIFY_MAX_ALTERNATIVES} same-evidence alternatives — against the opened sources before settling.`
  );
}

/** The operator-visible receipt once the deterministic selector has chosen what ships. */
export function candidateVerifyResolvedReceipt(selection: CandidateVerifySelection): string {
  if (selection.replaced) {
    return (
      "Candidate verification: the draft's evidence quote was not found in the opened sources, " +
      "but a same-evidence alternative's quote was — shipping the verified answer."
    );
  }
  if (selection.verified) {
    return "Candidate verification: the answer's evidence quote is present in the opened sources.";
  }
  return (
    "Candidate verification: no candidate's evidence quote matched the opened sources; " +
    "shipping the best-evidence answer unchanged."
  );
}
