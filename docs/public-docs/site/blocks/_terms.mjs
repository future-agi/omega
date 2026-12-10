/**
 * @module blocks/_terms
 *
 * Glossary definitions where a term is used (A4-CR2 UX-18). Pages link a term's first use
 * to its glossary anchor (spec 5.3); on the site that link also carries the term's
 * one-line definition, read from the glossary page at build time, so there is one source:
 *
 *   <a class="term" href="../reference/glossary.html#receipt">receipts<span class="term-def">
 *     A durable record of one governed action that can be checked later.</span></a>
 *
 * The definition is a visually hidden span that CSS shows on hover and on keyboard focus
 * (assets/css/87-actions.css): no script. A screen reader reads it as part of the link.
 * The Markdown twin keeps the plain link, because the span is only in the HTML.
 *
 * The glossary's shape (spec 3.10): one `### Term` per term, whose anchor is the term's id,
 * then a definition of at most two sentences. The tooltip shows the first sentence.
 *
 * Wiring (not this packet's files; the exact lines are in the B7 report): build.mjs makes
 * one index with `createTermIndex(pages)` and passes `termDefinition: terms.forPage(page)`
 * to renderMarkdown; blocks/_inline.mjs calls `options.termDefinition?.(href)` for each
 * link and, when it returns a definition, writes `class="term"` and `termDefHtml(...)`.
 * A helper; the leading `_` keeps it out of the block registry.
 */

import path from "node:path";
import { escapeHtml } from "../lib/html.mjs";
import { createSlugger, headingText } from "../lib/slug.mjs";

// Fences read as blocks/code.mjs reads them. Not imported from there: build.mjs imports this
// module at its top, and code.mjs would bring the highlight and diagram registries with it.
const FENCE_OPEN = /^\s*(`{3,}|~{3,})(.*)$/;
const fenceOpener = (line) => {
  const match = FENCE_OPEN.exec(line);
  return match && !(match[1][0] === "`" && match[2].includes("`")) ? { char: match[1][0], length: match[1].length } : null;
};
const isFenceCloser = (line, fence) => {
  const match = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
  return Boolean(match) && match[1][0] === fence.char && match[1].length >= fence.length;
};

/** Where the glossary lives (spec 2.8, S3). */
export const GLOSSARY_SOURCE = "docs/public-docs/reference/glossary.md";
const MAX_DEFINITION = 240;

/** Inline Markdown reduced to the text a reader sees. */
function plain(text) {
  return headingText(text).replace(/<!--[\s\S]*?-->/g, "").replace(/\s+/g, " ").trim();
}

/** The first sentence of a paragraph, capped at MAX_DEFINITION characters. */
export function firstSentence(text) {
  const match = /^(.+?[.!?])(?=\s+[A-Z(`"]|\s*$)/.exec(text);
  const sentence = (match ? match[1] : text).trim();
  return sentence.length > MAX_DEFINITION ? `${sentence.slice(0, MAX_DEFINITION - 1).trimEnd()}…` : sentence;
}

/**
 * The definitions in a glossary page: heading id → the first sentence of the first
 * paragraph under each `###` heading. Ids are counted over every heading, as the page
 * renders them, so a repeated term gets GitHub's `-1` suffix here too.
 */
export function glossaryDefinitions(markdown) {
  const slug = createSlugger();
  const definitions = new Map();
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let term = null;
  let paragraph = [];
  const flush = () => {
    if (term && paragraph.length > 0) definitions.set(term, firstSentence(plain(paragraph.join(" "))));
    if (paragraph.length > 0) term = null;
    paragraph = [];
  };
  for (let at = 0; at < lines.length; at += 1) {
    const fence = fenceOpener(lines[at]);
    if (fence) {
      flush();
      at += 1;
      while (at < lines.length && !isFenceCloser(lines[at], fence)) at += 1;
      continue;
    }
    const heading = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(lines[at]);
    if (heading) {
      flush();
      const id = slug(headingText(heading[2]));
      term = heading[1].length === 3 ? id : null;
      continue;
    }
    const line = lines[at].trim();
    if (line === "" || /^<!--.*-->$/.test(line)) {
      flush();
      continue;
    }
    // Only prose makes a definition: a list, table or quote first means the term has none.
    if (paragraph.length === 0 && /^([-*+]\s|\d+\.\s|\||>|<)/.test(line)) {
      term = null;
      continue;
    }
    if (term) paragraph.push(line);
  }
  flush();
  return definitions;
}

/**
 * The term index for one build: `forPage(page)` returns a function of a link's href (as
 * written in the page's Markdown) that gives the term's definition, or null. The glossary
 * itself gets none, so its own cross-links stay plain.
 *
 * @param {Array<{ sourcePath: string, markdown: string }>} pages
 */
export function createTermIndex(pages, glossarySource = GLOSSARY_SOURCE) {
  const glossary = pages.find((page) => page.sourcePath === glossarySource);
  const definitions = glossary ? glossaryDefinitions(glossary.markdown) : new Map();
  const none = () => null;
  return {
    definitions,
    forPage(page) {
      if (!glossary || page.sourcePath === glossarySource) return none;
      const directory = path.posix.dirname(page.sourcePath);
      return (href) => {
        if (typeof href !== "string" || /^[a-z][a-z0-9+.-]*:|^\/\//i.test(href)) return null;
        const hash = href.indexOf("#");
        if (hash < 0) return null;
        const target = path.posix.normalize(path.posix.join(directory, href.slice(0, hash)));
        if (target !== glossarySource) return null;
        let anchor = href.slice(hash + 1);
        try {
          anchor = decodeURIComponent(anchor);
        } catch {
          return null;
        }
        return definitions.get(anchor) ?? null;
      };
    }
  };
}

/** The hidden definition span that goes inside the link, after its text. */
export function termDefHtml(definition) {
  return `<span class="term-def">${escapeHtml(definition)}</span>`;
}
