import {
  auditChainAnchorPath,
  readAuditChainAnchor,
  writeAuditChainAnchor,
  OMEGA_AUDIT_CHAIN_ANCHOR_VERSION,
  type OmegaAuditChainAnchor,
  type OmegaAuditChainAnchorState
} from "./audit-chain-anchor.js";
import {
  auditChainWitnessPath,
  readAuditChainAnchorWitness,
  recordAuditChainAnchorWitness,
  type OmegaAuditChainAnchorWitnessState
} from "./audit-chain-anchor-witness.js";
export {
  makeAuditChainAnchorWitness,
  OMEGA_AUDIT_CHAIN_WITNESS_VERSION,
  type OmegaAuditChainAnchorWitness,
  type OmegaAuditChainAnchorWitnessState
} from "./audit-chain-anchor-witness.js";
import {
  readAuditChainOffsiteWitness,
  recordAuditChainOffsiteWitness
} from "./audit-chain-anchor-offsite-witness.js";
import { auditChainExtendsAnchor } from "./audit-chain-verify.js";

/**
 * THE HEIGHT COMMITMENT FOR THE CAPABILITY-PACK MUTATION JOURNAL (GATE-CMP-005).
 *
 * `journal.jsonl` is hash-chained, so it already caught an EDITED entry. A hash chain authenticates
 * ORDER and CONTENT and is structurally blind to LENGTH: deleting the NEWEST line — `apply_completed`,
 * the record proving files were written — leaves a shorter journal that links to itself perfectly, and
 * deleting the file leaves an empty one. Both verified `ok`. Detecting that needs a statement made from
 * OUTSIDE the journal, and there was none.
 *
 * This is the SAME repair GATE-CMP-001 made to the control audit chain, reusing its modules rather than
 * inventing a second pattern: `audit-chain-anchor.ts` (the signed height record, and the sidecar path),
 * `audit-chain-verify.ts` (`auditChainExtendsAnchor`, the single definition of "the commitment holds"),
 * and an `anchored` marker inside each hashed entry so deleting the sidecar is itself a reported break.
 *
 * THE UPGRADE PATH, WHICH IS THE WHOLE POINT (round 2). The first cut of this fix defended only
 * journals written ENTIRELY by an anchoring build, and said so as a back-compat feature: "a pre-anchor
 * journal carries no marker and no anchor and verifies exactly as it did". That is the defect, restated
 * as a guarantee — every install in the field has such a journal until its next mutating verb, so the
 * filed attack (`sed -i '' '$d' journal.jsonl`) still printed "verified, Entries: 1, exit 0" on the
 * fixed binary. A height commitment that only covers journals born after the upgrade protects nobody
 * who upgraded. So the answer to "how tall should this journal be?" has THREE values, not two:
 *
 *   anchored   — an authenticated anchor stands and this journal still extends it. The only PASS.
 *   unanchored — nothing here is covered by a commitment: a pre-anchor journal, an empty workspace, or
 *                a journal whose anchoring evidence has been removed. NOT a pass, NOT a break: the
 *                verifier can say only "I cannot establish this", and it must say exactly that.
 *   broken     — a commitment is owed and not honoured. Reported, and the writer refuses to re-sign.
 *
 * `unanchored` is a real answer rather than a silent `ok` because the two states a silent `ok` conflates
 * are the attack and the fresh install: an empty journal with no anchor is what a new workspace looks
 * like AND what `rm journal.jsonl journal.jsonl.anchor` leaves behind. Nothing on disk can tell them
 * apart, so the honest report is that neither can be attested — never "verified, Entries: 0".
 *
 * ADOPTION closes the window: the first mutating verb on an unanchored journal commits its CURRENT
 * height, which brings the pre-anchor entries under the commitment from that moment on, and the writer
 * reports the adoption so the operator learns how many entries predate it. Anchoring cannot retroactively
 * establish what happened before it — the count of pre-anchor entries stays in every later verification
 * report, because that is the part of the ledger nobody can vouch for.
 *
 * ONE ANCHORING IS FOREVER (round 3). Round 2 left the label wrong in the one case its own new verb
 * created: on a journal whose entries ALL predate anchoring — every install that upgraded, brought under
 * a commitment by `--anchor` — `rm journal.jsonl.anchor` restored the exact bytes of a never-anchored
 * journal, so the verifier could only say `unanchored`. That is a DOWNGRADE, and the next step worked:
 * truncate the tail, run the product's own remedy, and get "verified / Height: anchored at 1 / exit 0"
 * over a journal missing its `apply_completed` record. The fact of anchoring therefore lives in a THIRD
 * place the sidecar's absence cannot erase — `audit-chain-anchor-witness.ts`, `journal.jsonl.witness` —
 * carrying a monotonic high-water height, so that losing the anchor is a BREAK and a journal shorter
 * than a height it has already been committed to is a BREAK. `witnessed` on the `anchored` state says
 * whether that record is actually in place, because a protection that silently is not there is the shape
 * of this whole defect.
 *
 * A COMMITMENT TO ZERO IS NOT A COMMITMENT (round 4). Round 3 left one anchor shape the verifier read as
 * attestation while three sibling rules in the same mechanism read it as nothing: `length: 0`. Because
 * `auditChainExtendsAnchor` is vacuously true at height zero, a signed zero-height anchor satisfied the
 * height rule over a journal of ANY height — truncated, or deleted outright. The file is content-
 * independent, so it is one constant that verifies everywhere rather than a forgery aimed at one journal,
 * and it restored the filed defect's own words on the fixed binary: "verified / Entries: 0 / exit 0".
 * A zero-height anchor is therefore a BREAK, not a pass and not a downgrade — no verb here writes one, so
 * an authenticated one was planted — and `commitCapabilityPackJournalHeight` will not write one either.
 *
 * A MISSING WITNESS IS A BREAK, NOT A SHRUG (round 5-7). Round 3 recorded the fact of anchoring in a
 * second file so that losing the ANCHOR became a break. It never asked the mirror-image question, and
 * the answer was written down as a feature: "removing the WITNESS alone changes nothing: the anchor
 * still stands, and the fact is re-recorded". That sentence is the defect. On a fully anchored FRESH
 * install of the fixed build, with no forging and three plain file operations:
 *
 *     install --apply                       -> verified / Entries: 2 / Height: anchored at 2   exit 0
 *     cp journal.jsonl journal.jsonl.anchor save/
 *     rollback --apply                      -> verified / Entries: 3 / Height: anchored at 3   exit 0
 *     cp save/* .  &&  rm journal.jsonl.witness
 *     capability-packs journal              -> verified / Entries: 2 / Height: anchored at 2   exit 0
 *
 * The `rollback --apply` record is gone and the product says verified. Worse than silence: the verifier's
 * own LATCH then wrote a FRESH witness at the rolled-back height, so the product manufactured the
 * evidence that the shortened journal is the whole journal. The witness existed only to catch the
 * attacker in front of it (delete the anchor) and was blind to the one behind it (delete the witness,
 * then roll the pair back), which is the third time this defect has been repaired one attacker deep.
 *
 * So: EVERY anchor this product writes is followed by a witness write — `commitCapabilityPackJournalHeight`
 * is the only writer of an anchor over this journal and it records the witness immediately after, and no
 * RELEASED build has ever written an anchor here at all (anchoring is unreleased work on this branch).
 * An authenticated anchor therefore ENTAILS a witness beside it, and a missing one is not an absence of
 * evidence but evidence: it was deleted. This is a rule about the mechanism, not an enumeration of
 * attacks, so it needs no new field and no version marker — the demand travels with every copy of the
 * anchor an attacker can restore, because it is the anchor's EXISTENCE that makes it, not a byte inside.
 *
 * THE COST, NAMED, as round 3 named its own: a crash between the anchor rename and the witness rename on
 * the FIRST anchoring of a journal leaves an anchor with no witness, and that now reports a break. This
 * product already accepts exactly that trade one step earlier — `appendEntry` fsyncs the journal line
 * BEFORE committing the height, so a crash in THAT window leaves anchored entries with no anchor, which
 * `capabilityPackJournalHeightState` has reported as a break since round 1. A later crash is harmless:
 * it leaves a witness that merely LAGS, which is a report, not a break.
 *
 * THREAT MODEL, STATED PLAINLY: the journal's own chain is UNKEYED sha256, so the anchor and the witness
 * this ledger writes by default are unkeyed too — height is now covered where it was not covered at all,
 * but an insider who rewrites hashes can rewrite both. `key` exists so a caller holding a writer secret
 * gets HMAC and real insider-tamper-evidence; nothing in the CLI passes one yet.
 * The witness raises the deletion from ONE file to TWO; it does not make it impossible. An actor who
 * deletes `journal.jsonl.anchor` AND `journal.jsonl.witness` leaves nothing anchored, and lands on
 * `unanchored` — an alarm and a non-zero exit, never a pass, with the pre-anchor count in every later
 * report — from which a legitimate verb can still re-adopt the shortened journal. Making THAT impossible
 * needs a witness this product does not have (an off-box WORM log, or a keyed writer).
 */

