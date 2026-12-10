// A model's text as calm markdown, safely: one concern. Paragraphs, bullet and numbered lists, headings (as bold
// lines), code fences, **bold** and `code`. Everything is a React text node: no HTML from the text is ever parsed, a
// `<img onerror=...>` shows as those characters, and a link stays text (the page opens nothing a model wrote).

import type { ReactElement, ReactNode } from "react";

export type MarkdownBlock =
  | { readonly kind: "paragraph"; readonly text: string }
  | { readonly kind: "heading"; readonly text: string }
  | { readonly kind: "list"; readonly ordered: boolean; readonly items: readonly string[] }
  | { readonly kind: "code"; readonly text: string };

const BULLET = /^\s*[-*•]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const HEADING = /^\s*#{1,6}\s+(.*)$/;

/** The blocks of a text, pure. */
export function markdownBlocks(text: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: string[] } | undefined;
  const flush = () => {
    if (paragraph.length > 0) blocks.push({ kind: "paragraph", text: paragraph.join("\n") });
    if (list !== undefined) blocks.push({ kind: "list", ordered: list.ordered, items: list.items });
    paragraph = [];
    list = undefined;
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.trim().startsWith("```")) {
      flush();
      const code: string[] = [];
      for (index += 1; index < lines.length && !lines[index]!.trim().startsWith("```"); index += 1) code.push(lines[index]!);
      blocks.push({ kind: "code", text: code.join("\n") });
      continue;
    }
    if (line.trim() === "") { flush(); continue; }
    const heading = HEADING.exec(line);
    if (heading !== null) { flush(); blocks.push({ kind: "heading", text: heading[1]! }); continue; }
    const bullet = BULLET.exec(line);
    const numbered = bullet === null ? NUMBERED.exec(line) : null;
    const item = bullet ?? numbered;
    if (item !== null) {
      const ordered = numbered !== null;
      if (paragraph.length > 0 || (list !== undefined && list.ordered !== ordered)) flush();
      list ??= { ordered, items: [] };
      list.items.push(item[1]!);
      continue;
    }
    if (list !== undefined) flush();
    paragraph.push(line);
  }
  flush();
  return blocks;
}

/** `**bold**` and `` `code` `` inside one line of text, as React nodes. */
export function inline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const at = match.index ?? 0;
    if (at > last) nodes.push(text.slice(last, at));
    const token = match[0];
    nodes.push(token.startsWith("**") ? <strong key={at}>{token.slice(2, -2)}</strong> : <code key={at}>{token.slice(1, -1)}</code>);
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
            const items = block.items.map((item, at) => <li key={at}>{inline(item)}</li>);
            return block.ordered ? <ol key={index}>{items}</ol> : <ul key={index}>{items}</ul>;
          }
        }
      })}
    </div>
  );
}
