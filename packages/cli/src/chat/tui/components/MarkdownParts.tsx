import { memo } from "react";
import { isMatchingFenceClose, parseFenceOpen, type FenceOpener } from "../markdown-format.js";
import { Markdown, type MarkdownProps } from "./Markdown.js";

/** Characters a part has at least. Fewer parts are less to lay out, smaller ones less to draw again. */
const PART_CHARACTERS = 1_500;
/** A text, or a part, that begins like this can be something else as a whole: a wrapped document or bare JSON. */
const WHOLE_ONLY = /^\s*(?:```|~~~|[{[])/u;

/**
 * Cuts text at empty lines outside of code, so that what is written already is drawn once and not again with every new
 * line. Markdown draws line by line, so the parts one below the other are the same rows. A part never changes while the
 * text grows, but the last one.
 */
export function markdownParts(text: string): readonly string[] {
  if (text.length < 2 * PART_CHARACTERS || WHOLE_ONLY.test(text)) return [text];
  const lines = text.split("\n");
  const parts: string[] = [];
  let from = 0;
  let characters = 0;
  let fence: FenceOpener | null = null;
  let isInMath = false;
  for (const [at, line] of lines.entries()) {
    characters += line.length + 1;
    if (fence !== null) {
      if (isMatchingFenceClose(line, fence)) fence = null;
      continue;
    }
    fence = parseFenceOpen(line);
    if (line.trim() === "$$" || /^\s*\\[[\]]\s*$/u.test(line)) isInMath = !isInMath;
    const next = lines[at + 1];
    if (
      characters < PART_CHARACTERS ||
      isInMath ||
      line.trim() !== "" ||
      next === undefined ||
      next.trim() === "" ||
      WHOLE_ONLY.test(next)
    )
      continue;
    parts.push(lines.slice(from, at + 1).join("\n"));
    from = at + 1;
    characters = 0;
  }
  parts.push(lines.slice(from).join("\n"));
  return parts;
}

/** A long text that grows. */
export const MarkdownParts = memo(function MarkdownParts({ text, ...rest }: MarkdownProps) {
  return (
    <>
      {markdownParts(text).map((part, at) => (
        <Markdown key={at} text={part} {...rest} />
      ))}
    </>
  );
});