/** The minimum an entry must expose to be covered by a height commitment. */
export interface CapabilityPackJournalAnchorableEntry {
  /** The entry id, carried into the anchor so a truncation break can NAME what vanished. */
  readonly id: string;
  readonly hash: string;
  /** Present on every entry written by an anchoring build; inside the hashed payload, so unstrippable. */
  readonly anchored?: true;
}

/** A height break, shaped for `CapabilityPackJournalIssue`. */
export interface CapabilityPackJournalHeightIssue {
  readonly sequence?: number;
  readonly code: "length_anchor_mismatch";
  readonly message: string;
}

/**
 * What the signed height commitment says about a journal. The single rule, stated once, for all three
 * anchor states — read by the verifier (which reports it), by the CLI (which refuses to print
 * "verified" without it) and by the writer (which adopts on `unanchored` and refuses to re-sign on
 * `broken`, so appending to a truncated journal cannot launder the truncation).
 */
export type CapabilityPackJournalHeightState =
  | {
      readonly kind: "anchored";
      /** The height the standing anchor commits to. */
      readonly committedHeight: number;
      /** Entries written before anchoring: covered by the commitment NOW, unvouched-for BEFORE it. */
      readonly preAnchorEntries: number;
      /**
       * A durable witness stands beside this journal, so LOSING the anchor is a break rather than a
       * quiet return to `unanchored`. False means the fact of anchoring rests on the sidecar alone —
       * the state the round-2 build left every adopted journal in — and the caller must SAY SO rather
       * than let the operator assume a protection that is not there.
       */
      readonly witnessed: boolean;
      /**
       * A record of this same commitment stands OFF-SITE — under the machine-global Omega home, where
       * a `cp` inside the workspace cannot reach it — and does not contradict this journal. False means
       * no such record was found for this ledger on this machine (a moved, cloned or freshly checked-out
       * workspace has none, and that is not a break), so the coordinated rollback of every file beside
       * the journal is NOT covered here and the caller must say so.
       */
      readonly corroborated: boolean;
    }
  | { readonly kind: "unanchored"; readonly entries: number; readonly message: string }
  | { readonly kind: "broken"; readonly issue: CapabilityPackJournalHeightIssue };

