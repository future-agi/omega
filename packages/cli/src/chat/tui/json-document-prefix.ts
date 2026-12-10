/**
 * Is a streaming answer a JSON DOCUMENT in progress? Pure, single pass, no allocation per character.
 *
 * The live pane holds a whole-message `{` / `[` document unpainted until it parses (a half-streamed
 * object otherwise flickers as prose and its pipes as tables). That hold used to key on the first
 * character alone, so ANY answer starting with `[` or `{` that did not parse — a citation list
 * (`[1] Smith …`), a leading markdown link, a `[x]` checklist — was treated as JSON in progress and
 * never painted for the whole turn. It also re-ran `JSON.parse` over the full buffer several times
 * per render.
 *
 * This is a JSON grammar recognizer over the text seen so far:
 *  - `complete`   — one whole JSON object/array (surrounding whitespace allowed); agrees with JSON.parse.
 *  - `incomplete` — a valid PREFIX of such a document: more text could still complete it.
 *  - `not-json`   — does not start with `{`/`[`, or a character appeared that no JSON document can
 *                   contain at that position. Recognition stops there, usually within a few chars.
 */
export type JsonDocumentPrefix = "not-json" | "incomplete" | "complete";

type Mode =
  | "value"       // expecting any value
  | "firstValue"  // just after `[`: a value or `]`
  | "key"         // just after `,` in an object: a string key
  | "firstKey"    // just after `{`: a string key or `}`
  | "colon"       // after a key
  | "after"       // after a value: `,` or the closer of the enclosing container
  | "string"
  | "number"
  | "literal"
  | "done";       // the top-level document closed; only whitespace may follow

// Number states after the consumed character (JSON: -?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?).
type NumberState = "sign" | "zero" | "int" | "dot" | "frac" | "exp" | "expSign" | "expDigits";
const NUMBER_END_STATES: ReadonlySet<NumberState> = new Set(["zero", "int", "frac", "expDigits"]);

function isDigit(c: string): boolean {
  return c >= "0" && c <= "9";
}

function advanceNumber(state: NumberState, c: string): NumberState | undefined {
  switch (state) {
    case "sign": return c === "0" ? "zero" : c >= "1" && c <= "9" ? "int" : undefined;
    case "zero": return c === "." ? "dot" : c === "e" || c === "E" ? "exp" : undefined;
    case "int": return isDigit(c) ? "int" : c === "." ? "dot" : c === "e" || c === "E" ? "exp" : undefined;
    case "dot": return isDigit(c) ? "frac" : undefined;
    case "frac": return isDigit(c) ? "frac" : c === "e" || c === "E" ? "exp" : undefined;
    case "exp": return c === "+" || c === "-" ? "expSign" : isDigit(c) ? "expDigits" : undefined;
    case "expSign": return isDigit(c) ? "expDigits" : undefined;
    case "expDigits": return isDigit(c) ? "expDigits" : undefined;
  }
}

const ESCAPABLE = new Set(["\"", "\\", "/", "b", "f", "n", "r", "t"]);
const HEX = /^[0-9a-fA-F]$/u;

export function classifyJsonDocumentPrefix(text: string): JsonDocumentPrefix {
  const start = text.search(/\S/u);
  if (start < 0) return "not-json";
  const first = text[start];
  if (first !== "{" && first !== "[") return "not-json";

  const stack: ("{" | "[")[] = [];
  let mode: Mode = "value";
  let stringIsKey = false;
  let escaped = false;
  let hexLeft = 0;
  let numberState: NumberState = "int";
  let literal = "";
  let literalAt = 0;

  const close = (): Mode => {
    stack.pop();
    return stack.length === 0 ? "done" : "after";
  };

  for (let i = start; i < text.length; i += 1) {
    const c = text[i]!;
    if (mode === "string") {
      if (hexLeft > 0) {
        if (!HEX.test(c)) return "not-json";
        hexLeft -= 1;
      } else if (escaped) {
        if (c === "u") hexLeft = 4;
        else if (!ESCAPABLE.has(c)) return "not-json";
        escaped = false;
      } else if (c === "\\") {
        escaped = true;
      } else if (c === "\"") {
        mode = stringIsKey ? "colon" : "after";
      } else if (c < " ") {
        return "not-json"; // raw control characters (a bare newline) cannot sit inside a JSON string
      }
      continue;
    }
    if (mode === "literal") {
      if (c !== literal[literalAt]) return "not-json";
      literalAt += 1;
      if (literalAt === literal.length) mode = "after";
      continue;
    }
    if (mode === "number") {
      const next = advanceNumber(numberState, c);
      if (next !== undefined) {
        numberState = next;
        continue;
      }
      if (!NUMBER_END_STATES.has(numberState)) return "not-json";
      mode = "after"; // the number ended; this character belongs to what follows it
    }
    if (c === " " || c === "\t" || c === "\n" || c === "\r") continue;
    switch (mode) {
      case "value":
      case "firstValue":
        if (c === "]" && mode === "firstValue") { mode = close(); break; }
        if (c === "{") { stack.push("{"); mode = "firstKey"; break; }
        if (c === "[") { stack.push("["); mode = "firstValue"; break; }
        if (c === "\"") { mode = "string"; stringIsKey = false; break; }
        if (c === "-") { mode = "number"; numberState = "sign"; break; }
        if (c === "0") { mode = "number"; numberState = "zero"; break; }
        if (c >= "1" && c <= "9") { mode = "number"; numberState = "int"; break; }
        if (c === "t" || c === "f" || c === "n") {
          literal = c === "t" ? "true" : c === "f" ? "false" : "null";
          literalAt = 1;
          mode = "literal";
          break;
        }
        return "not-json";
      case "firstKey":
      case "key":
        if (c === "}" && mode === "firstKey") { mode = close(); break; }
        if (c === "\"") { mode = "string"; stringIsKey = true; break; }
        return "not-json";
      case "colon":
        if (c !== ":") return "not-json";
        mode = "value";
        break;
      case "after": {
        const top = stack[stack.length - 1];
        if (c === ",") { mode = top === "{" ? "key" : "value"; break; }
        if ((c === "}" && top === "{") || (c === "]" && top === "[")) { mode = close(); break; }
        return "not-json";
      }
      case "done":
        return "not-json";
    }
  }
  return mode === "done" ? "complete" : "incomplete";
}
