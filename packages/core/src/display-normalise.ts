/**
 * display-normalise.ts — THE core display order for text that can carry a registered value (r5, fi-security
 * ADDENDUM-4 R1/R2; the twin of the cli's display-cut.ts displayText / environment-variable-name.ts normaliseMaskCut):
 * NORMALISE, THEN mask registered values WHOLE in every spelling on the normalised text (also when split only by a kept
 * tab or newline), THEN cut, THEN drop a trailing start of a registered spelling of {@link DISPLAY_CUT_PREFIX_MIN} or
 * more characters. No later step may delete a character and rejoin a value the mask missed.
 *
 * Internal to the core package (not exported from the package root).
 */

/** Characters of a registered value's start that a cut text may not end with (the cli's DISPLAY_CUT_PREFIX_MIN). */
export const DISPLAY_CUT_PREFIX_MIN = 3;

/**
 * Characters a terminal or a JSON reader shows as nothing, deletes, or uses to move or reorder text (the cli's
 * DISPLAY_INVISIBLE_CHARACTERS): every C0 control but tab and newline (kept only when the output keeps them; a carriage
 * return becomes a newline there), DEL, C1, soft hyphen, combining grapheme joiner, Arabic letter mark, Hangul fillers,
 * Khmer and Mongolian invisible marks, zero-width and direction marks, line and paragraph separators, bidi embeddings,
 * overrides and isolates, invisible operators, variation selectors, BOM, interlinear annotation marks and tag characters.
 */