export { auditChainAnchorPath as capabilityPackJournalAnchorPath };
export { auditChainWitnessPath as capabilityPackJournalWitnessPath };

/** Read + authenticate the height commitment sitting beside the journal. */
export async function readCapabilityPackJournalAnchor(
  journalPath: string,
  key?: Buffer
): Promise<OmegaAuditChainAnchorState> {
  return readAuditChainAnchor(journalPath, key);
}

/** Read + authenticate the durable record that this journal has ever been anchored. */
export async function readCapabilityPackJournalWitness(
  journalPath: string,
  key?: Buffer
): Promise<OmegaAuditChainAnchorWitnessState> {
  return readAuditChainAnchorWitness(journalPath, key);
}

/**
 * Record the fact of anchoring where deleting the sidecar cannot reach it. Returns whether the journal
 * is now witnessed, so a caller that could not write (a read-only checkout, a permissions problem) can
 * SAY the protection is not in place rather than imply one that is not there.
 *
 * Safe to call on every successful anchored verification: the write is monotonic and idempotent, so the
 * first read by an upgraded build latches a journal the previous build anchored without a witness. That
 * upgrade window — an install anchored by the round-2 build, never verified since — is the one case this
 * mechanism still cannot see, and it closes the first time anything asks about the journal.
 */
