/**
 * JSON presentation only: do not feed these display bytes back into lookups or persistence.
 * Escape all control/format/separator code points, including supplementary format characters,
 * while preserving the exact JSON data model. Structural pretty-print newlines stay newlines.
 */
export function stringifyWorkflowDisplayJson(value: unknown): string {
  const serialized = JSON.stringify(value, null, 2);
  if (serialized === undefined) throw new TypeError("Value is not JSON-serializable.");
  const shortEscapes: Readonly<Record<string, string>> = Object.assign(Object.create(null), { "\\b": "\\u0008", "\\f": "\\u000c", "\\n": "\\u000a", "\\r": "\\u000d", "\\t": "\\u0009" });
  // JSON.stringify already escapes every C0 byte. Consume whole existing JSON escapes so a
  // literal backslash followed by n/t/etc. is not mistaken for an escaped control character.
  return regExpReplace(maskWorkflowOutput(serialized, "json"), /\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})|[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => {
    if (character.startsWith("\\")) return shortEscapes[character] ?? character;
    const code = character.codePointAt(0)!;
    const unit = (value: number): string => "\\u" + value.toString(16).padStart(4, "0");
    // JSON has no \u{...} syntax: supplementary code points require two UTF-16 escapes.
    return code <= 0xffff ? unit(code) : unit(0xd800 + ((code - 0x10000) >> 10)) + unit(0xdc00 + ((code - 0x10000) & 0x3ff));
  });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskWorkflowOutput } from "./workflow-output.js";

// Imported last (imports are hoisted).
import { regExpReplace } from "./own-fields.js";
