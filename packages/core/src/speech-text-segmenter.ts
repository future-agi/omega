/**
 * Cut text that arrives in pieces, as a model streams it, into segments to speak one at a time.
 *
 * `streamOmegaVoiceTurn` feeds each `voice.response.delta` to a segmenter and synthesizes every
 * segment it releases while the model is still writing, so the caller hears the first sentence
 * before the answer is done. A boundary only counts once the character after it has arrived: "3."
 * may still become "3.50", and "10:" may still become "10:00".
 */

/** How to cut streamed text into segments to speak. */
export interface OmegaSpeechSegmentationOptions {
  /**
   * Where a segment may end. `sentence`: after `.`, `!`, `?` or `…` (and any closing quotes or
   * brackets) followed by a space, and at a line break. `clause`: also after `,`, `;`, `:`, `—` or
   * `–` followed by a space.
   *
   * @default "sentence"
   */
  readonly boundary?: "sentence" | "clause";
  /**
   * A segment shorter than this many characters is not cut off on its own: it joins the text after
   * it, so "Sure." and "Mr." are not spoken alone. The text left when the answer ends is spoken
   * whatever its length. 0 cuts at every boundary.
   *
   * @default 12
   */
  readonly minChars?: number;
  /**
   * Text that runs longer than this many characters with no boundary is cut at its last space before
   * the limit (or at the limit, inside a word with no space), so a long sentence does not hold up the
   * audio.
   *
   * @default 300
   */
  readonly maxChars?: number;
  /**
   * Your own cut, in place of `boundary`, `minChars` and `maxChars`. It gets the text not yet
   * released and whether the answer is complete, and returns how many leading characters to release
   * now: 0 to wait for more. It is called again on what is left until it returns 0. When the answer
   * is complete, whatever it leaves is released as one last segment.
   */
  readonly split?: (pending: string, complete: boolean) => number;
}

/** A segmenter made by `createOmegaSpeechTextSegmenter`. */
export interface OmegaSpeechTextSegmenter {
  /** Add the next piece of text and return the segments it completes, trimmed, in order. */
  push(text: string): string[];
  /** The answer is complete: return the segments left, in order. Later calls return nothing. */
  finish(): string[];
  /** The text received but not yet released. */
  readonly pending: string;
}

const SENTENCE_BOUNDARY = /[.!?…]+["'”’)\]]*(?=\s)|\n/g;
const CLAUSE_BOUNDARY = /[.!?…,;:—–]+["'”’)\]]*(?=\s)|\n/g;

/** Create a segmenter that cuts streamed text into segments to speak. */
export function createOmegaSpeechTextSegmenter(options: OmegaSpeechSegmentationOptions = {}): OmegaSpeechTextSegmenter {
  const minChars = options.minChars ?? 12;
  const maxChars = options.maxChars ?? 300;
  if (!Number.isSafeInteger(minChars) || minChars < 0) {
    throw new RangeError(`Speech segmentation: minChars must be a whole number of 0 or more (got ${minChars}).`);
  }
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
    throw new RangeError(`Speech segmentation: maxChars must be a positive integer (got ${maxChars}).`);
  }
  if (maxChars < minChars) {
    throw new RangeError(`Speech segmentation: maxChars (${maxChars}) is below minChars (${minChars}).`);
  }
  const boundary = options.boundary === "clause" ? CLAUSE_BOUNDARY : SENTENCE_BOUNDARY;
  let pending = "";
  let finished = false;

  const take = (length: number, out: string[]) => {
    const segment = pending.slice(0, length).trim();
    pending = pending.slice(length);
    if (segment.length > 0) out.push(segment);
  };

  const boundaryCut = (): number | undefined => {
    boundary.lastIndex = 0;
    for (let match = boundary.exec(pending); match !== null; match = boundary.exec(pending)) {
      const end = match.index + match[0].length;
      if (pending.slice(0, end).trim().length >= minChars) return end;
    }
    return undefined;
  };

  const lengthCut = (): number | undefined => {
    if (pending.length <= maxChars) return undefined;
    const window = pending.slice(0, maxChars + 1);
    const space = Math.max(window.lastIndexOf(" "), window.lastIndexOf("\t"));
    return space > 0 ? space : maxChars;
  };

  const drain = (complete: boolean): string[] => {
    const out: string[] = [];
    if (options.split !== undefined) {
      while (pending.length > 0) {
        const length = options.split(pending, complete);
        if (!Number.isSafeInteger(length) || length < 0 || length > pending.length) {
          throw new RangeError(`Speech segmentation: split returned ${length} for ${pending.length} pending characters.`);
        }
        if (length === 0) break;
        take(length, out);
      }
    } else {
      for (let cut = boundaryCut() ?? lengthCut(); cut !== undefined; cut = boundaryCut() ?? lengthCut()) {
        take(cut, out);
      }
    }
    if (complete) take(pending.length, out);
    return out;
  };

  return {
    push(text: string): string[] {
      if (finished) return [];
      pending += text;
      return drain(false);
    },
    finish(): string[] {
      if (finished) return [];
      finished = true;
      return drain(true);
    },
    get pending() {
      return pending;
    }
  };
}