export async function witnessCapabilityPackJournalHeight(
  journalPath: string,
  anchor: OmegaAuditChainAnchor,
  key?: Buffer
): Promise<boolean> {
  if (anchor.length === 0) {
    return false; // A commitment to height 0 commits to nothing, and recording it would invent a break.
  }
  try {
    return (
      (await recordAuditChainAnchorWitness(journalPath, key, {
        length: anchor.length,
        headEntryId: anchor.headEntryId
      })) !== undefined
    );
  } catch {
    return false;
  }
}

/**
 * Compare the journal against its committed height. FAILS CLOSED in every direction that has evidence
 * to fail on:
 *
 *   - anchored entries, or a WITNESS, and no anchor on disk        -> BREAK (the anchor was deleted)
 *   - a journal SHORTER than its witnessed high-water mark, or one
 *     whose witnessed head is no longer at that height              -> BREAK (the commitment was walked back)
 *   - an anchor or a witness that does not authenticate            -> BREAK (it was forged or edited)
 *   - no commitment and no evidence there ever was one             -> UNANCHORED, never a bare pass
 *
 * The witness is what makes the first two possible. Without it, an ADOPTED journal — one whose entries
 * all predate anchoring, which is every install that upgraded — is byte-identical to a never-anchored
 * one the moment the sidecar is deleted, so the verifier could only downgrade to `unanchored` and the
 * operator's next `--anchor` would then bless whatever height was left.
 */
