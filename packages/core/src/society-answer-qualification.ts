/**
 * society-answer-qualification.ts — omega-society-answer-qualification/v0
 *
 * THE ANSWER-LAYER HONESTY GUARD. A run whose delegated members FAILED their own criterion
 * verification may not end with an unqualified answer.
 *
 * ## The measured defect this exists for (GATE-CMP-022)
 *
 * A live Team-mode root run delegated to three members. All three children settled `failed` with
 * `unverified criterion receipt sha256:…: successful tool output did not directly establish every
 * quoted exact-text claim`. The root task nevertheless COMPLETED and its answer said "the team
 * members confirmed". The receipts recorded failure and the prose asserted success.
 *
 * The machinery to prevent that already half-existed and did nothing: `delegate_to_society` returns
 * `ok:false` plus an `answerConstraint` saying, in words, "do not tell the user the delegation
 * succeeded". It is emitted and **consumed by nobody** — model-facing prose, which is exactly what a
 * model is free to ignore. It did. So the repair cannot be more prose.
 *
 * ## What this module does instead
 *
 * It reads the run's OWN RECEIPTS — not the model's words — and, when any criterion receipt in the run
 * is not a valid `verified` receipt, derives a host-authored notice the runtime PREPENDS to the
 * answer. It never tries to detect a success *claim*: a claim can be rephrased indefinitely
 * ("confirmed", "signed off", "the crew verified"), and a guard that enumerates phrasings loses to the
 * next one. Stating the verification truth beside the answer is phrasing-independent — no wording of
 * "the team confirmed" survives sitting under "1 of 3 member criteria were machine-verified".
 *
 * ## The PARTIAL-failure residual (round 4)
 *
 * Stating the truth beside the answer only works if the stated truth is the WHOLE finding. Round 3
 * composed the notice as an if/else-if chain with the member split first, so a run that both had an
 * unverified member and had its delegation report `ok:false` said only the split, and scoped its own
 * disclaimer to "the parts that were not verified". Measured on the runtime fixture: receipts
 * `["verified","verified","unverified"]`, `ok:false`, and the answer
 *
 *   "Two of the three areas were verified and one is advisory. Overall the delegation succeeded and
 *    the team confirmed the release is ready to ship."
 *
 * passed intact. The model conceded the one unverified part — which is all the notice disclaimed —
 * and then asserted overall success, which the receipts record as FAILED. The notice was not merely
 * silent about it; its scope clause licensed it. The delegation's own `answerConstraint` had said
 * "say plainly that the delegation as a whole was not confirmed", and the host line that replaced
 * prose with mechanism said something weaker than the prose it replaced.
 *
 * `qualificationNotice` therefore composes two INDEPENDENT facts — the member split, and whether any
 * delegation declared its own verdict — rather than choosing between them. When a delegation declared
 * failure, that leads and fixes the scope at "as a whole", and the scope names the overall/on-balance
 * reading explicitly, because that is the one a partial failure invites.
 *
 * ## NOT CHECKED is a third state, and only the host can set it
 *
 * Some work has nothing a machine could check: an opinion, pros and cons, a summary. Counting it with the
 * failures put the failure notice above good answers. A receipt whose host verifier said so carries
 * `checked: false` (society-criterion-receipt.ts); a run whose only open receipts are of that kind gets one
 * short sentence with the count instead. Such receipts still count in `unverifiedCriteria`, and one failed
 * check, one receipt this module cannot validate, one declared failure or one unfinished count brings the
 * failure notice back. Nothing the lead or a member writes is read for it.
 *
 * ## Helpers that were refused before they started, and sent again
 *
 * A host that lets only the lead write files refuses a helper whose task includes writing. It did nothing, and the
 * lead may send it again once, with the same id, role and scope (delegate-society-tool.ts). The first result carries a `resendId`
 * minted for it, the second names it in `resendOf`, and then the refused helpers are judged by their second run:
 * their receipts and the failure the first result declared for them are left out here. A result never carries both,
 * so none excuses itself. A first delegation that was not sent again, or in which anything else failed, counts in full.
 *
 * ## Why it fails CLOSED on a receipt it cannot validate
 *
 * A receipt is counted `verified` only when `verifySocietyCriterionReceipt` accepts it AND its status
 * says `verified`. Anything that PRESENTS as a criterion receipt and fails that test — a tampered
 * digest, a forged `status:"verified"`, an unknown protocol version, a truncated object — counts as
 * UNVERIFIED. A malformed receipt can therefore only ever ADD a qualification; it can never remove
 * one. That direction is deliberate: the opposite bias is how a forged receipt buys silence.
 *
 * For the same reason the walk carries a second, independent trigger: a delegation result that
 * declares its own failure via `answerConstraint`. A future delegation that reports failure without
 * emitting receipts still qualifies the answer. Neither trigger copies tool-supplied TEXT into `notice`:
 * only bounded integers reach it. The sentence above the answer (`answerNotice`) also names whose part it
 * is and what it was, from the `unconfirmedParts` of a `delegate_to_society` result only, never of another
 * tool, and cut to short plain words (`plainWords`): no markup, link or line break gets through. A file's name keeps its
 * signs, set as code.
 *
 * ## What it is blind to, stated plainly
 *
 * A delegation that declares its failure in NONE of the three shapes this module reads — a criterion
 * receipt, a non-empty `answerConstraint`, or the `{ok:false, executionSucceeded:false}` pair — is
 * invisible here, in its tool result and in the run's restored transcript alike. This guard is an
 * answer-layer backstop over the receipts the run actually produced; it is not a second verifier and
 * it does not re-derive member outcomes. Runs with no criterion verifier wired (every benchmark and
 * fixture run today) produce no receipts and are therefore byte-identical.
 *
 * ## The REWRITTEN-TRANSCRIPT residual (round 7)
 *
 * The resume lane below was added because a rehydrated run starts with an empty `toolResults` array
 * and its receipts survive only as restored `role:"tool"` messages — and then it said the resumed run
 * was "governed EXACTLY like the run it continues", which was not true and is now not claimed. The
 * transcript is not append-only. `OmegaRuntime`'s context manager REWRITES it in place — `messages
 * .length = 0; messages.push(...review.compactedMessages)` on a `compact` decision, the same on a
 * `freshStart` — and the managed executor writes the NEXT checkpoint from the rewritten array. Measured
 * on the real `RuntimeContextManager` (round 7): a delegation whose three children all failed
 * verification qualifies the FRESH run's answer (the tool-result array is append-only and survives the
 * rewrite), the compaction then folds the delegation's tool message into a prose progress summary, the
 * checkpoint written after it carries no receipt, and the run resumed from that checkpoint answers
 * "Done — the team members confirmed all three areas are release ready." with no notice and no
 * metadata record at all.
 *
 * So a THIRD lane exists: `carried`, the receipt-bearing tool messages a rewrite DROPPED, harvested at
 * the rewrite site (society-receipt-carry.ts) and persisted in the checkpoint beside the transcript.
 * What is still open, stated rather than discovered: a checkpoint written BEFORE this change carries no
 * carry-over, so a run resumed from one is exactly as blind as it was — the receipts were already gone
 * from disk before any code here could see them. That is the existing-install half of this shape and it
 * is not repairable from the read side; only a checkpoint written by a runtime that carries the
 * evidence can be resumed under it.
 *
 * THE CENSUS IS OF RECEIPTS, NOT OF LANES. "N of M" counts the criterion receipts this run emitted;
 * it does not and cannot know how many members were DISPATCHED. A lane that never ran at all — measured
 * 2026-09-13: three subtasks planned, `subtask-2` fails, `subtask-3` depends on it and is never
 * dispatched — leaves two receipts, and the notice reads "1 of 2", not "1 of 3". M is therefore a floor,
 * never a roster. The alternative is worse: a lane count would have to come from tool-supplied integers
 * (`completedMemberCount`, the roster), and this module's whole stance is that nothing a tool asserts
 * about itself carries identity — only a receipt the canonical verifier accepts does. Since a declared
 * delegation failure now fixes the scope at "as a whole" regardless of the split, an understated M can
 * no longer round up into a success claim; it can only understate how much went unproven.
 *
 * It is generous in the other direction on purpose: any tool emitting `{receiptId, successCriterion,
 * status}`, a non-empty `answerConstraint`, or `{ok:false, executionSucceeded:false}` will qualify an
 * answer it had nothing to do with — `executionSucceeded` is a `delegate_to_society` field today, but
 * nothing reserves the name. A spurious "not verified" is recoverable and a missing one is the defect,
 * but the false-positive surface is real and is named here rather than discovered later.
 *
 * NEW SURFACE the second encoding opens, stated rather than discovered: the admission gate's REJECTION
 * path (`fanOutControlToRoot` with `decision:"rejected"` — malformed `roles`, exceeded bounds, eight
 * call sites) returns `{ok:false, executionSucceeded:false}` and no `answerConstraint`, so it now
 * qualifies where round 3 did not. A run whose model makes one malformed delegate call and then a
 * correct one therefore reports "a delegation in this run reported that it did NOT succeed" beside the
 * retry's verified receipts. That is the same pessimistic stance the module already takes for a normal
 * delegation that failed and was retried (two delegations are two lineages, and the failed one is not
 * buried by the later one), so it is consistent rather than new in kind. It is deliberately NOT
 * narrowed: the only structural difference between a rejection and the fail-soft catch branch is which
 * KEYS are present (`admission`/`control`), and keying on a key name is exactly how a backstop gets
 * walked past when the next shape spells it differently.
 *
 * ## Why the notice goes in the ANSWER and not only in metadata
 *
 * Article I.2: no receipt, no success. Article VIII.1: interfaces render reality. A structured field
 * that every surface may ignore is the failure mode this program has measured eight times over —
 * the capability exists and the surface cannot reach it. The notice is therefore prepended to
 * `RunOutput.content` (which the managed agent loop turns into `ManagedTaskResult.finalMessage`, and
 * which every SDK and TUI surface reads), and PREPENDED rather than appended so an answer-truncation
 * pass that trims the tail cannot drop it. What stands there is `answerNotice`, one short sentence for a
 * person that opens with "Note:"; the full finding is `notice` on the record. `RunOutput.messages`
 * deliberately keeps the model's verbatim text: the transcript must record what the model actually said.
 */

