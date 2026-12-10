// JSON for the fork editor as a small stream tokenizer, so the page carries no Lezer parser for it.

import { StreamLanguage, type StringStream } from "@codemirror/language";

/** Token names: strings (property names when a colon follows), numbers, true/false/null. `state.depth` counts open brackets. */
export function jsonToken(stream: StringStream, state: { depth: number } = { depth: 0 }): string | null {
  if (stream.eatSpace()) return null;
  if (stream.match(/^"(?:[^"\\]|\\.)*"?/)) return stream.match(/^\s*:/, false) ? "propertyName" : "string";
  if (stream.match(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/)) return "number";
  if (stream.match(/^(?:true|false|null)\b/)) return "atom";
  const char = stream.next();
  if (char === "{" || char === "[") state.depth++;
  else if ((char === "}" || char === "]") && state.depth > 0) state.depth--;
  return null;
}

// Enter inside {} or [] indents one unit per open bracket; a line that starts with a closer sits one unit out.
export const jsonLanguage = StreamLanguage.define<{ depth: number }>({
  name: "json", startState: () => ({ depth: 0 }), copyState: (state) => ({ ...state }), token: jsonToken,
  indent: (state, textAfter, cx) => Math.max(0, state.depth - (/^[\]}]/.test(textAfter) ? 1 : 0)) * cx.unit
});