export function capabilityPackJournalHeightState(
  entries: readonly CapabilityPackJournalAnchorableEntry[],
  anchor: OmegaAuditChainAnchorState,
  witness: OmegaAuditChainAnchorWitnessState = { kind: "absent" },
  offsite: OmegaAuditChainAnchorWitnessState = { kind: "absent" }
): CapabilityPackJournalHeightState {
  const anchoredEntries = entries.filter((entry) => entry.anchored === true).length;
  if (witness.kind === "invalid") {
    return broken(
      entries.length,
      `Capability-pack journal anchoring witness did not authenticate: ${witness.message}. The witness records that this journal has been anchored; a witness that cannot be read is evidence, not an absence of it.`
    );
  }
  if (offsite.kind === "invalid") {
    return broken(
      entries.length,
      `Capability-pack journal off-site anchoring record did not authenticate: ${offsite.message}. It is kept under the Omega home precisely so that the journal's own directory cannot reach it; one that cannot be read is evidence, not an absence of it.`
    );
  }
  for (const record of [witness, offsite]) {
    if (record.kind === "verified" && record.witness.highWaterLength === 0) {
      return zeroHeightRecordPlant(entries.length);
    }
  }
  // The OFF-SITE record contradicting this journal is a break wherever it is found — before the anchor
  // is even consulted, because the shape it exists to catch is the one where every file beside the
  // journal agrees with every other. `witnessBreak` is the same rule the beside-journal witness uses;
  // only the wording differs, so an operator is told WHICH record they are being measured against.
  const offsiteWalkedBack = witnessBreak(entries, offsite, "off-site");
  if (offsiteWalkedBack !== undefined) {
    return offsiteWalkedBack;
  }
  if (anchor.kind === "absent") {
    if (witness.kind === "verified") {
      const { highWaterLength, highWaterEntryId, firstAnchoredAt } = witness.witness;
      return broken(
        highWaterLength,
        `Capability-pack journal has been under a signed height commitment since ${firstAnchoredAt} — committed to ${highWaterLength} entr${highWaterLength === 1 ? "y" : "ies"} (anchored head ${highWaterEntryId}) — but its signed height anchor is missing from disk. An install that has been anchored cannot return to "unanchored" by deleting a file; restore the anchor beside this journal from backup, because a fresh signature over whatever is left would be the laundering this commitment exists to deny`
      );
    }
    if (offsite.kind === "verified") {
      const { highWaterLength, highWaterEntryId, firstAnchoredAt } = offsite.witness;
      return broken(
        highWaterLength,
        `Capability-pack journal has been under a signed height commitment since ${firstAnchoredAt} — committed to ${highWaterLength} entr${highWaterLength === 1 ? "y" : "ies"} (anchored head ${highWaterEntryId}), recorded off-site under the Omega home — but neither its signed height anchor nor the witness beside it is on disk. Deleting both files beside this journal does not undo the commitment; restore them from backup, because a fresh signature over whatever is left would be the laundering this commitment exists to deny`
      );
    }
    if (anchoredEntries > 0) {
      return broken(
        entries.length,
        `Capability-pack journal carries ${anchoredEntries} anchored entr${anchoredEntries === 1 ? "y" : "ies"} but its signed height anchor is missing from disk; an anchored journal cannot be verified without it`
      );
    }
    if (entries.length === 0) {
      return {
        kind: "unanchored",
        entries: 0,
        message:
          "There is no capability-pack journal here and no signed height anchor beside it. A workspace that never recorded a mutation and a workspace whose journal was deleted look identical on disk, so neither can be attested."
      };
    }
    return {
      kind: "unanchored",
      entries: entries.length,
      message: `All ${entries.length} entries predate this journal's height anchor (${OMEGA_AUDIT_CHAIN_ANCHOR_VERSION}), and no anchor stands beside it: integrity cannot be established for entries written before anchoring, because nothing outside the journal records how tall it should be.`
    };
  }
  if (anchor.kind === "invalid") {
    return broken(entries.length, `Capability-pack journal height anchor did not authenticate: ${anchor.message}`);
  }
  // A COMMITMENT TO ZERO IS NOT A COMMITMENT (GATE-CMP-005, round 4). Everything below reads
  // `anchor.anchor.length`, and every one of those rules is vacuous at zero: `auditChainExtendsAnchor`
  // returns true for ANY journal against a zero-height anchor, so the verifier fell straight through to
  // `anchored` and the CLI printed its strongest word. Measured on the shipped v8 binary, with no witness
  // beside the journal — the state of every install that has not yet been anchored, and of any anchored
  // one whose `.witness` was deleted:
  //
  //     rm journal.jsonl ; cp <168-byte constant> journal.jsonl.anchor
  //       -> "Capability-pack journal: verified / Entries: 0"   exit 0   attested: true
  //
  // which is the filed defect's own text, restored. The file is CONTENT-INDEPENDENT — `length: 0`,
  // `headHash: null`, `headEntryId: ""` — so unlike a height-matched forgery it needs no knowledge of the
  // journal at all: one constant, byte-identical on every install, verifies over any journal of any
  // height, truncated or deleted.
  //
  // Three sibling rules in this same mechanism already say height zero means nothing —
  // `witnessCapabilityPackJournalHeight` refuses to record it ("recording it would invent a break"),
  // `witnessBreak` ignores it ("nothing can contradict it"), and `anchor()` refuses to write one over an
  // empty journal. The verifier was the single place that read it as attestation. It is a BREAK rather
  // than a downgrade to `unanchored` because it is not an absence: no verb in this product writes a
  // zero-height anchor over this journal, so an authenticated one was PLANTED, and that is evidence.
  if (anchor.anchor.length === 0) {
    return broken(
      entries.length,
      `Capability-pack journal carries a signed height anchor committing to 0 entries beside a journal of ${entries.length} — a commitment to zero commits to nothing, and no capability-packs verb writes one, so this anchor was planted or corrupted rather than written by this product. Remove the anchor file beside this journal and restore the real one from backup; verification will then report any other commitment still standing over this journal. A fresh signature over whatever is left would be the laundering this commitment exists to deny`
    );
  }
  if (auditChainExtendsAnchor(entries, anchor.anchor)) {
    // THE WITNESS'S ABSENCE IS ITSELF A BREAK (GATE-CMP-005, round 7). An authenticated anchor stands
    // here, and the only writer of an anchor over this journal records a witness in the same call. So a
    // missing witness is not "a journal nobody witnessed yet" — that journal has no anchor either — it is
    // a witness that was REMOVED, and removing it is precisely how a rolled-back journal presents as an
    // ordinary shorter one: restore an older journal + its own genuine anchor, delete the record that
    // remembers the taller commitment, and every remaining rule lines up.
    if (witness.kind === "absent") {
      return broken(
        anchor.anchor.length,
        `Capability-pack journal carries a signed height anchor committing to ${anchor.anchor.length} entr${anchor.anchor.length === 1 ? "y" : "ies"} (anchored head ${anchor.anchor.headEntryId}) but the anchoring witness that is written beside every anchor this product commits is missing from disk. An install that has been anchored cannot present as one that never was; the witness is what remembers the tallest commitment ever made here, so its removal is the step that makes a rolled-back journal look ordinary. Restore it beside this journal from backup — a fresh signature over whatever is left would be the laundering this commitment exists to deny`
      );
    }
    // The anchor is satisfied — which is exactly what "delete the sidecar, truncate, re-anchor" produces,
    // because a truncated journal extends its own fresh short anchor perfectly. So ask the OTHER durable
    // record whether this journal is allowed to be this short.
    const walkedBack = witnessBreak(entries, witness, "beside");
    if (walkedBack !== undefined) {
      return walkedBack;
    }
    return {
      kind: "anchored",
      committedHeight: anchor.anchor.length,
      preAnchorEntries: entries.length - anchoredEntries,
      // CURRENT, not merely present — and since round 7 "present" is the only option left to reach here,
      // so this flag now says one thing: does the witness cover the height the anchor claims? A witness
      // that LAGS the anchor (the crash window between the two writes) protects only up to its own mark,
      // so deleting the newest entry and re-signing the anchor down to the witnessed height would pass.
      // Reporting that as witnessed would be the same "a protection that is not there" this defect is
      // made of; reporting it as not-current makes the verifier's own latch advance it on the next read.
      witnessed: witness.witness.highWaterLength >= anchor.anchor.length,
      // CURRENT, exactly as `witnessed` above is current, and for the identical reason: a record that
      // LAGS the anchor protects only up to its own mark. The off-site record is written last of the
      // three, so a crash after the anchor leaves one behind it, and reporting THAT as corroboration
      // would claim cover for a rollback to the lower height that it cannot actually refuse. False here
      // means one of two honest things — no off-site record on this machine (a workspace moved, cloned
      // or checked out here, or one an actor with the Omega home reached), or a record behind the
      // anchor — and the caller says so rather than folding either into "verified".
      corroborated: offsite.kind === "verified" && offsite.witness.highWaterLength >= anchor.anchor.length
    };
  }
  const { length: committed, headEntryId } = anchor.anchor;
  if (entries.length < committed) {
    const missing = committed - entries.length;
    return broken(
      committed,
      `Capability-pack journal holds ${entries.length} entries but its signed anchor commits to ${committed}; the ${missing} newest entr${missing === 1 ? "y was" : "ies were"} removed (anchored head ${headEntryId})`
    );
  }
  return broken(
    committed,
    `Capability-pack journal entry at sequence ${committed} is ${entries[committed - 1]!.id}, not the anchored head ${headEntryId}; the journal was truncated and re-written over the removed entries`
  );
}

