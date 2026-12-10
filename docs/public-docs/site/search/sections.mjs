/**
 * @module search/sections
 *
 * A page's search sections (build time only): one per heading, holding the text up to
 * the next heading of any depth, plus the page's introduction (the text under the page
 * title, before its first `##`). Fences and HTML comments are read the way the renderer
 * reads them, so a `# comment` inside a code block is not a heading, and each section's
 * anchor is the id the renderer gave its heading (GitHub's `-1` suffixes included).
 *
 * The fields the index weighs (search/index.mjs has the weights), as lists of words:
 *   title   the heading (the page title for the introduction);
 *   path    the page title and the headings that enclose this one (the breadcrumb);
 *   idents  every word of inline code, and the identifier-shaped words of fenced code
 *           (`--flags`, snake_case, camelCase, dotted.names; tokenize.isIdentifier);
 *   defs    the words of the inline code that opens a table row or a list item: the
 *           names a section defines (`| \`OMEGA_OFFLINE\` | ... |` in an env table),
 *           except an environment assignment (`- \`OMEGA_OFFLINE=1\` ...`), which sets
 *           a variable rather than defining it;
 *   body    the prose, without inline code, with links reduced to their text.
 * `lead` is the first 140 characters of the prose (inline code kept as text).
 * Blockquote markers are read through, as the renderer does: a `> ## heading` is a
 * heading, and a fence inside a blockquote is a fence.
 */

import { fenceOpener, isFenceCloser } from "../blocks/code.mjs";
import { headingText } from "../lib/slug.mjs";
import { isIdentifier, wordsOf } from "./tokenize.mjs";

export const LEAD_LENGTH = 140;

const INLINE_CODE = /`([^`\n]+)`/g;
// A table's header row and the separator under it: column names, not content.
const TABLE_HEAD = /^\s*\|.*\|\s*\n\s*\|?\s*:?-{3,}[\s|:-]*$/gm;
const DEFINITION = /^\s*(?:\||[-*+]\s|\d+[.)]\s)\s*(?:\*\*)?`([^`\n]+)`/gm;
// `OMEGA_OFFLINE=1`: sets an environment variable, so it is not a definition of OMEGA_OFFLINE.
const ENV_ASSIGNMENT = /^[A-Z][A-Z0-9_]*=/;

/** Markdown and HTML syntax reduced to the text a reader sees. */
export function readableText(markdown) {
  return markdown
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1")
    .replace(/<https?:[^>\s]*>/g, " ")
    .replace(/\bhttps?:\/\/\S+/g, " ")
    .replace(/<\/?[A-Za-z][^>]*>/g, " ")
    .replace(/\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/g, " ")
    .replace(/^\s*\|?\s*:?-{3,}[\s|:-]*$/gm, " ")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, " ")
    .replace(/^\s*(?:>\s?)+/gm, " ")
    .replace(/\*\*|__|[*|]/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** At most LEAD_LENGTH characters, cut at a space. */
export function leadOf(text) {
  if (text.length <= LEAD_LENGTH) return text;
  const cut = text.slice(0, LEAD_LENGTH);
  const space = cut.lastIndexOf(" ");
  return `${space > LEAD_LENGTH / 2 ? cut.slice(0, space) : cut}…`;
}

/** The fields and lead of one section, from its prose lines and its fenced code lines. */
function finish(section, pageTitle) {
  const prose = section.prose.join("\n").replace(/<!--[\s\S]*?-->/g, " ").replace(TABLE_HEAD, " ");
  const inlineCode = [...prose.matchAll(INLINE_CODE)].map((match) => match[1]);
  const idents = inlineCode.flatMap(wordsOf);
  for (const line of section.code) idents.push(...wordsOf(line).filter(isIdentifier));
  const defs = [...prose.matchAll(DEFINITION)]
    .filter((match) => !ENV_ASSIGNMENT.test(match[1]))
    .flatMap((match) => wordsOf(match[1]));
  const path = section.depth === 1 && section.id === "" ? [] : [pageTitle, ...section.parents];
  return {
    depth: section.depth,
    heading: section.heading,
    id: section.id,
    parents: section.parents,
    lead: leadOf(readableText(prose.replace(INLINE_CODE, "$1"))),
    fields: {
      title: wordsOf(section.heading),
      path: path.flatMap(wordsOf),
      idents,
      defs,
      body: wordsOf(readableText(prose.replace(INLINE_CODE, " ")))
    }
  };
}

/**
 * The sections of a rendered page (`page.markdown`, `page.title`, `page.headings`).
 * The first section is the introduction: heading = page title, id = "".
 */
export function pageSections(page) {
  const lines = page.markdown.replace(/\r\n/g, "\n").split("\n");
  const intro = { depth: 1, heading: page.title, id: "", parents: [], prose: [], code: [] };
  const sections = [intro];
  const open = [];
  let current = intro;
  let fence = null;
  let inComment = false;
  let nextHeading = 0;
  let titleSeen = false;

  const headingId = (text) => {
    for (let at = nextHeading; at < page.headings.length; at += 1) {
      if (page.headings[at].text === text) {
        nextHeading = at + 1;
        return page.headings[at].id;
      }
    }
    return "";
  };

  for (const raw of lines) {
    const quoted = /^\s*>/.test(raw);
    const line = quoted ? raw.replace(/^(?:\s*>)+ ?/, "") : raw;
    if (fence) {
      const text = fence.quoted ? line : raw;
      if (isFenceCloser(text, fence)) fence = null;
      else current.code.push(text);
      continue;
    }
    if (inComment) {
      if (line.includes("-->")) {
        inComment = false;
        current.prose.push(line.slice(line.indexOf("-->") + 3));
      }
      continue;
    }
    if (/^\s*<!--/.test(line) && !line.includes("-->")) {
      inComment = true;
      continue;
    }
    const opener = fenceOpener(line);
    if (opener) {
      fence = { ...opener, quoted };
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (!heading) {
      current.prose.push(line);
      continue;
    }
    const depth = heading[1].length;
    const text = headingText(heading[2].replace(/\s+#+\s*$/, "").trim());
    const id = headingId(text);
    if (depth === 1 && !titleSeen && current === intro) {
      titleSeen = true;
      continue;
    }
    while (open.length > 0 && open[open.length - 1].depth >= depth) open.pop();
    current = { depth, heading: text, id, parents: open.map((entry) => entry.text), prose: [], code: [] };
    open.push({ depth, text });
    sections.push(current);
  }
  return sections.map((section) => finish(section, page.title));
}
