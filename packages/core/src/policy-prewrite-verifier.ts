/**
 * Domain-agnostic policy pre-mutation verification, pending-execution
 * confirmation framing, disallowed-condition escalation guard, two-phase
 * pre-completion verification gate, and verbatim-evidence-grounded auditing.
 */

/** High-risk reply categories that trigger pre-reply policy auditing. */
export type ReplyAuditTrigger =
  | "user_tool_instruction"
  | "refusal_or_impossibility"
  | "concrete_confirmation_proposal"
  | "post_action_or_state_claim"
  | "closing_claim";

/** Result of verifying verbatim evidence quotes against an observed corpus. */
export interface EvidenceGroundingResult {
  readonly grounded: boolean;
  readonly matchedQuotes: readonly string[];
}

/** Parsed verdict from a pre-mutation policy and parameter auditor. */
export interface PreWriteVerdict {
  readonly allowed: boolean;
  readonly reason: string;
}

/** Parsed verdict from a pre-reply policy and completeness auditor. */
export interface PreReplyVerdict {
  readonly accepted: boolean;
  readonly reason: string;
}

/** Proposed state-changing tool call submitted to the pre-mutation verifier. */
export interface MutationProposal {
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  /** Policy/KB documents, tool specs, observed tool outputs, and conversation excerpts. */
  readonly evidenceCorpus?: string;
  /** True when the user's request depends on a policy-prohibited condition or human escalation was requested. */
  readonly disallowedConditionRequested?: boolean;
  /** True only when the user explicitly consented to proceed under a policy-compliant fallback alternative. */
  readonly explicitAlternativeConsent?: boolean;
}

/** Single deterministic invariant rule failure for a proposed mutation. */
export interface MutationInvariantViolation {
  readonly ruleId: string;
  readonly message: string;
}

/** Deterministic pre-mutation invariant rule evaluated prior to LLM auditing. */
export interface MutationInvariantRule {
  readonly id: string;
  /** Return a violation message when the mutation violates this invariant, or null/undefined when valid. */
  readonly check: (proposal: MutationProposal) => string | null | undefined;
}

/** Callback invoked to audit a proposed state-changing tool call. */
export type PreWriteAuditorFn = (proposal: MutationProposal) => Promise<string> | string;
/** Callback invoked to audit a high-risk draft reply before delivery. */
export type PreReplyAuditorFn = (input: {
  readonly proposedReply: string;
  readonly trigger: ReplyAuditTrigger;
  readonly evidenceCorpus: string;
}) => Promise<string> | string;

/** Configuration options for PolicyPreMutationVerifier. */
export interface PolicyPreMutationVerifierOptions {
  /** Deterministic invariant rules evaluated before any model-based auditor. */
  readonly invariantRules?: readonly MutationInvariantRule[];
  /** Optional model-based pre-write auditor returning ALLOW or BLOCK + EVIDENCE lines. */
  readonly preWriteAuditor?: PreWriteAuditorFn;
  /** Optional model-based pre-reply auditor returning ACCEPT or REFUTE + EVIDENCE lines. */
  readonly preReplyAuditor?: PreReplyAuditorFn;
  /**
   * When true (default), a model-based BLOCK or REFUTE verdict must cite at least one
   * verbatim quote grounded in `evidenceCorpus`; ungrounded blocks fail open to prevent overblocking.
   */
  readonly requireGroundedEvidence?: boolean;
  /** Minimum normalized character length for verbatim evidence quotes (default: 18). */
  readonly minEvidenceLength?: number;
  /** Minimum remaining steps required to trigger the two-phase pre-completion hold (default: 2). */
  readonly minRemainingStepsForCompletionGate?: number;
}

/** Outcome of auditing a proposed state-changing tool call. */
export interface MutationAuditResult {
  readonly allowed: boolean;
  readonly reason: string;
  readonly source:
    | "disallowed_condition_guard"
    | "invariant_rule"
    | "auditor"
    | "auditor_ungrounded_override"
    | "allow_default";
  readonly invariantViolations: readonly MutationInvariantViolation[];
  readonly matchedEvidenceQuotes: readonly string[];
  readonly ungroundedBlockOverridden: boolean;
}