/**
 * A COMMITMENT TO ZERO IS NOT A COMMITMENT — THE OTHER RECORD (GATE-CMP-005, round 7, found by
 * attacking round 7's own fix). Round 4 settled this for the ANCHOR and left both witness records
 * shrugging at the same value: "nothing can contradict it". Making the witness's ABSENCE a break then
 * handed that shrug a job, because a zero-height witness is a witness that is PRESENT. Measured on the
 * build that had just closed the filed residual:
 *
 *     roll journal + anchor back to height 2, plant a signed zero-height witness
 *       -> "Capability-pack journal: verified / Entries: 2 / Height: anchored at 2"   exit 0
 *     ...and the verifier's latch then ADVANCED the plant to height 2, minting the very record whose
 *        absence had just been made a break.
 *
 * Like the zero-height anchor it is CONTENT-INDEPENDENT — one constant, byte-identical on every install,
 * needing no knowledge of the journal — and no verb here writes one: `witnessCapabilityPackJournalHeight`
 * and `recordAuditChainOffsiteWitness` both refuse height 0, and every other caller passes an anchor
 * length of at least 1. So an authenticated one was PLANTED, and that is evidence, not an absence.
 */
function zeroHeightRecordPlant(journalLength: number): CapabilityPackJournalHeightState {
  return broken(
    0,
    `Capability-pack journal carries an anchoring record committing to 0 entries beside a journal of ${journalLength} — a commitment to zero commits to nothing, and no capability-packs verb writes one, so this record was planted or corrupted rather than written by this product. Restore the real one from backup; a fresh signature over whatever is left would be the laundering this commitment exists to deny`
  );
}

