/** Opt-in, source-only admission of extracted assertions; not an extractor or an answerer.
 * Accepts ONE complete sentence: "As of YYYY-MM-DD, <subject>'s <slot> is <value>."
 * Subject/kind must be declared source metadata, never copied from a question or evaluation label.
 * Subjects use a conservative personal-name shape: 2-4 title-cased words, with optional hyphens.
 * Values are one alphabetic atom or unsigned integer, not multiword values or qualified clauses.
 * Only the dated prefix and terminal period are removed. No subspan can escape its surrounding clause.
 * Recording time stays on the original; only the explicitly stated event date reaches the resolver.
 * Deliberately rejects other prose, rewrites, implicit subjects, uncertain dates and supersession claims.
 * Research must audit every conversion; exact quotation does not establish that the source is truthful.
 */
import type { MemoryKind } from "../types.js";
import { slotShapedTokenCount, type SlotAssertion } from "./slot-extraction.js";
import { classifyFact, SLOT_ASSERTION_TOKEN_BOUND, type TypedFact } from "./typed-resolution.js";
import { regExpTest } from "../internal/own-fields.js";

// Reserved uncertainty/absence atoms in this adapter's English assertion grammar.
// Exact quotation and an event date do not turn these into determinate slot values.
const INDETERMINATE_VALUE_ATOM = /^(?:uncertain|unknown|unconfirmed|pending|undecided|unresolved|undetermined|unspecified|indeterminate|undefined|unestablished|unverified|unavailable|unidentified|unreported|undisclosed|unclear|unsettled|unassigned|undecidable|unknowable|ambiguous|tentative|provisional|tbd|tba)$/i;

export interface SlotAssertionSource extends TypedFact {
  readonly subject: string;
  readonly kind: MemoryKind;
}
export interface SlotAssertionProposal {
  readonly sourceId: string;
  /** UTF-16 offsets in the source text, end exclusive; this slice requires whole-source coverage. */
  readonly start: number;
  readonly end: number;
  readonly quote: string;
  readonly text: string;
  readonly subject: string;
  readonly kind: MemoryKind;
  readonly timestamp: string;
}
export interface ProvenancedSlotAssertion extends SlotAssertion {
  readonly timestamp: string;
  readonly kind: MemoryKind;
  readonly subject: string;
  readonly span: { readonly start: number; readonly end: number; readonly quote: string };
}
export type SlotAssertionAdapterReason =
  | "disabled" | "source-verified" | "source-mismatch" | "invalid-span" | "ambiguous-span"
  | "kind-mismatch" | "subject-mismatch" | "ambiguous-subject" | "unsupported-shape" | "unsupported-atom"
  | "unsupported-value"
  | "unorderable-date" | "time-mismatch" | "false-supersession" | "over-bound";
export interface SlotAssertionAdaptation {
  readonly status: "disabled" | "rejected" | "accepted";
  readonly reason: SlotAssertionAdapterReason;
  readonly original: SlotAssertionSource;
  readonly assertions: readonly ProvenancedSlotAssertion[];
  /** The adapter NEVER resolves or manufactures links; kind-specific laws belong to the resolver. */
  readonly links: readonly never[];
}

/** Admission requires own DATA properties. Inherited values and accessors are not source evidence. */
function ownData(value: unknown, key: PropertyKey): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}
function memoryKind(value: unknown): value is MemoryKind {
  return value === "working" || value === "semantic" || value === "preference" || value === "episodic" || value === "procedural";
}
/** A narrow name syntax, NOT entity resolution. Reserved referents refuse even when title-cased. */
function namedSubject(value: string): boolean {
  return /^\p{Lu}\p{Ll}+(?:-\p{Lu}\p{Ll}+)*(?: \p{Lu}\p{Ll}+(?:-\p{Lu}\p{Ll}+)*){1,3}$/u.test(value)
    && !value.split(/[ -]/).some((word) =>
      /^(?:i|me|my|mine|you|your|yours|he|him|his|she|her|hers|it|its|we|us|our|ours|they|them|their|theirs|this|that|these|those|the|a|an|some|any|each|every|one|other|another|either|neither|both|and|or|who|whom|whose|which|what|someone|somebody|anyone|anybody|everyone|everybody|unknown|unnamed|unidentified)$/i.test(word));
}
function calendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Pure proposal validation. Off unless enabled is an own data property equal to true.
 * Keep `original` separately; do not append it to `assertions` (that would double-count evidence).
 * No question, answer, gold, tag or aggregate-score field is consulted, even if present on the payload.
 */