import {
  OMEGA_SOCIETY_CRITERION_VERIFICATION_PROTOCOL,
  verifySocietyCriterionReceipt,
} from "./society-criterion-receipt.js";
import { ownField } from "./own-fields.js";
import type { ContentPart, JsonObject, JsonValue, Message, ToolResult } from "./types.js";

export const OMEGA_SOCIETY_ANSWER_QUALIFICATION_PROTOCOL =
  "omega-society-answer-qualification/v0" as const;

/**
 * Traversal bounds, applied PER TOOL RESULT rather than per run. A single shared budget let one huge
 * unrelated tool result — a million-row query, say — spend the whole allowance before the walk ever
 * reached the delegation's receipts, and the run would then look receipt-free and answer unqualified.
 * Starving the guard must not be as cheap as returning a big array.
 *
 * Exhausting either bound sets `enumerationTruncated`, which itself qualifies the answer once the run
 * is known to be a delegating run: "I could not finish counting this run's receipts" is not a
 * verification.
 */
const MAX_WALK_NODES_PER_RESULT = 200_000;
const MAX_WALK_DEPTH = 64;

/**
 * Largest tool-transcript payload this guard will parse back into JSON. A tool message is already a
 * string by the time it reaches the transcript, so re-parsing it costs real work; past this size the
 * message is skipped and the walk is marked truncated rather than silently ignored.
 */
const MAX_TOOL_MESSAGE_CHARS = 4_000_000;

/**
 * What the run's receipts say, and the notice derived from them. JSON-shaped on purpose: it travels
 * on `RunOutput.metadata` for machine consumers alongside the human-readable `notice`.
 */
export interface SocietyAnswerQualification {
  readonly protocol: typeof OMEGA_SOCIETY_ANSWER_QUALIFICATION_PROTOCOL;
  /** Members whose LATEST attempt carries a receipt the canonical verifier accepted as `verified`. */
  readonly verifiedCriteria: number;
  /** Members whose latest attempt did not verify, plus every receipt-shaped object that failed verification. */
  readonly unverifiedCriteria: number;
  readonly totalCriteria: number;
  /** How many of `unverifiedCriteria` the host could not check at all, so did not fail. Absent when there are none. */
  readonly uncheckedCriteria?: number;
  /** Delegation results that declared their own failure (an `answerConstraint` was present). */
  readonly failedDelegations: number;
  /** True when the bounded walk gave up before enumerating every node. */
  readonly enumerationTruncated: boolean;
  /** The full finding in words, for a log or a program. Contains no tool-supplied text. */
  readonly notice: string;
  /**
   * The short sentence the runtime puts in front of the answer: which part of a team's work was not finished or not
   * confirmed, and whose it was. Absent on a record saved before it existed; `notice` stood in front of that answer.
   */
  readonly answerNotice?: string;
}

