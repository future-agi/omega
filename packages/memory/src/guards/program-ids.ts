/**
 * The ids and digests a program writes into a data field. Their hex digits can hold a run that passes the card check, and a
 * masked id names nothing any more. This looks at the whole value of a structured field only: text is never read here, so
 * whatever the detectors find in text stays found. Internal to `@omega/memory`.
 */

/** A SHA-256 digest, alone or as `sha256-<digest>` / `sha256:<digest>` (fingerprints, artifact ids). */
const DIGEST = /^(?:sha256[-:])?[0-9a-f]{64}$/;
/**
 * The ids Omega cuts from a digest and writes into lesson data: a lesson of the collective memory (`lessonContentId`) and a
 * trace trend with its groups, actions and remediation plans. Exact forms only: any other word before such digits, a
 * customer number say, is read for card numbers as before.
 */
const LESSON_ID =
  /^(?:lesson-[0-9a-f]{24}|(?:trace_learning_trend|trace_trend_(?:group|action|remediation))_[0-9a-f]{16})$/;
/**
 * Digits alone behind one of these words are read as a card number. Nearly every id cut from a digest holds a letter; a
 * trend id without one (about 1 in 2,000) is still masked when its digits pass the card check (about 1 in 16,000).
 */
const HAS_HEX_LETTER = /[-_][0-9]*[a-f][0-9a-f]*$/;

/** Whether `value`, the whole of one data string or key, is a digest or a lesson id that a program made. */
export function isProgramId(value: string): boolean {
  return (
    regExpTest(DIGEST, value) || (regExpTest(LESSON_ID, value) && regExpTest(HAS_HEX_LETTER, value))
  );
}

import { regExpTest } from "../internal/own-fields.js";