/**
 * The two ways a journal can contradict its own witness: it is SHORTER than a height it has already been
 * committed to, or the entry that commitment NAMED no longer sits at that height. The second is what
 * catches an actor who deletes the sidecar, rewrites the journal at the same length and signs a fresh
 * anchor over it.
 *
 * Deliberately NOT a rule about the anchor's own height. A legitimate crash between the journal flush
 * and the anchor write leaves an anchor SHORTER than the journal — and therefore shorter than the
 * witness, which is written after the anchor — and that prefix is benign, not a break. Nothing is lost
 * by allowing it: an actor who rolls the anchor back to hide a deletion still has to delete the entries,
 * and that is the first rule below.
 */
function witnessBreak(
  entries: readonly CapabilityPackJournalAnchorableEntry[],
  witness: OmegaAuditChainAnchorWitnessState,
  record: "beside" | "off-site"
): CapabilityPackJournalHeightState | undefined {
  if (witness.kind !== "verified") {
    return undefined;
  }
  const where =
    record === "beside"
      ? "witnessed"
      : "recorded off-site under the Omega home, where this journal's own directory cannot reach it —";
  const { highWaterLength, highWaterEntryId } = witness.witness;
  if (highWaterLength === 0) {
    return zeroHeightRecordPlant(entries.length);
  }
  if (entries.length < highWaterLength) {
    const missing = highWaterLength - entries.length;
    return broken(
      highWaterLength,
      `Capability-pack journal holds ${entries.length} entries but has already been committed to ${highWaterLength}; the ${missing} newest entr${missing === 1 ? "y was" : "ies were"} removed (${where} head ${highWaterEntryId})`
    );
  }
  if (entries[highWaterLength - 1]!.id !== highWaterEntryId) {
    return broken(
      highWaterLength,
      `Capability-pack journal entry at sequence ${highWaterLength} is ${entries[highWaterLength - 1]!.id}, not the ${where} head ${highWaterEntryId}; the journal was re-written over entries a standing height commitment had already covered`
    );
  }
  return undefined;
}

function broken(sequence: number, message: string): CapabilityPackJournalHeightState {
  return { kind: "broken", issue: { sequence, code: "length_anchor_mismatch", message } };
}

/**
 * Commit the journal's new height, MONOTONICALLY. A writer that blindly re-signed the current height
 * would undo the defence on its next append: truncate the tail, append once, and the fresh anchor would
 * bless the shortened journal. So the height only advances while the journal still EXTENDS the standing
 * commitment; otherwise the old commitment stays put and verification keeps reporting the break.
 *
 * `standing` is the commitment the CALLER already authenticated over the journal as it stood BEFORE its
 * own append — the writer must decide from the same durable bytes the verifier read, not from what is
 * on disk a moment later. When there is none, and none on disk, this ADOPTS: it commits the journal's
 * current height, pre-anchor entries included. That is the upgrade path, and the caller announces it.
 *
 * Call AFTER the journal line is durable: an anchor that lags by one entry verifies as a prefix, while
 * an anchor that LEADS the journal is a false break an operator cannot tell from an attack.
 */