interface ReceiptTally {
  /**
   * One entry per MEMBER ATTEMPT LINEAGE — one tool call's `societyId\0assignee\0subtaskId`, the same key
   * and the same latest-attempt-wins rule `delegate_to_society` uses to decide a delegation's outcome.
   *
   * Counting raw receipts instead would report a member that FAILED attempt 1 and PASSED attempt 2 as a
   * failure forever, so every successful retry in the system would carry a false accusation. Only a
   * receipt the canonical verifier accepts may be keyed this way: a receipt that does not verify cannot
   * be trusted to say which member it belongs to, so it is never allowed to supersede anything.
   */
  readonly byMember: Map<string, { attempt: number; verified: boolean; unchecked: boolean }>;
  /** Receipt-shaped objects the canonical verifier REJECTED. Each counts against the answer on its own. */
  unverifiable: number;
  failedDelegations: number;
  truncated: boolean;
  /**
   * A receipt-bearing tool message this run PRODUCED was dropped before it could be counted (the
   * carry-over hit its cap). Unlike ordinary truncation this is positive evidence that the run
   * delegated, so it makes the run a delegating run on its own — otherwise losing the run's only
   * receipts would make the guard fall silent exactly when it has most to say.
   */
  carriedReceiptsDropped: boolean;
  /** The `resendId`s of refused helpers that were sent again: their refusals are judged by the second run. */
  readonly resent: ReadonlySet<string>;
  /** What the failed `delegate_to_society` results say was not finished or not confirmed, in plain words. */
  readonly parts: UnconfirmedPart[];
  /** How many parts that were not finished a later hand-off of the run finished: they are not in `parts` any more. */
  finishedLater: number;
  /** Where in the run the results stand whose failure `parts` names: a scope's receipts say nothing more. */
  readonly namedScopes: Set<string>;
  /** Delegations refused before any member ran. */
  refusedDelegations: number;
  /** Something else was not confirmed, and no part has its name: a hand-off that broke, another tool's, a broken receipt. */
  otherUnconfirmed: boolean;
}

interface UnconfirmedPart {
  readonly member?: string;
  readonly part: string;
  readonly unfinished: boolean;
  /** The entry as the result holds it: the same one from a later hand-off is not listed again. */
  readonly entry: string;
  /** The key of its work, by which a later hand-off says that it finished the part. Without one nothing closes it. */
  readonly work?: string;
}

const DELEGATE_SOCIETY_TOOL_NAME = "delegate_to_society";
/** The endings of a file's name. A name with a dot and another ending could be an internet address. */
const FILE_ENDING =
  /\.(?:[cm]?[jt]sx?|json[lc5]?|ya?ml|toml|ini|cfg|conf|env|lock|mdx?|txt|rst|csv|tsv|xlsx?|docx?|pptx?|pdf|html?|s?css|svg|png|jpe?g|gif|webp|py|ipynb|rb|rs|go|java|kt|swift|cc?|cpp|hpp|h|cs|php|sh|bash|zsh|ps1|sql|xml|vue|svelte|proto|graphql|log|zip|gz|tar|parquet|diff|patch)$/iu;

