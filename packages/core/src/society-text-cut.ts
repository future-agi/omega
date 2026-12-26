/** Cuts of the texts a society sends to a model, always between whole characters. */

/**
 * The first `units` UTF-16 units of `text`, one fewer when the cut would leave the first half of a character (an emoji is
 * two units): some providers refuse a request that holds half a character.
 */
export function textStart(text: string, units: number): string {
  const last = units < text.length ? text.charCodeAt(units - 1) : 0;
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? units - 1 : units);
}

/** The last `units` UTF-16 units of `text`, one fewer when they would start with the second half of a character. */
export function textEnd(text: string, units: number): string {
  const start = Math.max(0, text.length - units);
  const first = start > 0 ? text.charCodeAt(start) : 0;
  return text.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start);
}