export async function commitCapabilityPackJournalHeight(
  journalPath: string,
  entries: readonly CapabilityPackJournalAnchorableEntry[],
  options?: {
    readonly key?: Buffer;
    readonly standing?: OmegaAuditChainAnchor;
    /** Where the off-site copy of this commitment is kept. Injected: this module never reads the env. */
    readonly corroborationDir?: string;
  }
): Promise<OmegaAuditChainAnchor | undefined> {
  if (entries.length === 0) {
    // The verifier now calls a zero-height anchor over this journal a PLANT, on the grounds that no verb
    // here writes one. That has to be true of the writer, not just of the callers that happen to check
    // first today: `anchor()` refuses an empty journal and `appendEntry` always holds at least its own
    // entry, so this guard changes no reachable behaviour — it keeps the two readers of one fact from
    // ever disagreeing, which is the discipline the rest of this module is built on.
    return options?.standing;
  }
  const onDisk = await readAuditChainAnchor(journalPath, options?.key);
  if (onDisk.kind === "invalid") {
    return options?.standing; // A forged anchor is evidence; overwriting it would destroy the evidence.
  }
  const standing = tallest(options?.standing, onDisk.kind === "verified" ? onDisk.anchor : undefined);
  if (standing !== undefined && !auditChainExtendsAnchor(entries, standing)) {
    return standing;
  }
  // The same refusal, from the OTHER durable record, for the case the standing anchor is not on disk to
  // refuse with: the sidecar was deleted. Every caller in this product verifies first and is already
  // stopped by the reported break, but a height commitment that can be lowered by a direct call to the
  // writer is a commitment with a bypass, so the writer enforces monotonicity itself.
  const witness = await readAuditChainAnchorWitness(journalPath, options?.key);
  if (witness.kind === "invalid" || witnessBreak(entries, witness, "beside") !== undefined) {
    return standing;
  }
  // ...and from the record the journal's own directory cannot reach, which is the only one still
  // standing after an actor restores every file beside the journal to an earlier consistent state.
  const offsite = await readCapabilityPackJournalOffsiteWitness(journalPath, entries, options);
  if (offsite.kind === "invalid" || witnessBreak(entries, offsite, "off-site") !== undefined) {
    return standing;
  }
  // ...and the same refusal for the round-7 shape: an anchor stands on disk and the witness that this
  // writer records beside every anchor it writes is gone. The verifier calls that a break; the writer
  // must not be the one place that disagrees and quietly re-creates the deleted record at whatever
  // height is left, which is exactly what the verifier's latch used to do.
  if (onDisk.kind === "verified" && witness.kind === "absent") {
    return standing;
  }
  const head = entries[entries.length - 1];
  const anchor = await writeAuditChainAnchor(journalPath, options?.key, {
    length: entries.length,
    headHash: head?.hash ?? null,
    headEntryId: head?.id ?? ""
  });
  // AFTER the anchor is durable, and only ever upward: the witness is what makes the loss of that
  // anchor a break instead of a downgrade. A witness that led the anchor would be a false break; one
  // that lags it claims less than the anchor already proves, which costs nothing.
  await witnessCapabilityPackJournalHeight(journalPath, anchor, options?.key);
  // ...and the same mark off-site, last, for the same reason: a record that LED the anchor would be a
  // false break. Best effort by construction — a machine with no writable Omega home still verifies its
  // journal, and `corroborated` reports that the off-site half is not standing.
  if (options?.corroborationDir !== undefined && entries[0] !== undefined) {
    await recordAuditChainOffsiteWitness(options.corroborationDir, journalPath, entries[0].hash, options.key, {
      length: anchor.length,
      headEntryId: anchor.headEntryId
    });
  }
  return anchor;
}

/**
 * The off-site record for THIS journal, or `absent` when there is nowhere to look or nothing to key on.
 * The key is the journal's first entry hash, which no tail operation can change and which the chain
 * itself authenticates — so a wipe-and-reinstall at the same path starts a new record rather than
 * inheriting a commitment from a journal that no longer exists.
 */
export async function readCapabilityPackJournalOffsiteWitness(
  journalPath: string,
  entries: readonly CapabilityPackJournalAnchorableEntry[],
  options?: { readonly key?: Buffer; readonly corroborationDir?: string }
): Promise<OmegaAuditChainAnchorWitnessState> {
  const first = entries[0];
  if (options?.corroborationDir === undefined || first === undefined) {
    return { kind: "absent" };
  }
  return readAuditChainOffsiteWitness(options.corroborationDir, journalPath, first.hash, options.key);
}

/** Record the commitment off-site. Returns whether a record now stands, so a caller can SAY it does not. */
export async function witnessCapabilityPackJournalHeightOffsite(
  journalPath: string,
  entries: readonly CapabilityPackJournalAnchorableEntry[],
  anchor: OmegaAuditChainAnchor,
  options?: { readonly key?: Buffer; readonly corroborationDir?: string }
): Promise<boolean> {
  const first = entries[0];
  if (options?.corroborationDir === undefined || first === undefined) {
    return false;
  }
  return (
    (await recordAuditChainOffsiteWitness(options.corroborationDir, journalPath, first.hash, options.key, {
      length: anchor.length,
      headEntryId: anchor.headEntryId
    })) !== undefined
  );
}

function tallest(a?: OmegaAuditChainAnchor, b?: OmegaAuditChainAnchor): OmegaAuditChainAnchor | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return b.length > a.length ? b : a;
}
