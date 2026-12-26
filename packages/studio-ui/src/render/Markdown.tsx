// A model's text as calm markdown, safely: one concern. Paragraphs, bullet and numbered lists (each item with the number
// the model wrote), headings (as bold lines), code fences, **bold** and `code`. Everything is a React text node: no HTML from the text is ever parsed, a
// `<img onerror=...>` shows as those characters, and a link stays text (the page opens nothing a model wrote).

import type { ReactElement, ReactNode } from "react";

export type MarkdownBlock =
  | { readonly kind: "paragraph"; readonly text: string }
  | { readonly kind: "heading"; readonly text: string }
  | { readonly kind: "list"; readonly ordered: false; readonly items: readonly string[] }
  | { readonly kind: "list"; readonly ordered: true; readonly items: readonly string[]; readonly numbers: readonly number[] }
  | { readonly kind: "code"; readonly text: string };

// `s`: a line may hold U+2028, which `.` does not match without it; the match would then be tried again at every space.
const BULLET = /^\s*[-*•]\s+(.*)$/s;
const NUMBERED = /^\s*(\d{1,9})[.)]\s+(.*)$/s;
const HEADING = /^\s*#{1,6}\s+(.*)$/s;
/** Backticks that open a block: the line holds no more of them (```a``` is code inside a line). */
const FENCE = /^(`{3,})[^`]*$/;

/** The blocks of a text, pure. */
export function markdownBlocks(text: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let paragraph: string[] = [];
  let list: { items: string[]; numbers: number[] | undefined } | undefined;
  const flush = () => {
    if (paragraph.length > 0) blocks.push({ kind: "paragraph", text: paragraph.join("\n") });
    if (list !== undefined) blocks.push(list.numbers === undefined ? { kind: "list", ordered: false, items: list.items } : { kind: "list", ordered: true, items: list.items, numbers: list.numbers });
    paragraph = [];
    list = undefined;
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const fence = FENCE.exec(line.trim())?.[1];
    if (fence !== undefined) {
      flush();
      const code: string[] = [];
      for (index += 1; index < lines.length && !closes(lines[index]!, fence); index += 1) code.push(lines[index]!);
      blocks.push({ kind: "code", text: code.join("\n") });
      continue;
    }
    if (line.trim() === "") { flush(); continue; }
    const heading = HEADING.exec(line);
    if (heading !== null) { flush(); blocks.push({ kind: "heading", text: heading[1]! }); continue; }
    const bullet = BULLET.exec(line);
    const numbered = bullet === null ? NUMBERED.exec(line) : null;
    if (bullet !== null || numbered !== null) {
      if (paragraph.length > 0 || (list !== undefined && (list.numbers !== undefined) !== (numbered !== null))) flush();
      list ??= { items: [], numbers: numbered === null ? undefined : [] };
      list.items.push(numbered === null ? bullet![1]! : numbered[2]!);
      if (numbered !== null) list.numbers!.push(Number(numbered[1]));
      continue;
    }
    if (list !== undefined) flush();
    paragraph.push(line);
  }
  flush();
  return blocks;
}

/** Whether a line ends the block `fence` opened: as many backticks or more, and nothing else. */
function closes(line: string, fence: string): boolean {
  const end = line.trim();
  return end.length >= fence.length && /^`+$/.test(end);
}

/** `**bold**` and code between backticks (one, or as many on both sides) inside one line of text, as React nodes. */
export function inline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /\*\*[^*\n]+\*\*|(`{1,8})[^`\n]+\1/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const at = match.index ?? 0;
    if (at > last) nodes.push(text.slice(last, at));
    const token = match[0];
    const ticks = match[1]?.length;
    nodes.push(ticks === undefined ? <strong key={at}>{token.slice(2, -2)}</strong> : <code key={at}>{token.slice(ticks, -ticks)}</code>);
    last = at + token.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

export function Markdown({ text, testId }: { readonly text: string; readonly testId?: string }): ReactElement {
  return (
    <div className="markdown" data-testid={testId}>
      {markdownBlocks(text).map((block, index) => {
        switch (block.kind) {
          case "paragraph": return <p key={index}>{inline(block.text)}</p>;
          case "heading": return <p key={index} className="markdown-heading"><strong>{inline(block.text)}</strong></p>;
          case "code": return <pre key={index} className="value">{block.text}</pre>;
          case "list": {
            if (!block.ordered) return <ul key={index}>{block.items.map((item, at) => <li key={at}>{inline(item)}</li>)}</ul>;
            // The model's own numbers, and room for a long one ("2019.") left of the words.
            const digits = String(block.numbers.reduce((most, number) => Math.max(most, number), 0)).length;
            return <ol key={index} {...(digits < 3 ? {} : { style: { paddingLeft: `${digits + 2}ch` } })}>{block.items.map((item, at) => <li key={at} value={block.numbers[at]}>{inline(item)}</li>)}</ol>;
          }
        }
      })}
    </div>
  );
}