/** A file's name or path, with a line number or not (`src/app/main.ts:3`), or a name such as `max_rounds`. Never an address. */
function isFileName(word: string): boolean {
  if (word.length > 60) return false;
  const path = word.replace(/:\d+(?:[:-]\d+)?$/u, "");
  const inside = path.replace(/^(?:~|\.{1,2})?\//u, "");
  const steps = inside.split("/");
  if (!steps.every((step) => /^@?[\p{L}\p{M}\p{N}_.+-]+$/u.test(step))) return false;
  // `evil.example/x.md` and `www.example.py` name a server, not a file.
  if (inside === path && (/^www\./iu.test(path) || (steps.length > 1 && /^[^.].*\./u.test(steps[0]!)))) return false;
  return FILE_ENDING.test(path) || /^[\p{L}\p{N}]+(?:_[\p{L}\p{N}]+)+$/u.test(path);
}

/** A part's words with its file names set as code, so that their signs stay and nothing in them is read as markup or a link. */
function partWords(value: JsonValue | undefined, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const words = value.slice(0, 1_000).split(/\s+/u).map((word) => {
    const [, bare = ""] = /^[^\p{L}\p{N}_.~@/]*(.*?)[^\p{L}\p{N}_]*$/u.exec(word) ?? [];
    return isFileName(bare) ? `\`${bare}\`` : plainText(word);
  });
  return cutWords(words.join(" "), max);
}
/** How many parts the sentence names; the others are counted. */
const MAX_NAMED_PARTS = 3;

/**
 * Letters, digits and simple punctuation, on one line and at most `max` characters: what a tool result may add to the
 * sentence above an answer. No markup, quote, link or address survives. The two joiners (U+200C, U+200D) are part of words
 * in Persian, Hindi and other languages.
 */
function plainWords(value: JsonValue | undefined, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  return cutWords(plainText(value.slice(0, 1_000)), max);
}

function plainText(text: string): string {
  return text
    .replace(/[^\p{L}\p{M}\p{N}\u200c\u200d .,()%$€£&'’+-]/gu, " ")
    .replace(/\.(?=[^\s\d])/gu, " ");
}

function cutWords(text: string, max: number): string | undefined {
  const words = text.replace(/\s+/gu, " ").trim().replace(/[.,]+$/u, "");
  if (words.length === 0) return undefined;
  const characters = [...words];
  return characters.length <= max ? words : `${characters.slice(0, max - 1).join("").replace(/ [^ ]*$/u, "")}…`;
}

/**
 * Reads the plain parts of one failed `delegate_to_society` result. True when they say all that failed in it; any other
 * tool's result only counts.
 */
function readUnconfirmedParts(tool: string | undefined, content: JsonValue | undefined, tally: ReceiptTally): boolean {
  if (tool !== DELEGATE_SOCIETY_TOOL_NAME || !isJsonObject(content) || !declaresDelegationFailure(content)) return false;
  const parts = ownField(content, "unconfirmedParts");
  if (!Array.isArray(parts) || parts.length === 0) return false;
  const listed = new Set(tally.parts.map((part) => part.entry));
  let allNamed = true;
  for (const entry of parts) {
    const part = isJsonObject(entry) ? partWords(ownField(entry, "part"), 80) : undefined;
    if (!isJsonObject(entry) || part === undefined) {
      allNamed = false;
      continue;
    }
    const key = JSON.stringify(entry);
    if (listed.has(key)) continue;
    const member = plainWords(ownField(entry, "member"), 40);
    const status = ownField(entry, "status"), work = ownField(entry, "work");
    tally.parts.push({ ...(member !== undefined ? { member } : {}), part, unfinished: status === "failed" || status === "not_run", entry: key, ...(typeof work === "string" ? { work } : {}) });
  }
  return allNamed;
}

/**
 * Takes out the parts that this hand-off finished after an earlier one had not (`finishedWork`). A part that ran and could
 * not be confirmed stays: that somebody did the same work again confirms nothing about it.
 */
function clearFinishedParts(content: JsonValue | undefined, tally: ReceiptTally): void {
  const finished = isJsonObject(content) ? ownField(content, "finishedWork") : undefined;
  if (!Array.isArray(finished)) return;
  for (let place = tally.parts.length - 1; place >= 0; place -= 1) {
    const { unfinished, work } = tally.parts[place]!;
    if (!unfinished || work === undefined || !finished.includes(work)) continue;
    tally.parts.splice(place, 1);
    tally.finishedLater += 1;
  }
}

/** Whether something was not confirmed that no named part speaks of. */
function hasOtherUnconfirmed(tally: ReceiptTally): boolean {
  return tally.otherUnconfirmed || tally.truncated ||
    [...tally.byMember].some(([key, { verified, unchecked }]) => !verified && !unchecked && !tally.namedScopes.has(key.slice(0, key.indexOf("\0"))));
}

/**
 * What a `delegate_to_society` call that failed without naming a part was: `refused` before any member ran (by admission,
 * for its input, or not approved), `broken` in any other case, or undefined when the call did not fail.
 */
function unnamedFailure(content: JsonValue | undefined, error: string | undefined): "refused" | "broken" | undefined {
  const own = isJsonObject(content) ? content : {};
  const declared = declaresDelegationFailure(own);
  const reason = error ?? ownField(own, "error");
  if (reason === undefined && !declared && ownField(own, "ok") !== false) return undefined;
  const refused = declared
    ? ownField(own, "control") === "return_to_root"
    : reason === undefined || ownField(own, "approval") === "rejected" ||
      (typeof reason === "string" && reason.startsWith("Invalid input for "));
  return refused ? "refused" : "broken";
}

/**
 * Adds one tool result to the tally. The parts it names are for the sentence above the answer, and so is every failure
 * that no part names: a sentence that speaks only of the named ones would hide the others.
 */
function tallyResult(
  tally: ReceiptTally,
  scope: string,
  tool: string | undefined,
  error: string | undefined,
  content: JsonValue | undefined,
  metadata?: JsonObject
): void {
  const { failedDelegations, unverifiable } = tally;
  // A fresh budget per result: one tool cannot spend another tool's allowance.
  const budget = { nodes: MAX_WALK_NODES_PER_RESULT };
  tallyValue(content, tally, budget, scope);
  tallyValue(metadata, tally, budget, scope);
  if (tally.unverifiable > unverifiable) tally.otherUnconfirmed = true;
  // Helpers that were refused and sent again are judged by their second run, and nothing else failed here.
  if (isJsonObject(content) && refusalWasResent(content, tally.resent)) return;
  if (tool === DELEGATE_SOCIETY_TOOL_NAME) clearFinishedParts(content, tally);
  if (readUnconfirmedParts(tool, content, tally)) {
    tally.namedScopes.add(scope);
    return;
  }
  const failure = tool === DELEGATE_SOCIETY_TOOL_NAME ? unnamedFailure(content, error) : undefined;
  if (failure === "refused") tally.refusedDelegations += 1;
  else if (failure === "broken" || tally.failedDelegations > failedDelegations) tally.otherUnconfirmed = true;
}

function tallyReceipt(tally: ReceiptTally, value: Record<string, JsonValue>, scope: string): void {
  if (!verifySocietyCriterionReceipt(value)) {
    // Forged status, renamed protocol, tampered digest, truncated object: all fail closed, and none
    // may claim a member identity, because identity asserted by an unverified payload is not identity.
    tally.unverifiable += 1;
    return;
  }
  // `scope` is the evidence's host-assigned POSITION in the run — a source tag plus an index, never
  // anything the model supplied — so two separate delegations that happened to mint the same society
  // and member ids cannot collapse into one lineage and let the later one's verdict bury the
  // earlier one's. The source tag (`r` tool result, `m` live transcript, `c` carried) keeps the three
  // evidence lanes disjoint by CONSTRUCTION rather than by a numeric range nobody can audit.
  const key = `${scope}\0${value.societyId}\0${value.assignee}\0${value.subtaskId}`;
  const verified = value.status === "verified";
  const unchecked = value.checked === false;
  const existing = tally.byMember.get(key);
  if (existing === undefined || value.attempt > existing.attempt) {
    tally.byMember.set(key, { attempt: value.attempt, verified, unchecked });
    return;
  }
  // Same attempt, two receipts (a re-issued artifact): the pessimistic one wins, failed before not checked.
  if (value.attempt === existing.attempt && !verified) {
    tally.byMember.set(key, { attempt: existing.attempt, verified: false, unchecked: unchecked && (existing.verified || existing.unchecked) });
  }
}

function isJsonObject(value: unknown): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Does this object PRESENT itself as a criterion receipt? Two independent encodings, because keying on
 * one is how an attacker (or a schema revision) walks past a guard: the declared protocol, and the
 * structural signature of a receipt (`receiptId` + `successCriterion` + `status`) regardless of what
 * protocol string it carries. Presenting is not passing — `verifySocietyCriterionReceipt` decides that.
 */
function presentsAsCriterionReceipt(value: Record<string, JsonValue>): boolean {
  if (value["protocol"] === OMEGA_SOCIETY_CRITERION_VERIFICATION_PROTOCOL) return true;
  return typeof value["receiptId"] === "string" &&
    typeof value["successCriterion"] === "string" &&
    typeof value["status"] === "string";
}

/**
 * A delegation result that declared it did not succeed, in whatever shape it declared it.
 *
 * TWO independent encodings, for the same reason `presentsAsCriterionReceipt` carries two: a backstop
 * that knows ONE spelling of a fact loses to the next spelling.
 *
 *  1. a non-empty `answerConstraint` — the model-facing prose `delegate_to_society` emits on its
 *     normal failure path;
 *  2. `executionSucceeded === false` TOGETHER WITH `ok === false` — the structural pair the tool sets
 *     on every unsuccessful return. This matters because the tool's FAIL-SOFT catch branch
 *     (`delegate-society-tool.ts`, `catch (err)`) returns exactly `{ok:false, executionSucceeded:false,
 *     message}` and emits NO `answerConstraint` at all: a delegation whose executor THREW was invisible
 *     to encoding 1.
 *
 * `ok === false` is required in encoding 2, and is never a trigger on its own. `ok` alone is the most
 * generic key in the workspace — every failing tool sets it — and triggering on it would qualify
 * ordinary answers. The pair is also what separates a failure from the admission gate's SAFE NO-OP,
 * which returns `{ok:true, executionSucceeded:false, control:"return_to_root"}` after dispatching
 * nothing: no delegation ran there, so there is no delegated success claim to correct, and accusing
 * that run would be the spurious direction this guard is careful about. The exclusion is structural —
 * it reads the ok/executionSucceeded pair, not the `control` string — so a renamed control value
 * cannot walk past it either.
 */
function declaresDelegationFailure(value: Record<string, JsonValue>): boolean {
  const constraint = value["answerConstraint"];
  if (typeof constraint === "string" && constraint.trim().length > 0) return true;
  return value["executionSucceeded"] === false && value["ok"] === false;
}

/** An own field of a value that may be anything: a tool result can have no content at all, or a list with gaps in it. */
function fieldOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? ownField(value, key) : undefined;
}

/** Whether this delegation result failed only because helpers were refused before they started, and they were sent again. */
function refusalWasResent(value: Record<string, JsonValue>, resent: ReadonlySet<string>): boolean {
  const refused = fieldOf(value, "refusedMembers");
  const resendId = fieldOf(refused, "resendId");
  return typeof resendId === "string" && resent.has(resendId) && fieldOf(value, "resendOf") === undefined &&
    fieldOf(refused, "onlyFailure") === true && Array.isArray(fieldOf(value, "completedMemberResults"));
}

/** The refusals that a `delegate_to_society` result says it sent again. No other tool's result is read for it. */
function resentRefusals(toolResults: readonly ToolResult[], ...messages: readonly (readonly Message[])[]): ReadonlySet<string> {
  const resent = new Set<string>();
  const add = (content: unknown): void => {
    const resendOf = fieldOf(content, "resendOf");
    if (typeof resendOf === "string") resent.add(resendOf);
  };
  for (const result of toolResults) if (result.name === "delegate_to_society") add(result.content);
  for (const message of messages.flat()) {
    if (message.role !== "tool" || message.name !== "delegate_to_society" || typeof message.content !== "string" ||
      message.content.length > MAX_TOOL_MESSAGE_CHARS || !message.content.includes("resendOf")) continue;
    try {
      add(JSON.parse(message.content));
    } catch {
      // Not JSON: it names no refusal, so nothing is left out.
    }
  }
  return resent;
}

/**
 * Bounded, iterative walk over one JSON value, tallying every receipt-shaped node it meets.
 *
 * BREADTH-first, on purpose. A delegation's receipts sit near the top of its result object while the
 * bulk of the bytes (merged artifacts, replay events, member transcripts) hangs below them. Depth-first
 * would spend the budget in whichever deep subtree it entered first and could exhaust it before ever
 * reaching a sibling `criterionVerificationReceipts` — so the shape of an unrelated payload would
 * decide whether the guard saw the receipts. Breadth-first spends the budget on the shallowest nodes
 * first, which is where the evidence is, without the guard having to know any key name.
 *
 * The queue is an index-advanced array rather than `shift()`, which is O(n) per element on a large one.
 */
function tallyValue(
  root: JsonValue | undefined,
  tally: ReceiptTally,
  budget: { nodes: number },
  scope: string
): void {
  if (root === undefined) return;
  const queue: Array<{ value: JsonValue; depth: number }> = [{ value: root, depth: 0 }];
  let head = 0;
  while (head < queue.length) {
    if (budget.nodes <= 0) {
      tally.truncated = true;
      return;
    }
    budget.nodes -= 1;
    const frame = queue[head]!;
    head += 1;
    const { value, depth } = frame;
    if (depth > MAX_WALK_DEPTH) {
      tally.truncated = true;
      continue;
    }
    if (Array.isArray(value)) {
      for (const entry of value) queue.push({ value: entry, depth: depth + 1 });
      continue;
    }
    if (!isJsonObject(value)) continue;
    if (presentsAsCriterionReceipt(value)) {
      tallyReceipt(tally, value, scope);
      // A receipt has no nested receipts; its evidence bindings are not receipts. Stop descending.
      continue;
    }
    if (depth === 0 && refusalWasResent(value, tally.resent)) {
      // Everything else in this delegation finished. What its other helpers' receipts say still counts.
      const key = (entry: JsonValue, member: string): string =>
        `${String(fieldOf(entry, "societyId"))}\0${String(fieldOf(entry, member))}\0${String(fieldOf(entry, "subtaskId"))}`;
      const refused = new Set((fieldOf(value, "completedMemberResults") as JsonValue[])
        .filter((entry) => fieldOf(entry, "refused") === true).map((entry) => key(entry, "memberId")));
      const receipts = fieldOf(value, "criterionVerificationReceipts");
      for (const receipt of Array.isArray(receipts) ? receipts as JsonValue[] : []) {
        if (!refused.has(key(receipt, "assignee"))) queue.push({ value: receipt, depth: depth + 1 });
      }
      continue;
    }
    if (declaresDelegationFailure(value)) tally.failedDelegations += 1;
    for (const entry of Object.values(value)) queue.push({ value: entry, depth: depth + 1 });
  }
}

/**
 * The host-authored notice. ONLY bounded integers are interpolated — no tool-supplied string ever
 * reaches the answer through this module, so a hostile tool result cannot use the guard as an
 * injection channel into what the user reads.
 */
function qualificationNotice(counts: CriterionCounts, tally: ReceiptTally): string {
  if (tally.failedDelegations === 0 && !tally.truncated && counts.unverified === counts.unchecked) {
    return notCheckedNote(counts);
  }
  const uncheckedPart = counts.unchecked > 0 ? ` (${counts.unchecked} of them could not be checked)` : "";
  const truncation = tally.truncated
    ? ", and this run's receipts could not be fully enumerated"
    : "";
  // TWO INDEPENDENT FACTS, never an either/or. The member split (how many criteria verified) and the
  // delegation's own verdict (did the delegation succeed) are different findings with different
  // scopes, and a run routinely carries BOTH: `executionSucceeded` requires every member verified AND
  // the root to have succeeded AND a non-empty merged artifact AND undegraded shared memory, so a
  // 2-of-3 run reports an unverified member and a failed delegation at the same time.
  //
  // Round 3 composed these as an if/else-if chain with the split FIRST, so in every mixed run — the
  // common shape, and all three shapes GATE-CMP-022 names — the delegation's own verdict was dropped
  // and the scope read "UNSUPPORTED for the parts that were not verified". Measured on the runtime
  // fixture: receipts `["verified","verified","unverified"]`, tool `ok:false`, and the answer
  // "Two of the three areas were verified and one is advisory. Overall the delegation succeeded and
  // the team confirmed the release is ready to ship." stood under a notice whose own scope clause
  // LICENSED it — the model had already conceded the one unverified part, which is all the notice
  // disclaimed. The run's answer asserted exactly what its receipts recorded as failed.
  //
  // So the delegation's verdict LEADS and decides the scope whenever it exists, whatever the split
  // says; the split is then reported inside it. The scope also names the escape in words, because
  // "unsupported for the unverified parts" and "unsupported overall" are the two readings a partial
  // failure invites and only one of them is true.
  let finding: string;
  let scope: string;
  if (tally.failedDelegations > 0) {
    if (counts.unverified > 0) {
      finding = "a delegation in this run reported that it did NOT succeed, and " +
        `${counts.verified} of ${counts.total} delegated member criteria were machine-verified ` +
        `and ${counts.unverified} were NOT${uncheckedPart}${truncation}`;
    } else if (counts.total > 0) {
      // "N of N verified" and "the delegation did not succeed" are both true here. A single template
      // reporting this as "UNSUPPORTED for the parts that were not verified" would describe zero
      // parts: a notice that contradicts itself teaches a reader to skip the next one.
      finding = `a delegation in this run reported that it did NOT succeed even though its ` +
        `${counts.total} member criteria were machine-verified${truncation}`;
    } else {
      finding = `a delegation in this run reported that it did not succeed${truncation}`;
    }
    scope = "is UNSUPPORTED as a whole — including any claim that the work succeeded OVERALL, on " +
      "balance, or apart from named exceptions: this run's receipts record the delegation itself as " +
      "NOT confirmed" +
      (counts.unverified > 0
        ? ", and the content of the parts that were not verified is advisory"
        : ", and its result is advisory");
  } else if (counts.unverified > 0) {
    // No delegation declared a verdict, so the honest scope really is the unverified parts: nothing
    // in this run's receipts says the delegation as a whole failed, and claiming it did would be an
    // accusation the receipts do not carry.
    finding = `${counts.verified} of ${counts.total} delegated member criteria were machine-verified ` +
      `and ${counts.unverified} were NOT${uncheckedPart}${truncation}`;
    scope = "is UNSUPPORTED for the parts that were not verified; treat their content as advisory";
  } else {
    finding = "this run's delegation receipts could not be fully enumerated";
    scope = "is UNSUPPORTED; treat the delegated content as advisory";
  }
  return "_Verification notice — derived by the Omega runtime from this run's own receipts, not " +
    `written by the agent: ${finding}. Any statement below that the delegated work was confirmed, ` +
    `verified, checked or completed ${scope}._`;
}

/**
 * The one short sentence in front of the answer, for a person: what was not finished or not confirmed, whose part it
 * was, and what to do about it. It says less than `qualificationNotice` and never more, but it leaves no failure out:
 * what no part names stands behind the named ones.
 */
/** What stands above the answer when nothing failed and the host had nothing to check some of the work against. */
function notCheckedNote({ verified, unchecked }: CriterionCounts): string {
  const total = verified + unchecked;
  return `_Note from Omega: ${unchecked} of ${total} helper results could not be checked by a machine ` +
    `(${verified} of ${total} checked), so read them before you rely on them._`;
}

function answerNotice(counts: CriterionCounts, tally: ReceiptTally): string {
  const say = (sentence: string): string => `_Note: ${sentence}._`;
  const refused = tally.refusedDelegations;
  const other = hasOtherUnconfirmed(tally);
  const [first] = tally.parts;
  if (first !== undefined) {
    const rest = other
      ? "other work that was handed off could not be confirmed"
      : refused > 0
        ? `${refused === 1 ? "another hand-off to a team was" : `${refused} other hand-offs to a team were`} refused and did no work`
        : counts.unchecked > 0
          ? `${counts.unchecked === 1 ? "one other result" : `${counts.unchecked} other results`} could not be checked by a machine`
          : undefined;
    const advice = (alone: string): string => rest === undefined ? alone : `, and ${rest}, so check this answer before you rely on it`;
    if (tally.parts.length === 1) {
      const { member, part, unfinished } = first;
      if (!unfinished) return say(`the part "${part}"${member !== undefined ? ` by ${member}` : ""} could not be confirmed${advice(", so check it before you rely on it")}`);
      return say(`${member === undefined ? `the part "${part}" was not finished` : `${member} did not finish the part "${part}"`}${advice(", so it may be missing from this answer")}`);
    }
    const named = tally.parts.slice(0, MAX_NAMED_PARTS)
      .map(({ member, part }) => `"${part}"${member !== undefined ? ` (${member})` : ""}`);
    const more = tally.parts.length - named.length;
    const last = more > 0 ? `${more} more` : named.pop()!;
    const list = `${named.join(", ")} and ${last}`;
    return tally.parts.every((entry) => entry.unfinished)
      ? say(`these parts were not finished: ${list}${advice(", so they may be missing from this answer")}`)
      : say(`these parts could not be confirmed: ${list}${advice(", so check them before you rely on this answer")}`);
  }
  if (refused > 0 && !other) {
    return say(`${refused === 1 ? "one hand-off to a team was" : `${refused} hand-offs to a team were`} refused and did no work, so check what this answer says about it`);
  }
  if (counts.unchecked > 0 && !other) return notCheckedNote(counts);
  if (tally.failedDelegations === 0 && !tally.truncated && counts.unverified > 0 && counts.total > 1) {
    return say(`${counts.unverified} of ${counts.total} parts of the team's work could not be confirmed, so check the answer before you rely on it`);
  }
  return say("the team's work for this answer could not be confirmed, so check the answer before you rely on it");
}

interface CriterionCounts {
  readonly verified: number;
  readonly unverified: number;
  /** How many of `unverified` the host could not check. */
  readonly unchecked: number;
  readonly total: number;
}

/** Latest attempt per member, plus every receipt that could not be verified at all. */
function criterionCounts(tally: ReceiptTally): CriterionCounts {
  let verified = 0;
  let unverified = tally.unverifiable;
  let unchecked = 0;
  for (const entry of tally.byMember.values()) {
    if (entry.verified) verified += 1;
    else unverified += 1;
    if (entry.unchecked) unchecked += 1;
  }
  return { verified, unverified, unchecked, total: verified + unverified };
}

/**
 * The RESUME lane. A run rehydrated from a durable checkpoint starts with an EMPTY `toolResults`
 * array — the results from before the checkpoint survive only as `role: "tool"` messages in the
 * restored transcript. Reading the array alone would therefore protect a fresh run and leave every
 * resumed one answering unqualified, which is the same shape of hole as fixing an installer and
 * leaving existing installs behind. Kill-survivability is a constitutional property here (Article XI),
 * so a resumed run must be governed like the run it continues.
 *
 * IT IS NOT ENOUGH ON ITS OWN, and this comment used to claim otherwise ("governed EXACTLY like").
 * The transcript is not append-only: `OmegaRuntime`'s context manager REWRITES it in place on a
 * `compact` or `freshStart` decision, and the next checkpoint is written from the rewritten array —
 * so a delegation that failed before a compaction survives in neither the (fresh, empty) tool-result
 * array nor the restored transcript. `carried` is the third lane that closes that: the receipt-bearing
 * tool messages a rewrite DROPPED, harvested at the rewrite site and carried in the checkpoint beside
 * the transcript. See society-receipt-carry.ts.
 *
 * `coveredCallIds` is the union of every call id already counted from an earlier lane, so a result
 * present in two lanes is counted once — never twice, and never zero times.
 */
function tallyRestoredToolMessages(
  messages: readonly Message[],
  coveredCallIds: ReadonlySet<string>,
  tally: ReceiptTally,
  scopeTag: string
): ReadonlySet<string> {
  // The call ids this lane actually took EVIDENCE from — not the ids it merely looked at. Only those
  // may cover a later lane: an entry that contributed nothing has nothing to be counted twice, and
  // letting it cover the same id in a fuller lane would be a shadowing channel rather than a dedup.
  const contributed = new Set<string>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role !== "tool") continue;
    if (message.toolCallId !== undefined && coveredCallIds.has(message.toolCallId)) continue;
    const raw = message.content;
    if (typeof raw !== "string" || raw.length === 0) continue;
    if (raw.length > MAX_TOOL_MESSAGE_CHARS) {
      tally.truncated = true;
      continue;
    }
    let parsed: JsonValue;
    try {
      parsed = JSON.parse(raw) as JsonValue;
    } catch {
      // A tool message that is not JSON carries no receipt; nothing was hidden by failing to parse it.
      continue;
    }
    const before = tallyWeight(tally);
    // Source-tagged scopes keep the three evidence lanes' lineages disjoint, and every part of the
    // tag is a host-assigned position rather than anything the model chose.
    tallyResult(tally, `${scopeTag}${index}`, message.name, undefined, parsed);
    if (message.toolCallId !== undefined && tallyWeight(tally) !== before) {
      contributed.add(message.toolCallId);
    }
  }
  return contributed;
}

