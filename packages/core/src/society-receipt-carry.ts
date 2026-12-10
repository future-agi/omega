/**
 * society-receipt-carry.ts — omega-society-receipt-carry/v0
 *
 * THE RECEIPT LEDGER A TRANSCRIPT REWRITE CANNOT ERASE.
 *
 * ## The measured defect this exists for (GATE-CMP-022, round 7)
 *
 * `societyAnswerQualification` reads a run's criterion receipts from two places: the run's
 * `toolResults` array, and — for a run rehydrated from a durable checkpoint, whose array starts
 * empty — the `role:"tool"` messages of the restored transcript. Neither survives a REWRITE:
 *
 *   1. `OmegaRuntime` clears and refills `messages` in place on a context-manager `compact` or
 *      `freshStart` decision (`runtime.ts`: `messages.length = 0; messages.push(...)`);
 *   1b. the Stage-2.5 context ADMISSION GATE rewrites a large tool result's message content into a
 *      head/tail POINTER before it ever enters the transcript — found by attacking this module's own
 *      claim to survive "any transcript rewrite", which was two enumerations wearing a trenchcoat
 *      until a third rewrite that is not a transcript rewrite at all turned up;
 *   2. the managed executor writes the next transcript checkpoint FROM that rewritten array
 *      (`onTurnCommitted` → `writeTranscriptCheckpoint`);
 *   3. a kill then resumes the task from that checkpoint, with an empty `toolResults` array.
 *
 * Measured round 7 against the real `RuntimeContextManager`: a delegation whose three children all
 * failed criterion verification qualified the FRESH run's answer, the compaction folded its tool
 * message into a prose progress summary, and the run resumed from the resulting checkpoint answered
 * "Done — the team members confirmed all three areas are release ready." with no notice and no
 * `metadata.societyAnswerQualification` at all. The receipts said 0 of 3 verified.
 *
 * ## What this module does
 *
 * It is the run-scoped ledger of the receipt-bearing tool messages a rewrite DROPPED. The runtime
 * harvests into it at each rewrite site, BEFORE clearing the array, and hands the snapshot to two
 * places: the answer guard (as its third evidence lane) and `onTurnCommitted` (so the executor writes
 * it into the same checkpoint file as the transcript, and a resumed run is seeded from it).
 *
 * ## Design constraints it is built to
 *
 *  - VERBATIM MESSAGES, not a derived tally. The tally's lineage keys are this month's internal shape;
 *    a checkpoint outlives them. Carrying the messages the run already had means the guard can evolve
 *    without invalidating state that is already on disk.
 *  - WHAT IS RECEIPT-BEARING IS THE GUARD'S CALL, not this module's. `classifyToolMessageReceiptEvidence`
 *    lives with the receipt predicates it uses. Duplicating that judgement here is how the harvest and
 *    the tally drift apart until the carry is quietly dropping real evidence.
 *  - BOUNDED, and LOUD about its bound. A run can delegate in a loop; an unbounded ledger would grow
 *    the checkpoint without limit. So it caps — and a cap that silently discarded a receipt would be a
 *    guard blind to a shape and silent about its own blindness, which is the failure this program has
 *    filed under its own name. Hitting the cap sets `droppedReceiptBearing`, which the guard treats as
 *    proof the run delegated AND as truncation: the answer is qualified, never waved through.
 *  - NOT a wider trigger. A dropped message the guard classifies as carrying nothing is not recorded at
 *    all, so an ordinary run that compacts a large `sql_query` result is byte-identical. Only evidence
 *    the guard itself would have counted is kept.
 */

import {
  classifyToolMessageReceiptEvidence,
  type SocietyReceiptCarryEvidence,
} from "./society-answer-qualification.js";
import type { JsonObject, JsonValue, Message } from "./types.js";

export const OMEGA_SOCIETY_RECEIPT_CARRY_PROTOCOL = "omega-society-receipt-carry/v0" as const;

/**
 * Ledger bounds. A delegation result is the biggest thing that lands here, and the guard itself
 * refuses to parse a single tool message past 4 MB, so the total bound is the one that matters.
 */
const MAX_CARRIED_MESSAGES = 64;
const MAX_CARRIED_CHARS = 4_000_000;

/** The ledger as it travels on a checkpoint and into the guard. */
export interface SocietyReceiptCarry extends SocietyReceiptCarryEvidence {
  readonly protocol: typeof OMEGA_SOCIETY_RECEIPT_CARRY_PROTOCOL;
}

/** The run-scoped, mutable ledger. One per `OmegaRuntime.run` invocation. */
export interface SocietyReceiptCarryLedger {
  /**
   * Record the receipt-bearing tool messages `outgoing` holds that `retained` does not — i.e. the
   * evidence this rewrite is about to destroy. Call BEFORE the transcript array is cleared.
   */
  harvest(outgoing: readonly Message[], retained: readonly Message[]): void;
  /**
   * Record ONE message the transcript will not hold verbatim. The third rewrite is not a transcript
   * rewrite at all: the Stage-2.5 context ADMISSION GATE replaces a large tool result's content with a
   * head/tail pointer BEFORE it enters the transcript, so the message that lands there never carried
   * the receipts to begin with — a harvest comparing outgoing against retained would see nothing
   * missing. Unlike `harvest` this takes no retention test: the caller already knows the transcript
   * copy differs from this one.
   */
  record(message: Message): void;
  /** The ledger's current value, safe to persist and to hand to the guard. */
  snapshot(): SocietyReceiptCarry;
}