const DISPLAY_INVISIBLE_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;
/** A CSI left unfinished at the end (a read cap cut inside it): kept for the cut-tail drop, it holds no letters. */
const DISPLAY_TRAILING_PARTIAL_CSI = /\u001b(?:\[[0-?]*[ -/]*)?$/u;
/** CRLF or a lone CR: a newline where the output keeps newlines. */
const DISPLAY_CARRIAGE_RETURN = /\r\n?/gu;

/** `text` without its whole ANSI escape sequences (CSI such as SGR, OSC, DCS/SOS/PM/APC strings, their C1 introducers, two-character escapes; an unterminated string to the end): each is deleted whole, so a value it interleaves is the value again. */
function stripAnsiSequences(text: string): string {
  const isStringIntroducer = (code: number): number => {
    if (code === 0x90 || code === 0x98 || (code >= 0x9d && code <= 0x9f)) return 1;
    return code === 0x1b && [0x5d, 0x50, 0x58, 0x5e, 0x5f].includes(text.charCodeAt(index + 1)) ? 2 : 0;
  };
  const isCsiParameter = (code: number): boolean => code >= 0x30 && code <= 0x3f;
  const isCsiIntermediate = (code: number): boolean => code >= 0x20 && code <= 0x2f;
  const isCsiFinal = (code: number): boolean => code >= 0x40 && code <= 0x7e;
  const isEscapeFinal = (code: number): boolean => (code >= 0x40 && code <= 0x5a) || (code >= 0x5c && code <= 0x5f);
  const isC1StringIntroducer = (code: number): boolean => code === 0x90 || code === 0x98 || (code >= 0x9d && code <= 0x9f);
  const isStringEnd = (code: number): boolean => code === 0x07 || code === 0x9c;
  let output = "";
  let kept = 0;
  let index = 0;
  let failedUntil = -1;
  const removeThrough = (end: number): void => {
    output += text.slice(kept, index);
    kept = end;
    index = end;
  };
  while (index < text.length) {
    // Inside a string without an end only a one-character CSI can still start a sequence.
    if (index < failedUntil && text.charCodeAt(index) !== 0x9b) {
      index += 1;
      continue;
    }
    if (index >= failedUntil) failedUntil = -1;
    const code = text.charCodeAt(index);
    if (code === 0x1b) {
      const next = text.charCodeAt(index + 1);
      if (next === 0x5b) {
        let cursor = index + 2;
        while (isCsiParameter(text.charCodeAt(cursor))) cursor += 1;
        while (isCsiIntermediate(text.charCodeAt(cursor))) cursor += 1;
        if (isCsiFinal(text.charCodeAt(cursor))) removeThrough(cursor + 1);
        else index += 1;
        continue;
      }
      const stringLength = isStringIntroducer(code);
      if (stringLength > 0) {
        let cursor = index + stringLength;
        let invalid = false;
        for (; cursor < text.length; cursor += 1) {
          const bodyCode = text.charCodeAt(cursor);
          if (isStringEnd(bodyCode)) {
            cursor += 1;
            break;
          }
          if (bodyCode === 0x1b) {
            if (text.charCodeAt(cursor + 1) === 0x5c) cursor += 2;
            else invalid = true;
            break;
          }
        }
        if (invalid) failedUntil = cursor;
        removeThrough(invalid ? index + stringLength : cursor);
        continue;
      }
      if (isEscapeFinal(next)) removeThrough(index + 2);
      else index += 1;
      continue;
    }
    if (code === 0x9b) {
      let cursor = index + 1;
      while (isCsiParameter(text.charCodeAt(cursor))) cursor += 1;
      while (isCsiIntermediate(text.charCodeAt(cursor))) cursor += 1;
      if (isCsiFinal(text.charCodeAt(cursor))) removeThrough(cursor + 1);
      else index += 1;
      continue;
    }
    if (isC1StringIntroducer(code)) {
      let cursor = index + 1;
      let invalid = false;
      for (; cursor < text.length; cursor += 1) {
        const bodyCode = text.charCodeAt(cursor);
        if (isStringEnd(bodyCode)) {
          cursor += 1;
          break;
        }
        if (bodyCode === 0x1b) {
          if (text.charCodeAt(cursor + 1) === 0x5c) cursor += 2;
          else invalid = true;
          break;
        }
      }
      if (invalid) {
        failedUntil = cursor;
        index += 1;
        continue;
      }
      removeThrough(cursor);
      continue;
    }
    index += 1;
  }
  return kept === 0 ? text : output + text.slice(kept);
}

/** What {@link normalisedForDisplay} keeps: tab and newline are deleted unless the output keeps them. */
export interface DisplayNormalisation {
  readonly keepTab?: boolean;
  readonly keepNewline?: boolean;
}

/** A registered-value mask: `mask` masks every spelling whole; `spellings` are those spellings. */
export interface DisplayMasker {
  readonly mask: (text: string) => string;
  readonly spellings: readonly string[];
}

/** What {@link normaliseMaskCut} does beyond normalising and masking. */
export interface NormaliseMaskCutOptions extends DisplayNormalisation {
  /** Cut to this many characters (after masking); none: normalise and mask only. */
  readonly max?: number;
  /** Appended when the text was cut. */
  readonly suffix?: string;
  /** The text's end was already cut before it got here (a read cap): drop a trailing registered start even if not cut here. */
  readonly endWasCut?: boolean;
  /** The placeholder a value split by kept breaks is replaced with. */
  readonly placeholder?: string;
}

/**
 * `text` NORMALISED for display: CRLF and a lone CR become a newline when newlines are kept, whole ANSI escape sequences
 * are deleted, every {@link DISPLAY_INVISIBLE_CHARACTERS} character is deleted (an unfinished CSI at the very end is
 * kept for the caller's cut-tail drop), and tab and newline too unless kept.
 */
export function normalisedForDisplay(text: string, keep: DisplayNormalisation = {}): string {
  const newline = keep.keepNewline === true;
  let out = stripAnsiSequences(text.replace(DISPLAY_CARRIAGE_RETURN, newline ? "\n" : ""));
  const partial = DISPLAY_TRAILING_PARTIAL_CSI.exec(out)?.[0] ?? "";
  out = `${out.replace(DISPLAY_TRAILING_PARTIAL_CSI, "").replace(DISPLAY_INVISIBLE_CHARACTERS, "")}${partial}`;
  if (keep.keepTab !== true) out = out.replace(/\t/gu, "");
  if (!newline) out = out.replace(/\n/gu, "");
  return out;
}

/**
 * The values to register for masking: each value, and its normalised form when that differs (a value that itself holds
 * a control or invisible character is shown, after normalisation, without it).
 */
export function withNormalisedValues(values: readonly string[], keep: DisplayNormalisation = {}): string[] {
  return [...new Set(values.flatMap((value) => [value, normalisedForDisplay(value, keep)]))];
}

/**
 * `text` normalised ({@link normalisedForDisplay}) and masked WHOLE: every spelling split only by kept tabs or newlines
 * becomes one placeholder, then `masker.mask` masks the exact spellings.
 */
export function normalisedAndMasked(text: string, masker: DisplayMasker, options: DisplayNormalisation & { readonly placeholder?: string } = {}): string {
  const placeholder = options.placeholder ?? REDACTED_PLACEHOLDER;
  // A value split only by characters a terminal deletes singly (ESC or a C1 introducer included) is masked whole first: the sequence strip below could eat one of its characters.
  const premasked = maskedAcross(text, masker.spellings, isIgnorable, placeholder);
  return masker.mask(maskedAcross(normalisedForDisplay(premasked, options), masker.spellings, isKeptBreak, placeholder));
}

/**
 * The one display order: {@link normalisedAndMasked}, THEN cut to `max` (never between a surrogate pair's halves; the
 * cut text masked again), THEN drop a trailing registered start ({@link withoutStartAcrossKeptBreaks}); `suffix` when cut.
 */
export function normaliseMaskCut(text: string, masker: DisplayMasker, options: NormaliseMaskCutOptions = {}): string {
  const whole = normalisedAndMasked(text, masker, options);
  const max = options.max;
  if (max === undefined || whole.length <= max) return options.endWasCut === true ? withoutStartAcrossKeptBreaks(whole, masker.spellings) : whole;
  return `${withoutStartAcrossKeptBreaks(masker.mask(cutMasked(whole, max)), masker.spellings)}${options.suffix ?? ""}`;
}

/** `whole`, already normalised and masked whole, cut to `max` characters (not between a surrogate pair's halves). */
function cutMasked(whole: string, max: number): string {
  let end = Math.max(0, Math.min(max, whole.length));
  if (end > 0 && end < whole.length && isHighSurrogate(whole.charCodeAt(end - 1))) end -= 1;
  return whole.slice(0, end); // display-normalise.ts cutMasked: `whole` is normalised and masked whole by normaliseMaskCut first
}

/** True for the high (first) half of a UTF-16 surrogate pair. */
function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** Whether a code unit is a kept break (tab or newline). */
function isKeptBreak(code: number): boolean {
  return code === 0x09 || code === 0x0a;
}

/** A control, format or other default-ignorable character: one a terminal or a sanitizer may delete on its own. */
const DISPLAY_IGNORABLE = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u;

/** Whether a code unit is {@link DISPLAY_IGNORABLE}. */
function isIgnorable(code: number): boolean {
  return DISPLAY_IGNORABLE.test(String.fromCharCode(code));
}

/** A spelling as matched across `skip` characters: its own such characters left out; percent escapes in either case. */
function breaklessNeedle(spelling: string, skip: (code: number) => boolean = isKeptBreak): { readonly needle: string; readonly folded: boolean } {
  let needle = "";
  for (let index = 0; index < spelling.length; index += 1) if (!skip(spelling.charCodeAt(index))) needle += spelling.charAt(index);
  const folded = needle.includes("%");
  return { needle: folded ? needle.toLowerCase() : needle, folded };
}

/**
 * `text` with every occurrence of one of `spellings` that has `skip` characters (kept tabs and newlines; or every
 * ignorable character) between its characters replaced whole by `placeholder` (overlapping occurrences merged). The
 * exact spellings are left to the masker.
 */
function maskedAcross(text: string, spellings: readonly string[], skip: (code: number) => boolean, placeholder: string): string {
  if (!DISPLAY_IGNORABLE.test(text) || spellings.length === 0) return text;
  const at: number[] = [];
  let compact = "";
  for (let index = 0; index < text.length; index += 1) {
    if (skip(text.charCodeAt(index))) continue;
    at.push(index);
    compact += text.charAt(index);
  }
  const lower = compact.toLowerCase();
  const spans: Array<[number, number]> = [];
  for (const spelling of spellings) {
    const { needle, folded } = breaklessNeedle(spelling, skip);
    if (needle.length === 0) continue;
    const hay = folded ? lower : compact;
    for (let found = hay.indexOf(needle); found !== -1; found = hay.indexOf(needle, found + 1)) spans.push([at[found] ?? 0, (at[found + needle.length - 1] ?? 0) + 1]);
  }
  if (spans.length === 0) return text;
  const covered = new Uint8Array(text.length);
  for (const [from, to] of spans) covered.fill(1, from, to);
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    if (covered[index] === 0) out += text.charAt(index);
    else if (index === 0 || covered[index - 1] === 0) out += placeholder; // one placeholder per merged span
  }
  return out;
}

/**
 * `text` without its longest trailing fragment that, with kept tabs and newlines left out, is a start (or the whole) of
 * one of `spellings` of `prefixMin` or more characters: a value cut there leaves only its start.
 */
export function withoutStartAcrossKeptBreaks(text: string, spellings: readonly string[], prefixMin = DISPLAY_CUT_PREFIX_MIN): string {
  const min = Math.max(1, prefixMin);
  let drop = 0;
  for (const spelling of spellings) {
    const { needle, folded } = breaklessNeedle(spelling);
    if (needle.length < min) continue;
    let tail = "";
    for (let from = text.length - 1; from >= 0; from -= 1) {
      if (isKeptBreak(text.charCodeAt(from))) continue;
      const char = text.charAt(from);
      tail = `${folded ? char.toLowerCase() : char}${tail}`;
      if (tail.length > needle.length) break;
      if (tail.length >= min && text.length - from > drop && needle.startsWith(tail)) drop = text.length - from;
    }
  }
  return drop === 0 ? text : text.slice(0, text.length - drop); // display-normalise.ts withoutStartAcrossKeptBreaks: drops a registered start from the end
}

// Imported last so the line numbers above are unchanged.
import { REDACTED_PLACEHOLDER } from "./secret-redaction.js";