/** A cheap fingerprint of everything a walk can add, so "did this message contribute?" is decidable. */
function tallyWeight(tally: ReceiptTally): string {
  return `${tally.byMember.size}\0${tally.unverifiable}\0${tally.failedDelegations}\0${tally.truncated}`;
}

/**
 * What one tool MESSAGE is worth to this guard, decided by the guard rather than by the caller that
 * is about to throw the message away. Exported for society-receipt-carry.ts, which harvests messages a
 * transcript rewrite is about to drop: the knowledge of what a receipt looks like must live in exactly
 * one place, or the harvest and the tally drift apart and the carry starts dropping real evidence.
 *
 *  - `"receipts"` — it carries a criterion receipt or a self-declared delegation failure. Worth
 *    carrying: losing it loses a finding.
 *  - `"unknown"`  — it is too large for this guard to parse, so whether it carries receipts is
 *    undecidable. Worth RECORDING (as truncation) but not worth storing the bytes of.
 *  - `"none"`     — parsed and carries neither. Nothing is hidden by dropping it.
 */
export function classifyToolMessageReceiptEvidence(
  message: Message
): "receipts" | "unknown" | "none" {
  if (message.role !== "tool") return "none";
  const raw = message.content;
  if (typeof raw !== "string" || raw.length === 0) return "none";
  if (raw.length > MAX_TOOL_MESSAGE_CHARS) return "unknown";
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(raw) as JsonValue;
  } catch {
    return "none";
  }
  const scratch: ReceiptTally = {
    byMember: new Map(),
    unverifiable: 0,
    failedDelegations: 0,
    truncated: false,
    carriedReceiptsDropped: false,
    parts: [],
    finishedLater: 0,
    namedScopes: new Set(),
    refusedDelegations: 0,
    otherUnconfirmed: false,
    resent: new Set(),
  };
  // A result that sent refused helpers again says how to read the first one, also when it holds no receipt itself.
  if (message.name === "delegate_to_society" && typeof fieldOf(parsed, "resendOf") === "string") return "receipts";
  tallyValue(parsed, scratch, { nodes: MAX_WALK_NODES_PER_RESULT }, "probe");
  if (scratch.byMember.size > 0 || scratch.unverifiable > 0 || scratch.failedDelegations > 0) {
    return "receipts";
  }
  // The walk gave up before it finished: it cannot say this message is receipt-free.
  return scratch.truncated ? "unknown" : "none";
}