/**
 * Open a run's ledger, seeded from whatever a prior segment of the same run already carried. `prior`
 * comes off the durable checkpoint and is therefore UNTRUSTED input: it is normalized, never believed.
 */
export function createSocietyReceiptCarryLedger(prior?: unknown): SocietyReceiptCarryLedger {
  const seed = normalizeSocietyReceiptCarry(prior);
  const messages: Message[] = seed === undefined ? [] : [...seed.messages];
  const callIds = new Set<string>();
  for (const message of messages) {
    if (message.toolCallId !== undefined) callIds.add(message.toolCallId);
  }
  let chars = messages.reduce((sum, message) => sum + messageChars(message), 0);
  let droppedReceiptBearing = seed?.droppedReceiptBearing ?? false;
  let unclassifiedMessages = seed?.unclassifiedMessages ?? 0;

  const keep = (message: Message): void => {
    if (message.toolCallId !== undefined && callIds.has(message.toolCallId)) return;
    const evidence = classifyToolMessageReceiptEvidence(message);
    if (evidence === "none") return;
    if (evidence === "unknown") {
      // Too large for the guard to parse, so undecidable rather than empty. Recording the count
      // costs nothing and keeps the same weight the live lane gives an oversized message today;
      // storing its bytes would blow the ledger for a message nobody can read anyway.
      unclassifiedMessages += 1;
      return;
    }
    const size = messageChars(message);
    if (messages.length >= MAX_CARRIED_MESSAGES || chars + size > MAX_CARRIED_CHARS) {
      droppedReceiptBearing = true;
      return;
    }
    messages.push(message);
    chars += size;
    if (message.toolCallId !== undefined) callIds.add(message.toolCallId);
  };

  return {
    record: keep,
    harvest(outgoing, retained) {
      // A cloned message retains evidence only when its content is unchanged. A compactor may
      // preserve the tool call ID while replacing its payload with a summary or pointer.
      const keptObjects = new Set<Message>(retained);
      const keptByCallId = new Map<string, Message[]>();
      for (const message of retained) {
        if (message.role !== "tool" || message.toolCallId === undefined) continue;
        const candidates = keptByCallId.get(message.toolCallId) ?? [];
        candidates.push(message);
        keptByCallId.set(message.toolCallId, candidates);
      }
      for (const message of outgoing) {
        if (message.role !== "tool") continue;
        if (keptObjects.has(message)) continue;
        const unchanged = message.toolCallId === undefined ? false
          : keptByCallId.get(message.toolCallId)?.some((candidate) =>
            candidate.name === message.name && candidate.content === message.content);
        if (unchanged) continue;
        keep(message);
      }
    },
    snapshot() {
      return {
        protocol: OMEGA_SOCIETY_RECEIPT_CARRY_PROTOCOL,
        messages: [...messages],
        droppedReceiptBearing,
        unclassifiedMessages,
      };
    },
  };
}

/** The ledger as it is written into a checkpoint file. */
export function societyReceiptCarryToJson(value: SocietyReceiptCarry): JsonObject {
  return {
    protocol: value.protocol,
    messages: value.messages as unknown as JsonValue,
    droppedReceiptBearing: value.droppedReceiptBearing,
    unclassifiedMessages: value.unclassifiedMessages,
  };
}

/**
 * Validate a ledger read back from a checkpoint. Never throws: a resumable executor must not brick a
 * task on a bad cache. A ledger that fails validation is `undefined`, which is the pre-round-7
 * behaviour — blind, but no worse than blind.
 *
 * Fields are FLOORED, never trusted upward: a corrupt `unclassifiedMessages` can only ever add
 * truncation to an answer, never remove a qualification, so the parse is allowed to be generous.
 */
export function normalizeSocietyReceiptCarry(value: unknown): SocietyReceiptCarry | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record["protocol"] !== OMEGA_SOCIETY_RECEIPT_CARRY_PROTOCOL) return undefined;
  const rawMessages = record["messages"];
  if (!Array.isArray(rawMessages)) return undefined;
  const messages: Message[] = [];
  let chars = 0;
  for (const entry of rawMessages) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const message = entry as Record<string, unknown>;
    if (message["role"] !== "tool" || typeof message["content"] !== "string") continue;
    if (messages.length >= MAX_CARRIED_MESSAGES) break;
    const size = (message["content"] as string).length;
    if (chars + size > MAX_CARRIED_CHARS) break;
    chars += size;
    messages.push(entry as unknown as Message);
  }
  const dropped = record["droppedReceiptBearing"] === true || messages.length < rawMessages.length;
  const unclassified = record["unclassifiedMessages"];
  return {
    protocol: OMEGA_SOCIETY_RECEIPT_CARRY_PROTOCOL,
    messages,
    droppedReceiptBearing: dropped,
    unclassifiedMessages:
      typeof unclassified === "number" && Number.isSafeInteger(unclassified) && unclassified > 0
        ? unclassified
        : 0,
  };
}

function messageChars(message: Message): number {
  return typeof message.content === "string" ? message.content.length : 0;
}