/** Validation result for pre-confirmation pending-execution framing. */
export interface PendingConfirmationCheckResult {
  readonly valid: boolean;
  readonly hasPendingExecutionStatement: boolean;
  readonly claimsAlreadyCompleted: boolean;
  readonly violations: readonly string[];
}

/** Inputs evaluated by the two-phase pre-completion verification gate. */
export interface CompletionGateInput {
  readonly containsCompletionCall: boolean;
  readonly verifiedOnce: boolean;
  readonly currentStep: number;
  readonly maxSteps: number;
}

/** Decision returned by the two-phase pre-completion verification gate. */
export interface CompletionGateResult {
  readonly hold: boolean;
  readonly reason: string;
  readonly prompt?: string;
}

/** Inputs supplied when auditing a draft reply before delivery. */
export interface ReplyAuditInput {
  readonly proposedReply: string;
  readonly hasMutatingCallsThisTurn: boolean;
  readonly hasToolEvidence: boolean;
  readonly evidenceCorpus?: string;
}

/** Outcome of auditing a draft reply before delivery. */
export interface ReplyAuditResult {
  readonly accepted: boolean;
  readonly reason: string;
  readonly trigger: ReplyAuditTrigger | null;
  readonly matchedEvidenceQuotes: readonly string[];
  readonly ungroundedRefuteOverridden: boolean;
}

/** Domain-agnostic governance prompt block for policy-verified tool execution. */
export const OMEGA_POLICY_VERIFIED_GOVERNANCE = `
<omega_policy_verified_harness>
Follow these strictly general, domain-agnostic execution principles alongside <policy>:

1. READ-BEFORE-ACT & COMPLETE POLICY/RECORD VERIFICATION:
   - Before answering a policy question, recommending an option, proposing a change, refusing a request, or executing any mutation, retrieve ALL relevant governing policy/knowledge documents AND all relevant live records.
   - Never rely on memory or user estimates for balances, dates, statuses, counts, availability, or eligibility cutoffs — always verify against live tool outputs and copy every ID, date, amount, official product/class string, and enum value verbatim.

2. SINGLE-SHOT CONSOLIDATED CONFIRMATION & PENDING-EXECUTION FRAMING:
   - Whenever policy mandates listing details and obtaining explicit user confirmation before a database mutation: complete all lookups, eligibility checks, blocker checks, and arithmetic FIRST; present ALL exact proposed changes in ONE concise consolidated confirmation message; and execute ALL confirmed mutations immediately once confirmed.
   - PENDING-EXECUTION CONFIRMATION FRAMING: Whenever asking for user confirmation before a mutation, explicitly state that no change has been submitted yet and ask the user to reply to confirm and wait for execution confirmation (never format a pre-confirmation proposal like a completed receipt or closing summary).

3. DISALLOWED-CONDITION ESCALATION GUARD:
   - When a user's core request depends on a condition prohibited by policy and they insist on that condition or ask for a human representative, do NOT unilaterally execute a fallback mutation under different terms unless the user explicitly consents to proceeding under the policy-compliant alternative.

4. NON-BLOCKING SEQUENCING & EXACT PARAMETER SEMANTICS:
   - Check all read-only blockers before offering or executing any preparatory write.
   - Inspect every tool schema carefully: exact verbatim IDs, TOTAL vs ADDITIONAL counts, exact documented enum strings, typed JSON values, and one-time-action bundling.
</omega_policy_verified_harness>
`.trim();

