/**
 * @module emit/_outline
 *
 * A page's source lines matched to the headings the renderer gave ids, so an output that
 * points INTO a page (the JSON API's symbols, options, examples and errors; the rules file's
 * signatures) names the anchor of the section a line sits in. A helper the emitters share.
 *
 * The ids are the rendered ones (`page.headings`, GitHub's slug rules with `-1` suffixes):
 * each ATX heading in the source, outside fences and comments, is matched in order to the
 * next rendered heading with the same depth and text. A heading the renderer drew that the
 * source scan does not see (one inside a blockquote) is skipped over, never mis-numbered.
 */

import { headingText } from "../lib/slug.mjs";
import { headingOf, scanSource } from "./_source.mjs";

const outlines = new WeakMap();

/**
 * @returns {{ scan: any, headings: Array<{ line: number, depth: number, text: string, id: string }>,
 *   sectionAt: (line: number) => { line: number, depth: number, text: string, id: string } | null }}
 */
export function outline(page) {
  if (outlines.has(page)) return outlines.get(page);
  const scan = scanSource(page.markdown);
  const rendered = page.headings ?? [];
  const headings = [];
  let next = 0;
  scan.lines.forEach((line, index) => {
    if (scan.inFence[index] || scan.inComment[index]) return;
    const heading = headingOf(line);
    if (!heading) return;
    const text = headingText(heading.text);
    const at = rendered.findIndex((candidate, position) => position >= next && candidate.depth === heading.depth && candidate.text === text);
    if (at < 0) return;
    next = at + 1;
    headings.push({ line: index, depth: heading.depth, text, id: rendered[at].id });
  });
  const sectionAt = (line) => {
    let found = null;
    for (const heading of headings) {
      if (heading.line > line) break;
      found = heading;
    }
    return found;
  };
  const result = { scan, headings, sectionAt };
  outlines.set(page, result);
  return result;
}

/** The source lines of the section a heading opens: up to the next heading of the same or a higher level. */
export function sectionRange(page, heading) {
  const { scan, headings } = outline(page);
  const after = headings.find((other) => other.line > heading.line && other.depth <= heading.depth);
  return { from: heading.line + 1, to: after ? after.line : scan.lines.length };
}
