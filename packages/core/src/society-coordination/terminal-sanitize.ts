/**
 * Self-contained linear-time terminal-text sanitization helpers for headless society coordination.
 *
 * Strips ANSI/CSI/OSC/DCS/SOS/PM/APC terminal escape sequences, control characters, bidi controls,
 * and invisible format characters from external (model/tool/sibling-originated) strings while
 * leaving ordinary printable text intact. Uses captured RegExp helpers from `own-fields.ts` so
 * prototype pollution on `RegExp.prototype` cannot alter sanitization decisions.
 */
import { regExpReplace, regExpTest } from "../own-fields.js";

/** CSI and short ESC sequences; string sequences are handled by the linear scan below. */
const TERMINAL_SEQUENCE_PATTERN = new RegExp(
  ["(?:\\u001b\\[|\\u009b)[0-?]*[ -/]*[@-~]", "\\u001b[ -/]*[0-~]"].join("|"),
  "g",
);

/** C0 (except LF/TAB), DEL, C1, Unicode separators, and bidi controls that survive sequence removal. */
const TERMINAL_UNSAFE_TEXT_PATTERN =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;

/** Quick guard so clean text costs one regex test and no rewrite. */
const NEEDS_SANITIZING_PATTERN =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u;

/** Single-line control, bidi, and Unicode line-separator characters replaced with spaces. */
const OSC_PAYLOAD_UNSAFE_PATTERN =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;

/**
 * Linear-time terminator lookup and left-to-right scan for OSC/DCS/SOS/PM/APC sequences.
 * Indexes each position's next BEL, ESC \ or C1 ST once so repeated unterminated introducers
 * never rescan the remaining suffix.
 */
function stripTerminalSequences(text: string): string {
  const n = text.length;
  const terminatorEnd = new Int32Array(n + 1).fill(-1);
  for (let i = n - 1; i >= 0; i -= 1) {
    const c = text.charCodeAt(i);
    terminatorEnd[i] =
      c === 0x07 || c === 0x9c
        ? i + 1
        : c === 0x1b && text.charCodeAt(i + 1) === 0x5c
          ? i + 2
          : terminatorEnd[i + 1]!;
  }

  let out = "";
  let kept = 0;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    const d = text.charCodeAt(i + 1);
    const introducer =
      c === 0x1b && (d === 0x5d || d === 0x50 || d === 0x58 || d === 0x5e || d === 0x5f)
        ? 2
        : c === 0x90 || c === 0x98 || (c >= 0x9d && c <= 0x9f)
          ? 1
          : 0;
    const end = introducer > 0 ? terminatorEnd[i + introducer]! : -1;
    if (end === -1) {
      i += 1;
      continue;
    }
    out += regExpReplace(text.slice(kept, i), TERMINAL_SEQUENCE_PATTERN, "");
    i = end;
    kept = end;
  }
  return out + regExpReplace(text.slice(kept), TERMINAL_SEQUENCE_PATTERN, "");
}

/**
 * Strip terminal escape sequences and control characters from external text. Newlines and tabs are
 * preserved; `\r\n` is normalized to `\n` and lone `\r` is dropped.
 */
export function sanitizeExternalTerminalText(text: string): string {
  if (text.length === 0 || !regExpTest(NEEDS_SANITIZING_PATTERN, text)) {
    return text;
  }
  return regExpReplace(
    stripTerminalSequences(regExpReplace(text, /\r\n/g, "\n")),
    TERMINAL_UNSAFE_TEXT_PATTERN,
    "",
  );
}

/** Replace every control, bidi, and Unicode line-separator character (including LF/TAB) with a space. */
export function replaceControlCharsWithSpaces(text: string): string {
  return regExpReplace(text, OSC_PAYLOAD_UNSAFE_PATTERN, " ");
}

/** `invisible` with a letter or mark of `script` on each side. */
const between = (script: string, invisible: string): string => {
  const letter = `(?=[\\p{L}\\p{M}])\\p{scx=${script}}`;
  return `(?<=${letter})${invisible}(?=${letter})`;
};

/**
 * Invisible characters that are genuine orthography (emoji variation/ZWJ, script joiners,
 * word breaks in non-spaced scripts, CJK/Mongolian variation selectors) only when adjacent
 * to the script characters they belong to.
 */
const SPELLING = [
  "(?<=\\p{Extended_Pictographic})[\\ufe0e\\ufe0f]",
  "(?<=[0-9#*])\\ufe0f(?=\\u20e3)",
  "(?<=\\p{Extended_Pictographic}\\ufe0f?|\\p{Emoji_Modifier})\\u200d(?=\\p{Extended_Pictographic})",
  ...[
    "Arab",
    "Syrc",
    "Deva",
    "Beng",
    "Guru",
    "Gujr",
    "Orya",
    "Taml",
    "Telu",
    "Knda",
    "Mlym",
    "Sinh",
  ].map((script) => between(script, "[\\u200c\\u200d]")),
  "(?<=[\\u094d\\u09cd\\u0a4d\\u0acd\\u0b4d\\u0bcd\\u0c4d\\u0ccd\\u0d4d\\u0dca])[\\u200c\\u200d](?![A-Za-z0-9])",
  ...["Khmr", "Thai", "Laoo", "Mymr"].map((script) => between(script, "\\u200b")),
  "(?<=\\p{Script=Han})[\\ufe00-\\ufe02\\u{e0100}-\\u{e01ef}]",
  "(?<=\\p{Script=Mong})[\\u180b-\\u180e]",
].join("|");

let unseen: RegExp | undefined;
const unseenCharacter = (): RegExp =>
  (unseen ??= new RegExp(
    `(?!${SPELLING})[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}\\u2800]`,
    "gu",
  ));
const PLAIN_TEXT = /^[\x20-\x7e]*$/u;

/** Render external text on one printable line, escaping control/bidi/invisible characters as `\uXXXX`. */
export function printableLine(name: string): string {
  if (regExpTest(PLAIN_TEXT, name)) return name;
  return regExpReplace(name, unseenCharacter(), (character) => {
    const code = character.codePointAt(0)!.toString(16);
    return code.length <= 4 ? `\\u${code.padStart(4, "0")}` : `\\u{${code}}`;
  });
}

/** Remove invisible/unseen characters (keeping `\n` and `\t`) and cap combining marks at two per base character. */
export function withoutUnseenCharacters(text: string): string {
  if (regExpTest(PLAIN_TEXT, text)) return text;
  const seen = regExpReplace(text, unseenCharacter(), (character) =>
    character === "\n" || character === "\t" ? character : "",
  );
  return regExpReplace(seen, /(\p{M}{2})\p{M}+/gu, "$1");
}
