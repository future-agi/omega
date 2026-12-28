// Text as the person who decides about it has to see it (one concern): a character that shows as nothing, or as a space of
// another kind, stands in a box with its name, and so do spaces at an edge. A box is drawn, not written, so a text that only
// spells such a name looks different. In JSON the same characters are written as JSON escapes: it stays the same JSON.

import type { CSSProperties, ReactElement } from "react";

/** What shows as nothing or as a space: controls, format and filler characters, every space but the ordinary one, and code points without a glyph. */
const UNSEEN =
  "[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Cs}\\p{Co}\\p{Cn}\\p{Default_Ignorable_Code_Point}\\u2800]|(?! )\\p{Zs}";
/** In a line of a text, its own spaces stand as they are; the ones at its end cannot be seen, nor how many a wide gap holds. */
const IN_LINE = new RegExp(`${UNSEEN}| +(?=\\r?$)| {40,}`, "gu");
/** A name (a path, a tool, an argument) is one line: its spaces at both ends, and more than one in a row, count too. */
const IN_NAME = new RegExp(`${UNSEEN}|^ +| +$| {2,}`, "gu");
const IN_JSON = new RegExp(UNSEEN, "gu");

/** A piece of a shown text: the text itself, or a boxed name for what does not show; `keeps` is put after the box as it is. */
export type SeenPart =
  string | { readonly mark: string; readonly says: string; readonly keeps?: string };

const NAMES: Readonly<Record<string, readonly [mark: string, says: string]>> = {
  "\t": ["TAB", "tab"],
  "\n": ["LF", "line break"],
  "\r": ["CR", "carriage return"],
};

function markOf(found: string, place: "line" | "name"): SeenPart {
  if (found.startsWith(" "))
    return {
      mark: found.length > 3 ? `␣×${found.length}` : "␣".repeat(found.length),
      says: found.length === 1 ? "a space" : `${found.length} spaces`,
    };
  if (found === "\t" && place === "line") return { mark: "⇥", says: "tab", keeps: "\t" };
  const known = Object.hasOwn(NAMES, found) ? NAMES[found] : undefined;
  if (known !== undefined) return { mark: known[0], says: known[1] };
  const code = `U+${found.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
  return { mark: code, says: `a character that does not show, ${code}` };
}

/** `text` in the pieces a person reads: a line of a text, or a name. */
export function seenParts(text: string, place: "line" | "name"): readonly SeenPart[] {
  const parts: SeenPart[] = [];
  let at = 0;
  for (const found of text.matchAll(place === "line" ? IN_LINE : IN_NAME)) {
    if (found.index > at) parts.push(text.slice(at, found.index));
    parts.push(markOf(found[0], place));
    at = found.index + found[0].length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

/** A value as JSON of two spaces, each character that does not show as its JSON escape: parsed, it is the same value. */
export function seenJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(IN_JSON, (found) =>
    found === "\n"
      ? found
      : Array.from(
          { length: found.length },
          (_, at) => `\\u${found.charCodeAt(at).toString(16).padStart(4, "0")}`,
        ).join(""),
  );
}

const MARK: CSSProperties = {
  display: "inline-block",
  margin: "0 1px",
  padding: "0 3px",
  border: "1px solid var(--warning-line)",
  borderRadius: 3,
  background: "var(--warning-soft)",
  color: "var(--text)",
  fontSize: "0.8em",
  lineHeight: 1.3,
  whiteSpace: "nowrap",
};

/** The box for something that does not show. */
export function Mark({ says, children }: { readonly says: string; readonly children: string }) {
  return (
    <span role="img" aria-label={says} title={says} style={MARK} data-testid="unseen">
      {children}
    </span>
  );
}

export function Seen({
  text,
  place,
}: {
  readonly text: string;
  readonly place: "line" | "name";
}): ReactElement {
  return (
    <>
      {seenParts(text, place).map((part, at) =>
        typeof part === "string" ? (
          part
        ) : (
          <span key={at}>
            <Mark says={part.says}>{part.mark}</Mark>
            {part.keeps}
          </span>
        ),
      )}
    </>
  );
}

/** A name with an edge of its own, so that where it ends is seen and it is never read on into the words around it. */
export function Name({ children }: { readonly children: string }): ReactElement {
  return (
    <code
      style={{
        padding: "0 4px",
        border: "1px solid var(--border-strong)",
        borderRadius: 4,
        whiteSpace: "pre-wrap",
        overflowWrap: "anywhere",
        // Letters that run from the right turn nothing outside the box.
        unicodeBidi: "isolate",
      }}
    >
      <Seen text={children} place="name" />
    </code>
  );
}