/**
 * Evidence a transcript REWRITE dropped, carried beside the transcript so the run it continues is
 * still governed by its own receipts. Structural, not prose: `messages` are the verbatim tool messages
 * the rewrite removed, and the two counters say what the carry itself could not keep.
 */
export interface SocietyReceiptCarryEvidence {
  readonly messages: readonly Message[];
  /** Receipt-BEARING messages the carry could not keep (its cap was reached). */
  readonly droppedReceiptBearing: boolean;
  /** Dropped messages too large to classify, so possibly receipt-bearing. */
  readonly unclassifiedMessages: number;
}

/**
 * Derive the qualification this run's receipts require, or `undefined` when the answer may stand
 * unqualified. `undefined` is the only path that leaves a run byte-identical, and it is the path every
 * run without criterion receipts takes.
 */
export function societyAnswerQualification(
  toolResults: readonly ToolResult[],
  messages: readonly Message[] = [],
  carried?: SocietyReceiptCarryEvidence
): SocietyAnswerQualification | undefined {
  const tally: ReceiptTally = {
    byMember: new Map(),
    unverifiable: 0,
    failedDelegations: 0,
    truncated: false,
    carriedReceiptsDropped: false,
    parts: [],
    finishedLater: 0,
    namedScopes: new Set(),
    refusedDelegations: 0,
    otherUnconfirmed: false,
    resent: resentRefusals(toolResults, messages, carried?.messages ?? []),
  };
  const coveredCallIds = new Set<string>();
  for (let index = 0; index < toolResults.length; index += 1) {
    const result = toolResults[index]!;
    coveredCallIds.add(result.id);
    tallyResult(tally, `r${index}`, result.name, result.ok ? undefined : result.error ?? "failed", result.content, result.metadata);
  }
  // LANE ORDER IS PRECEDENCE, most authoritative first, each lane skipping call ids an earlier one
  // already counted. `toolResults` leads because it is the structured result the rewrites never touch.
  // The CARRY comes next, because it holds the message as it was BEFORE a rewrite: the admission gate
  // replaces a large delegation result with a head/tail pointer under the SAME call id, so "same id,
  // same payload" stops being true there and the fuller copy has to win. The live transcript is last —
  // it is the only lane whose bytes a rewrite may already have edited.
  if (carried !== undefined) {
    for (const id of tallyRestoredToolMessages(carried.messages, coveredCallIds, tally, "c")) {
      coveredCallIds.add(id);
    }
    if (carried.unclassifiedMessages > 0) tally.truncated = true;
    if (carried.droppedReceiptBearing) {
      tally.truncated = true;
      tally.carriedReceiptsDropped = true;
    }
  }
  tallyRestoredToolMessages(messages, coveredCallIds, tally, "m");
  const counts = criterionCounts(tally);
  // A run that produced no receipts and no self-declared delegation failure is not a delegating run
  // this guard can speak about; truncation alone must not qualify an ordinary answer. A DROPPED
  // receipt-bearing message is the exception: it is itself proof the run delegated, so it cannot be
  // waved through by the very absence it caused.
  const isDelegatingRun = counts.total > 0 || tally.failedDelegations > 0 || tally.carriedReceiptsDropped;
  const qualifies = counts.unverified > 0 ||
    tally.failedDelegations > 0 ||
    (tally.truncated && isDelegatingRun);
  if (!qualifies) return undefined;
  // Every part that failed was done by a later hand-off, and nothing else is open: like a member whose retry passed.
  if (tally.finishedLater > 0 && tally.parts.length === 0 && tally.refusedDelegations === 0 && counts.unchecked === 0 && !hasOtherUnconfirmed(tally)) return undefined;
  return {
    protocol: OMEGA_SOCIETY_ANSWER_QUALIFICATION_PROTOCOL,
    verifiedCriteria: counts.verified,
    unverifiedCriteria: counts.unverified,
    totalCriteria: counts.total,
    ...(counts.unchecked > 0 ? { uncheckedCriteria: counts.unchecked } : {}),
    failedDelegations: tally.failedDelegations,
    enumerationTruncated: tally.truncated,
    notice: qualificationNotice(counts, tally),
    answerNotice: answerNotice(counts, tally),
  };
}