export function adaptSlotAssertion(
  source: SlotAssertionSource,
  proposal: unknown,
  options: { readonly enabled?: boolean } = {}
): SlotAssertionAdaptation {
  const finish = (status: SlotAssertionAdaptation["status"], reason: SlotAssertionAdapterReason,
    assertions: readonly ProvenancedSlotAssertion[] = []): SlotAssertionAdaptation =>
    ({ status, reason, original: source, assertions, links: [] });
  const reject = (reason: SlotAssertionAdapterReason): SlotAssertionAdaptation => finish("rejected", reason);
  if (ownData(options, "enabled") !== true) return finish("disabled", "disabled");
  const id = ownData(source, "id"), text = ownData(source, "text");
  if (typeof id !== "string" || id.trim() === "" || typeof text !== "string" || text === "" || ownData(proposal, "sourceId") !== id) {
    return reject("source-mismatch");
  }
  const start = ownData(proposal, "start"), end = ownData(proposal, "end"), quote = ownData(proposal, "quote");
  if (typeof start !== "number" || typeof end !== "number" || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
    || start < 0 || end <= start || end > text.length || quote !== text.slice(start, end)) return reject("invalid-span");
  if (start !== 0 || end !== text.length) return reject("ambiguous-span");
  if (ownData(proposal, "supersedesId") !== undefined) return reject("false-supersession");
  const kind = ownData(source, "kind"), subject = ownData(source, "subject");
  if (!memoryKind(kind) || ownData(proposal, "kind") !== kind) return reject("kind-mismatch");
  if (typeof subject !== "string" || ownData(proposal, "subject") !== subject) return reject("subject-mismatch");
  if (!namedSubject(subject)) return reject("ambiguous-subject");
  const match = /^As of ([^,\r\n]+), ([^.!?\r\n]+)\.$/.exec(text);
  if (match === null || match[0] !== text) return reject("unsupported-shape");
  const timestamp = match[1], assertion = match[2], proposedTime = ownData(proposal, "timestamp");
  if (!calendarDate(timestamp) || !calendarDate(proposedTime)) return reject("unorderable-date");
  if (timestamp !== proposedTime) return reject("time-mismatch");
  if (assertion === undefined || !assertion.startsWith(`${subject}'s `)) return reject("subject-mismatch");
  const body = assertion.slice(subject.length + 3);
  const slot = /^[a-z]+(?:[ _][a-z]+){0,3} is (.+)$/.exec(body);
  if (slot === null) return reject("unsupported-shape");
  const value = slot[1];
  // Positive atomic shape: no spaces, hyphens or apostrophes can conceal an additional clause.
  // Do not trim qualifiers. Multiword values need a separately validated representation later.
  if (value === undefined || !/^(?:\p{L}+|[0-9]+)$/u.test(value)
    || /^(?:starting|tomorrow|today|yesterday|now|then|later|soon|eventually|probably|possibly|likely|unlikely|apparently|presumably|reportedly|allegedly|potentially|supposedly|seemingly)$/i.test(value)
    || regExpTest(INDETERMINATE_VALUE_ATOM, value)) {
    return reject("unsupported-value");
  }
  if (/\b(?:not|no|never|former|formerly|previous|previously|historical|past|old|maybe|perhaps|if|unless|and|or|but|was|were|will|would|could|should|might|may|since|until|before|after|when|because)\b/i.test(body)) return reject("unsupported-shape");
  if (ownData(proposal, "text") !== assertion) return reject("unsupported-atom");
  const inferred = classifyFact({ id, text: assertion });
  if (inferred === "mixed-or-unknown" || (inferred === "preference") !== (kind === "preference")) return reject("kind-mismatch");
  if (slotShapedTokenCount(assertion) > SLOT_ASSERTION_TOKEN_BOUND) return reject("over-bound");
  return finish("accepted", "source-verified", [{
    id: `${id}#slot`, text: assertion, timestamp, kind, sourceId: id, subject,
    pattern: "temporal-prefix-lift", span: { start, end, quote: text }
  }]);
}
