// Text as the person who decides about it has to see it (one concern): a character that shows as nothing, or as a space of
// another kind, stands in a box with its name, and so do spaces at an edge. A box is drawn, not written, so a text that only
// spells such a name looks different. In JSON the same characters are written as JSON escapes: it stays the same JSON.
// In a name, and in a text of one line, the same goes for letters that are not what they look like: an accent that is a
// character of its own, and a letter of another alphabet among Latin ones or in their place.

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

const OTHER = /[\p{Script=Cyrillic}\p{Script=Greek}]/u;
/** The Cyrillic and Greek letters that are drawn like a Latin one. */
const DRAWN_ALIKE = /^[АВЕЅІЈКМНОРСТУХҮԌԚԜаеорсухѕіјһӏԁԛԝүΑΒΕΖΗΙΚΜΝΟΡΤΥΧοναρυιϲϳ]$/u;
/** Letters that run from the right, without their digits, which do not. */
const FROM_THE_RIGHT =
  "(?:(?!\\p{Nd})[\\p{Script=Hebrew}\\p{Script=Arabic}\\p{Script=Syriac}\\p{Script=Thaana}\\p{Script=Nko}\\p{Script=Adlam}]\\p{M}*)";

/** What to say of the letters of a name, each behind the letter or the word it is about. */
function letterMarks(text: string): readonly { readonly at: number; readonly part: SeenPart }[] {
  const marks: { at: number; part: SeenPart }[] = [];
  const codes = (of: string) =>
    Array.from(of, (one) => `U+${one.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`);
  // One letter that has a usual form and is not written in it: e with an accent of its own, the Kelvin sign for K.
  for (const { 0: letter, index } of text.matchAll(/\P{M}\p{M}*/gu)) {
    if (letter.normalize("NFC") === letter) continue;
    const [first, ...accents] = codes(letter);
    const mark = accents.length === 0 ? first! : `+${accents.join("+")}`;
    marks.push({
      at: index + letter.length,
      part: {
        mark,
        says: `not the usual ${letter.normalize("NFC")}: ${codes(letter).join(" and ")}`,
      },
    });
  }
  // A letter of another alphabet that looks like a Latin one. A name with other letters of its alphabet is what it seems.
  const letters = Array.from(text).filter((one) => OTHER.test(one));
  const disguised = letters.length > 0 && letters.every((one) => DRAWN_ALIKE.test(one));
  for (const { 0: word, index } of text.matchAll(/[\p{L}\p{M}]+/gu)) {
    const others = [...new Set(Array.from(word).filter((one) => OTHER.test(one)))];
    if (others.length === 0 || !(disguised || /\p{Script=Latin}/u.test(word))) continue;
    const alphabets = [
      ...new Set(others.map((one) => (/\p{Script=Greek}/u.test(one) ? "Greek" : "Cyrillic"))),
    ].join(" and ");
    marks.push({
      at: index + word.length,
      part: {
        mark: `${alphabets} ${others.slice(0, 4).join(" ")}${others.length > 4 ? " …" : ""}`,
        says: `${alphabets} letters, not Latin ones: ${codes(others.join("")).join(", ")}`,
      },
    });
  }
  return marks.sort((one, other) => one.at - other.at);
}

/** `text` in the pieces a person reads: a line of a text, or a name. */
export function seenParts(text: string, place: "line" | "name"): readonly SeenPart[] {
  const parts: SeenPart[] = [];
  const marks = place === "line" ? [] : [...letterMarks(text)];
  let at = 0;
  const upTo = (end: number) => {
    while (marks.length > 0 && marks[0]!.at <= end) {
      const mark = marks.shift()!;
      if (mark.at > at) parts.push(text.slice(at, mark.at));
      parts.push(mark.part);
      at = Math.max(at, mark.at);
    }
    if (end > at) parts.push(text.slice(at, end));
  };
  for (const found of text.matchAll(place === "line" ? IN_LINE : IN_NAME)) {
    upTo(found.index);
    parts.push(markOf(found[0], place));
    at = found.index + found[0].length;
  }
  upTo(text.length);
  return parts;
}

/** Letters that run from the right turn the order of the numbers and the words beside them. */
export const turnsOrder = (text: string): boolean =>
  new RegExp(FROM_THE_RIGHT, "u").test(text) && /\p{N}/u.test(text);

/** A text in the order it is written, also where letters run from the right: each run of them is turned by itself. */
function InOrder({ children }: { readonly children: string }): ReactElement {
  return (
    <>
      {children
        .split(new RegExp(`(${FROM_THE_RIGHT}+)`, "u"))
        .map((run, at) => (at % 2 === 0 ? run : <bdi key={at}>{run}</bdi>))}
    </>
  );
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

const AsWritten = (): ReactElement => (
  <Mark says="numbers among letters that run from the right: the words stand from left to right here, in the order they are written">
    ⇄
  </Mark>
);

/** A line of JSON: as it is, but in the order it is written where letters from the right would turn a number around. */
export function JsonLine({ children }: { readonly children: string }): ReactElement {
  if (!turnsOrder(children)) return <>{children}</>;
  return (
    <>
      <InOrder>{children}</InOrder>
      <AsWritten />
    </>
  );
}

export function Seen({
  text,
  place,
  inOrder = false,
}: {
  readonly text: string;
  readonly place: "line" | "name";
  /** Of a name: every part stands where it is written. Another text keeps the order it is read in, but for numbers in it. */
  readonly inOrder?: boolean;
}): ReactElement {
  const turns = !inOrder && turnsOrder(text);
  return (
    <>
      {seenParts(text, place).map((part, at) =>
        typeof part === "string" ? (
          inOrder || turns ? (
            <InOrder key={at}>{part}</InOrder>
          ) : (
            part
          )
        ) : (
          <span key={at}>
            <Mark says={part.says}>{part.mark}</Mark>
            {part.keeps}
          </span>
        ),
      )}
      {turns && <AsWritten />}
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
        direction: "ltr",
      }}
    >
      <Seen text={children} place="name" inOrder />
    </code>
  );
}