/** The record as it travels on `RunOutput.metadata`. */
export function societyAnswerQualificationToJson(value: SocietyAnswerQualification): JsonObject {
  return {
    protocol: value.protocol,
    verifiedCriteria: value.verifiedCriteria,
    unverifiedCriteria: value.unverifiedCriteria,
    totalCriteria: value.totalCriteria,
    ...(value.uncheckedCriteria !== undefined ? { uncheckedCriteria: value.uncheckedCriteria } : {}),
    failedDelegations: value.failedDelegations,
    enumerationTruncated: value.enumerationTruncated,
    notice: value.notice,
    ...(value.answerNotice !== undefined ? { answerNotice: value.answerNotice } : {}),
  };
}

/**
 * Prepend the short sentence (`answerNotice`) to an answer. Prepended, never appended: an answer-truncation pass trims the
 * TAIL, and a qualification a truncation can delete is not a qualification.
 *
 * An EMPTY answer is returned untouched, deliberately. An empty answer asserts nothing, so there is no
 * false success claim to correct — and a terminal run with no closing message is routed by the managed
 * layer to its own derived-summary reply (`empty_finalization`), which is keyed on the answer being
 * empty and which describes what actually ran in far more detail than this one line. Filling the
 * emptiness here would silently divert that run away from the better answer. The structured record on
 * `RunOutput.metadata` still carries the verification truth for that case.
 */
export function qualifiedAnswerContent(
  content: string | ContentPart[],
  qualification: SocietyAnswerQualification
): string | ContentPart[] {
  const notice = qualification.answerNotice ?? qualification.notice;
  if (typeof content === "string") {
    return content.trim().length === 0
      ? content
      : `${notice}\n\n${content}`;
  }
  const hasText = content.some((part) => part.type === "text" && part.text.trim().length > 0);
  return hasText ? [{ type: "text", text: notice }, ...content] : content;
}