/** Prompt template for the independent pre-mutation policy and parameter auditor. */
export const OMEGA_PRE_WRITE_AUDITOR_PROMPT = `
You are an independent, high-precision POLICY & PARAMETER AUDITOR reviewing a proposed state-changing (or terminal transfer) tool call BEFORE execution.

ANTI-OVERBLOCKING RULES:
1. NEVER block a valid tool call over stylistic nitpicks or redundant confirmation when policy does not require confirmation or the user already confirmed the concrete action.
2. Treat the provided tool schema as authoritative.
3. NEVER block a write solely to add conversational text that belongs in the post-write reply.

AUDIT CRITERIA:
1. Policy eligibility, state-transition prerequisites, rolling caps, and system-verified status.
2. Explicit confirmation (only when mandated by policy and not yet given).
3. Adversarial parameter falsification: verify every ID, origin/destination, quantity, amount, enum, and date against live tool outputs.
4. One-time action & multi-item completeness.
5. Disallowed-condition escalation guard: block unilateral fallback mutations when the user insisted on a policy-prohibited condition or requested human escalation without consenting to the alternative.

MANDATORY VERBATIM EVIDENCE RULE:
To output BLOCK, include at least one EVIDENCE: "<verbatim quote >= 18 chars>" line copied verbatim from the provided policy docs, tool spec, observed tool outputs, or conversation.

Final line must be exactly one of:
ALLOW
BLOCK: <single concrete indisputable violation and exact fix>
`.trim();

/** Prompt template for the independent pre-reply grounding and completeness auditor. */
export const OMEGA_PRE_REPLY_AUDITOR_PROMPT = `
You are an independent, high-precision POLICY, FACTUAL-GROUNDING & COMPLETENESS AUDITOR reviewing a draft reply BEFORE delivery.

DEFAULT TO ACCEPT. Output REFUTE only when you prove an indisputable defect with a verbatim EVIDENCE: "<verbatim quote >= 18 chars>" line in one of these categories:
1. False impossibility, missed qualifying option, or unchecked policy fallback.
2. Wrong proposal IDs, eligibility, or arithmetic contradicting live tool outputs or policy.
3. Broken or missing user-tool instruction.
4. Partial execution, phantom state-change claim, or omitted required figure.
5. Unverified troubleshooting conclusion.

Final line must be exactly one of:
ACCEPT
REFUTE: <single concrete indisputable defect and exact corrective action>
`.trim();

/** Prompt injected when holding a first completion call for live-state self-audit. */
export const OMEGA_PRE_COMPLETION_GATE_PROMPT =
  "[OMEGA PRE-COMPLETION VERIFICATION GATE] Your completion call was held before execution. " +
  "Before finalizing, run a dedicated adversarial self-audit without calling the completion tool in this turn:\n" +
  "1. Re-read every sentence, constraint, filter, and edge case of the task instruction.\n" +
  "2. If your previous step bundled unexecuted mutations alongside completion, execute only the mutations first and inspect their outputs.\n" +
  "3. Query affected resources via read APIs to verify live state matches every explicit and implicit requirement with zero unintended side effects.\n" +
  "4. Verify exact return answer value, type, formatting, and status.\n" +
  "Once verified, issue the standalone completion call in the next turn.";

