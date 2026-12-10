/**
 * Visible escaping for orchestration-script text that reaches a terminal: the approval card, the progress chip,
 * `/scripts` and the script-lane origin in `/tasks`. A leaf module, so a formatter can use it without loading the
 * script runtime.
 */
/**
 * Every code point the card writes as a marker: control and format characters, line and paragraph separators,
 * spaces other than U+0020, default-ignorable code points (zero-width characters, variation selectors, tag
 * characters, the soft hyphen), private-use and unassigned code points, lone surrogates, and the marker opener
 * U+2039 itself (so every `‹U+…›` in the view is a marker). "\n" is kept and handled by the caller.
 */
const ESCAPED = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}‹]|(?! )\p{Zs}/gu;

/**
 * Byte-exact visible escaping: keeps printable characters and "\n", and writes every other code point the card
 * must not pass to a terminal as `‹U+XXXX›` (4 to 6 upper-case hex digits). Nothing is dropped or cut.
 */
export function escapeOrchestrationScriptText(text: string): string {
  return text.replace(ESCAPED, (ch) => (ch === "\n" ? ch : `‹U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}›`));
}
