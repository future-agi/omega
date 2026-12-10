// How much room a pill on the map takes (STUDIO-10X §6.5): one concern, pure. Every pill (a forward edge's condition,
// "route = refund", and a loop's, "needs work · max 3") is 12 px type on a 20 px line with 8 px padding and a 1 px
// border, and the map draws it no wider than the room the layout kept for it (pills.ts places it in that room). The
// room is the text's width read glyph by glyph from an upper bound for its class at 12 px (Inter, the map's face, and
// the system face a wide glyph falls back to): a CJK or other wide glyph is a full em and a little, an emoji wider, a
// capital or a digit wider than a lowercase letter. So a text in any script fits the room it was kept; were a face ever
// wider, the condition part ends in "…" (the whole text is one hover away) and a loop's ceiling is still never cut,
// because it is drawn apart from the part that can be cut (EdgeLine).

/** Space between a lane and its pill, a pill's height (12 px type on a 20 px line, and its border), and the space kept clear around it. */
export const PILL_GAP = 6;
export const PILL_HEIGHT = 22;
export const PILL_CLEAR = 3;
/** Padding (8 px each side), border (1 px each side) and 2 px to spare. */
const PILL_FRAME = 20;

/** East Asian wide and fullwidth ranges: Hangul, CJK, kana, Yi, fullwidth forms. */
const WIDE = /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{20000}-\u{3FFFD}]/u;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
/** Marks, joiners and selectors that add no width of their own. */
const ZERO = /[\p{M}\u200B-\u200F\uFE00-\uFE0F]/u;

/** An upper bound for one glyph's advance at 12 px, by its class. */
function glyphWidth(glyph: string): number {
  if (ZERO.test(glyph)) return 0;
  if (WIDE.test(glyph)) return 12.5;
  if (PICTOGRAPH.test(glyph)) return 16;
  if (glyph === " ") return 4;
  // The middle dot every loop pill carries (" · max 3") is a quarter em in Inter.
  if (glyph === "\u00B7") return 4.5;
  if ("MW@%".includes(glyph)) return 12;
  if ("mw".includes(glyph)) return 11;
  if (/[A-Z0-9]/.test(glyph)) return 9;
  if (/[a-z]/.test(glyph)) return 7.25;
  if (glyph.charCodeAt(0) < 0x80) return 7;
  // Any other letter (accented Latin, Greek, Cyrillic, …) is held as a capital; symbols (…, ≠) as an em.
  return /\p{L}/u.test(glyph) ? 9 : 12;
}

/** The width of a pill's text at 12 px, at most: the sum of each glyph's upper bound. */
export function textWidth(text: string): number {
  let width = 0;
  for (const glyph of text) width += glyphWidth(glyph);
  return width;
}

/** The width the map keeps for a pill with this text (nothing without text); the drawn pill is never wider. */
export const pillWidth = (text: string | undefined): number => text === undefined ? 0 : Math.ceil(textWidth(text) + PILL_FRAME);

/** How far a loop's pill reaches beyond its lane: the gap, then the pill (nothing without text). */
export const pillReach = (text: string | undefined): number => text === undefined ? 0 : PILL_GAP + pillWidth(text);