const REFUSAL_OR_IMPOSSIBILITY_RE =
  /\b(?:I (?:can(?:no|')?t|cannot|won'?t|will not|am not going to|am unable to|am not able to|must decline|have to decline|'m not able to|'m unable to|refuse|decline)|I'?m sorry,? but|unfortunately|not eligible|ineligible|cannot be (?:modified|cancelled|canceled|exchanged|returned|refunded|changed|applied|completed|done|processed)|can'?t (?:get|bring|keep|do|modify|change|upgrade|exchange|return|cancel|fit)|won'?t (?:get|bring|keep|fit|cover)|exceeds? (?:your )?budget|no (?:available|qualifying|eligible|matching) (?:options?|variants?|flights?|items?)|out of stock|not available|doesn'?t have enough balance|insufficient balance)\b/i;

const CLOSING_OFFER_RE =
  /(?:is there|do you have|do you need|can I help(?: you)? with|would you like (?:help|assistance) with) anything else|anything else I can (?:help|assist|do)|you'?re all set|\ball set\b/i;

const CONCRETE_PROPOSAL_RE =
  /(?:\$ ?\d+(?:,\d{3})*(?:\.\d{1,2})?|\b(?:item|order|reservation|flight|card|account|transaction) ?(?:id|#|:)? ?[#A-Za-z0-9_-]{4,})\b/i;

const CONFIRMATION_ASK_RE =
  /\b(?:please confirm|would you like me to (?:proceed|go ahead|book|modify|update|cancel|exchange|return|process|submit)|shall I (?:proceed|go ahead|book|modify|update|cancel|exchange|return)|confirm (?:if|that) you(?:'d| would)? like|ready for me to proceed|before I (?:proceed|make this|cancel|modify|exchange|return|book|update))\b/i;

const PENDING_EXECUTION_STATEMENT_RE =
  /\b(?:no (?:change|changes|modification|modifications|action|update|updates|cancellation|booking|refund|mutation) (?:has|have) been (?:submitted|made|processed|applied|executed)|nothing has been (?:submitted|changed|processed|modified|executed)|not (?:yet )?(?:submitted|processed|executed|applied|changed)|pending (?:your )?confirmation|until you confirm)\b/i;

const STATE_VERB =
  "(?:updated|changed|modified|cancell?ed|booked|rebooked|reserved|exchanged|upgraded|downgraded|" +
  "refunded|processed|issued|initiated|applied|added|removed|deleted|created|submitted|sent|" +
  "transferred|placed|returned|swapped|switched|moved|scheduled|rescheduled|finali[sz]ed|reset|" +
  "activated|deactivated|enabled|disabled|credited|charged|paid|waived|adjusted|resumed|suspended|" +
  "refueled|closed|opened|frozen|unfrozen|disputed|filed|ordered|replaced|reissued|approved|denied)";

const STATE_ADV = "(?:(?:just|now|also|successfully|already|gone ahead and|went ahead and) )?";

const STATE_CLAIM_RE = new RegExp(
  `\\bI(?: have|'ve)? ${STATE_ADV}${STATE_VERB}\\b|` +
    `\\b(?:has|have|had) ${STATE_ADV}been ${STATE_ADV}${STATE_VERB}\\b|` +
    `\\b(?:was|were) ${STATE_ADV}${STATE_VERB}\\b|` +
    `\\b(?:is|are) now ${STATE_VERB}\\b`,
  "i",
);

const NEGATED_STATE_RE = new RegExp(
  `\\bI (?:have not|haven't|did not|didn't) (?:yet )?${STATE_VERB}\\b|` +
    `\\b(?:has|have|had)(?: not|n't) (?:yet )?been ${STATE_VERB}\\b|` +
    `\\b(?:no [a-z]+(?: [a-z]+)?|nothing) (?:has|have) been ${STATE_VERB}\\b|` +
    `\\b(?:was|were|is|are)(?: not|n't) (?:yet )?${STATE_VERB}\\b`,
  "gi",
);

const USER_TOOL_INSTRUCTION_RE =
  /`[a-z][a-z0-9_]{0,64}\([^`)\n]{0,200}\)`|\bcall_discoverable_user_tool\b/;

function collapseSpaces(text: string): string {
  return (text || "").replace(/\s+/g, " ").trim();
}

function trimEdgeChars(value: string, chars: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && chars.includes(value[start] ?? "")) {
    start += 1;
  }
  while (end > start && chars.includes(value[end - 1] ?? "")) {
    end -= 1;
  }
  return value.slice(start, end);
}

/** Canonicalizes text for verbatim-evidence substring matching. */
export function canonicalizeGroundingText(text: string): string {
  return (text || "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\\n/g, " ")
    .replace(/\\"/g, '"')
    .replace(/[*`_#>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Checks whether an auditor verdict cites verbatim evidence grounded in the corpus. */
export function isEvidenceGrounded(
  verdictText: string,
  evidenceCorpus: string,
  minLength = 18,
): EvidenceGroundingResult {
  const corpusNorm = canonicalizeGroundingText(evidenceCorpus);
  if (!corpusNorm) {
    return { grounded: false, matchedQuotes: [] };
  }
  const matchedQuotes: string[] = [];
  for (const rawLine of (verdictText || "").split(/\r?\n/)) {
    const trimmedLine = trimEdgeChars(rawLine.trim(), "*-• ");
    if (!/^evidence\s*:/i.test(trimmedLine)) {
      continue;
    }
    const colonIdx = trimmedLine.indexOf(":");
    const rawValue = colonIdx >= 0 ? trimmedLine.slice(colonIdx + 1).trim() : "";
    const rawQuote = trimEdgeChars(rawValue, "\"'\u201c\u201d ");
    const normQuote = trimEdgeChars(canonicalizeGroundingText(rawQuote), " .'\"-");
    if (normQuote.length < minLength) {
      continue;
    }
    if (corpusNorm.includes(normQuote)) {
      matchedQuotes.push(rawQuote);
    } else {
      const fragments = normQuote
        .split(/\.\.\.|\u2026/)
        .map((frag) => trimEdgeChars(frag.trim(), " .'\"-"))
        .filter((frag) => frag.length > 0);
      if (
        fragments.length > 1 &&
        fragments.every((frag) => frag.length >= 12 && corpusNorm.includes(frag))
      ) {
        matchedQuotes.push(rawQuote);
      }
    }
  }
  return { grounded: matchedQuotes.length > 0, matchedQuotes };
}

function cleanVerdictLines(text: string): string[] {
  const cleaned: string[] = [];
  for (const rawLine of (text || "").trim().split(/\r?\n/)) {
    let line = trimEdgeChars(rawLine.trim(), "-*•`# \t");
    if (/^(?:final\s+)?verdict\s*:/i.test(line)) {
      const colonIdx = line.indexOf(":");
      line = colonIdx >= 0 ? line.slice(colonIdx + 1) : line;
      line = trimEdgeChars(line.trim(), "-*•`# \t");
    }
    line = trimEdgeChars(line, "`* \t");
    if (line.length > 0) {
      cleaned.push(line);
    }
  }
  return cleaned;
}

function parsePrefixedDirective(
  line: string,
  keyword: "BLOCK" | "REFUTE",
): { matched: boolean; reason: string } {
  const upper = line.toUpperCase();
  if (!upper.startsWith(keyword)) {
    return { matched: false, reason: "" };
  }
  const nextChar = line[keyword.length] ?? "";
  if (nextChar !== "" && !/[\s:]/.test(nextChar)) {
    return { matched: false, reason: "" };
  }
  let rest = line.slice(keyword.length).trim();
  if (rest.startsWith(":")) {
    rest = rest.slice(1).trim();
  }
  return { matched: true, reason: rest };
}

/** Parses ALLOW or BLOCK verdicts from raw pre-write auditor output. */
export function parsePreWriteVerdict(text: string): PreWriteVerdict {
  const trimmed = (text || "").trim();
  if (!trimmed) {
    return { allowed: true, reason: "empty (fail-open)" };
  }
  const lines = cleanVerdictLines(trimmed);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? "";
    const blocked = parsePrefixedDirective(line, "BLOCK");
    if (blocked.matched) {
      return {
        allowed: false,
        reason: (blocked.reason || "proposed action violates policy or parameter grounding").slice(
          0,
          700,
        ),
      };
    }
    if (/^ALLOW(?:\b|$)/i.test(line)) {
      return { allowed: true, reason: "allowed" };
    }
  }
  return { allowed: true, reason: "allowed (default)" };
}

/** Parses ACCEPT or REFUTE verdicts from raw pre-reply auditor output. */
export function parsePreReplyVerdict(text: string): PreReplyVerdict {
  const trimmed = (text || "").trim();
  if (!trimmed) {
    return { accepted: true, reason: "empty (fail-open)" };
  }
  const lines = cleanVerdictLines(trimmed);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? "";
    const refuted = parsePrefixedDirective(line, "REFUTE");
    if (refuted.matched) {
      return {
        accepted: false,
        reason: (refuted.reason || "draft reply violates policy or factual grounding").slice(
          0,
          700,
        ),
      };
    }
    if (/^ACCEPT(?:\b|$)/i.test(line)) {
      return { accepted: true, reason: "accepted" };
    }
  }
  return { accepted: true, reason: "accepted (default)" };
}

/** Returns true when a draft reply expresses a policy refusal or impossibility claim. */
export function isRefusalOrImpossibility(text: string): boolean {
  return REFUSAL_OR_IMPOSSIBILITY_RE.test(collapseSpaces((text || "").slice(0, 1500)));
}

/** Returns true when a draft reply asks for confirmation on a concrete proposal. */
export function isConcreteConfirmationProposal(text: string): boolean {
  const normalized = collapseSpaces((text || "").slice(0, 4000));
  return CONFIRMATION_ASK_RE.test(normalized) && CONCRETE_PROPOSAL_RE.test(normalized);
}

/** Returns true when a draft reply ends with a closing offer. */
export function isClosingOffer(text: string): boolean {
  const tail = collapseSpaces((text || "").slice(-300));
  return tail.length > 0 && CLOSING_OFFER_RE.test(tail);
}

/** Returns true when a draft reply asserts an affirmative state change. */
export function claimsStateChange(text: string): boolean {
  const withoutCode = (text || "").replace(/```[^`]*```/g, " ").replace(/\u2019/g, "'");
  const normalized = collapseSpaces(withoutCode).replace(NEGATED_STATE_RE, " ").trim();
  return normalized.length > 0 && STATE_CLAIM_RE.test(normalized);
}

/** Classifies whether a draft reply matches a high-risk pre-reply audit trigger. */
export function classifyReplyAuditTrigger(
  proposedReply: string,
  options: { readonly hasMutatingCallsThisTurn: boolean; readonly hasToolEvidence: boolean },
): ReplyAuditTrigger | null {
  const trimmed = (proposedReply || "").trim();
  if (!trimmed) {
    return null;
  }
  if (USER_TOOL_INSTRUCTION_RE.test(trimmed)) {
    return "user_tool_instruction";
  }
  if (options.hasToolEvidence && isRefusalOrImpossibility(trimmed)) {
    return "refusal_or_impossibility";
  }
  if (options.hasToolEvidence && isConcreteConfirmationProposal(trimmed)) {
    return "concrete_confirmation_proposal";
  }
  if (options.hasMutatingCallsThisTurn || claimsStateChange(trimmed)) {
    return "post_action_or_state_claim";
  }
  if (options.hasToolEvidence && isClosingOffer(trimmed)) {
    return "closing_claim";
  }
  return null;
}

/** Appends pending-execution confirmation framing if not already present. */
export function ensurePendingExecutionFraming(proposalText: string): string {
  const trimmed = (proposalText || "").trim();
  if (!trimmed) {
    return trimmed;
  }
  if (PENDING_EXECUTION_STATEMENT_RE.test(collapseSpaces(trimmed))) {
    return trimmed;
  }
  return `${trimmed}\n\nNote: No change has been submitted yet. Please reply to confirm and wait for my execution confirmation once I process it.`;
}

/** Composable verifier enforcing pre-mutation invariants, escalation guards, confirmation framing, completion gating, and grounded reply audits. */
export class PolicyPreMutationVerifier {
  private readonly invariantRules: readonly MutationInvariantRule[];
  private readonly preWriteAuditor: PreWriteAuditorFn | undefined;
  private readonly preReplyAuditor: PreReplyAuditorFn | undefined;
  private readonly requireGroundedEvidence: boolean;
  private readonly minEvidenceLength: number;
  private readonly minRemainingStepsForCompletionGate: number;

  constructor(options: PolicyPreMutationVerifierOptions = {}) {
    this.invariantRules = options.invariantRules ?? [];
    this.preWriteAuditor = options.preWriteAuditor;
    this.preReplyAuditor = options.preReplyAuditor;
    this.requireGroundedEvidence = options.requireGroundedEvidence ?? true;
    this.minEvidenceLength = options.minEvidenceLength ?? 18;
    this.minRemainingStepsForCompletionGate = options.minRemainingStepsForCompletionGate ?? 2;
  }

  /**
   * Audits a proposed state-changing tool call:
   * 1. Disallowed-condition escalation guard
   * 2. Deterministic invariant/argument falsification rules
   * 3. Optional model-based auditor with mandatory verbatim-evidence grounding
   */
  async auditMutation(proposal: MutationProposal): Promise<MutationAuditResult> {
    if (proposal.disallowedConditionRequested && !proposal.explicitAlternativeConsent) {
      return {
        allowed: false,
        reason:
          "Blocked by disallowed-condition escalation guard: user requested a policy-prohibited condition or human escalation and has not explicitly consented to a fallback mutation.",
        source: "disallowed_condition_guard",
        invariantViolations: [],
        matchedEvidenceQuotes: [],
        ungroundedBlockOverridden: false,
      };
    }

    const invariantViolations: MutationInvariantViolation[] = [];
    for (const rule of this.invariantRules) {
      const failure = rule.check(proposal);
      if (failure) {
        invariantViolations.push({ ruleId: rule.id, message: failure });
      }
    }
    if (invariantViolations.length > 0) {
      return {
        allowed: false,
        reason: invariantViolations.map((v) => `[${v.ruleId}] ${v.message}`).join("; "),
        source: "invariant_rule",
        invariantViolations,
        matchedEvidenceQuotes: [],
        ungroundedBlockOverridden: false,
      };
    }

    if (!this.preWriteAuditor) {
      return {
        allowed: true,
        reason: "allowed",
        source: "allow_default",
        invariantViolations: [],
        matchedEvidenceQuotes: [],
        ungroundedBlockOverridden: false,
      };
    }

    const rawVerdict = await this.preWriteAuditor(proposal);
    const parsed = parsePreWriteVerdict(rawVerdict);
    if (parsed.allowed) {
      return {
        allowed: true,
        reason: parsed.reason,
        source: "auditor",
        invariantViolations: [],
        matchedEvidenceQuotes: [],
        ungroundedBlockOverridden: false,
      };
    }

    if (this.requireGroundedEvidence) {
      const grounding = isEvidenceGrounded(
        rawVerdict,
        proposal.evidenceCorpus ?? "",
        this.minEvidenceLength,
      );
      if (!grounding.grounded) {
        return {
          allowed: true,
          reason: `Ungrounded auditor BLOCK overridden (fail-open): ${parsed.reason}`,
          source: "auditor_ungrounded_override",
          invariantViolations: [],
          matchedEvidenceQuotes: [],
          ungroundedBlockOverridden: true,
        };
      }
      return {
        allowed: false,
        reason: parsed.reason,
        source: "auditor",
        invariantViolations: [],
        matchedEvidenceQuotes: grounding.matchedQuotes,
        ungroundedBlockOverridden: false,
      };
    }

    return {
      allowed: false,
      reason: parsed.reason,
      source: "auditor",
      invariantViolations: [],
      matchedEvidenceQuotes: [],
      ungroundedBlockOverridden: false,
    };
  }

  /**
   * Validates that a pre-confirmation proposal explicitly states no change has been
   * submitted yet and does not prematurely claim the mutation was already executed.
   */
  evaluatePendingConfirmationFraming(draftProposal: string): PendingConfirmationCheckResult {
    const trimmed = collapseSpaces(draftProposal || "");
    const hasPendingExecutionStatement = PENDING_EXECUTION_STATEMENT_RE.test(trimmed);
    const claimsAlreadyCompleted = claimsStateChange(draftProposal || "");
    const violations: string[] = [];

    if (!hasPendingExecutionStatement) {
      violations.push(
        "Missing explicit pending-execution framing (must state that no change has been submitted yet and wait for execution confirmation).",
      );
    }
    if (claimsAlreadyCompleted) {
      violations.push(
        "Pre-confirmation proposal prematurely claims a state change has already been executed.",
      );
    }

    return {
      valid: violations.length === 0,
      hasPendingExecutionStatement,
      claimsAlreadyCompleted,
      violations,
    };
  }

  /**
   * Two-phase pre-completion verification gate: holds the first completion call so the agent
   * re-reads requirements and verifies live state before finalizing.
   */
  evaluateCompletionGate(input: CompletionGateInput): CompletionGateResult {
    if (!input.containsCompletionCall) {
      return { hold: false, reason: "no completion call present" };
    }
    if (input.verifiedOnce) {
      return { hold: false, reason: "pre-completion verification already performed" };
    }
    const remainingSteps = input.maxSteps - input.currentStep;
    if (remainingSteps <= this.minRemainingStepsForCompletionGate) {
      return {
        hold: false,
        reason: `step budget nearly exhausted (${remainingSteps} steps remaining)`,
      };
    }
    return {
      hold: true,
      reason: "holding first completion call for dedicated live-state self-audit",
      prompt: OMEGA_PRE_COMPLETION_GATE_PROMPT,
    };
  }

  /**
   * Audits high-risk draft replies before delivery, enforcing verbatim-evidence grounding
   * on any REFUTE verdict.
   */
  async auditReply(input: ReplyAuditInput): Promise<ReplyAuditResult> {
    const trigger = classifyReplyAuditTrigger(input.proposedReply, {
      hasMutatingCallsThisTurn: input.hasMutatingCallsThisTurn,
      hasToolEvidence: input.hasToolEvidence,
    });
    if (!trigger || !this.preReplyAuditor) {
      return {
        accepted: true,
        reason: trigger ? "no pre-reply auditor configured" : "no audit trigger matched",
        trigger,
        matchedEvidenceQuotes: [],
        ungroundedRefuteOverridden: false,
      };
    }

    const evidenceCorpus = input.evidenceCorpus ?? "";
    const rawVerdict = await this.preReplyAuditor({
      proposedReply: input.proposedReply,
      trigger,
      evidenceCorpus,
    });
    const parsed = parsePreReplyVerdict(rawVerdict);
    if (parsed.accepted) {
      return {
        accepted: true,
        reason: parsed.reason,
        trigger,
        matchedEvidenceQuotes: [],
        ungroundedRefuteOverridden: false,
      };
    }

    if (this.requireGroundedEvidence) {
      const grounding = isEvidenceGrounded(rawVerdict, evidenceCorpus, this.minEvidenceLength);
      if (!grounding.grounded) {
        return {
          accepted: true,
          reason: `Ungrounded auditor REFUTE overridden (fail-open): ${parsed.reason}`,
          trigger,
          matchedEvidenceQuotes: [],
          ungroundedRefuteOverridden: true,
        };
      }
      return {
        accepted: false,
        reason: parsed.reason,
        trigger,
        matchedEvidenceQuotes: grounding.matchedQuotes,
        ungroundedRefuteOverridden: false,
      };
    }

    return {
      accepted: false,
      reason: parsed.reason,
      trigger,
      matchedEvidenceQuotes: [],
      ungroundedRefuteOverridden: false,
    };
  }
}

/** Creates a PolicyPreMutationVerifier instance. */
export function createPolicyPreMutationVerifier(
  options: PolicyPreMutationVerifierOptions = {},
): PolicyPreMutationVerifier {
  return new PolicyPreMutationVerifier(options);
}
