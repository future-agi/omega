/**
 * @module emit/_source
 *
 * Reading a page's Markdown SOURCE (not its HTML) for the machine-readable outputs:
 * which lines are fenced code or HTML comments, which provenance markers sit above each
 * fence, the line-2 page metadata, the lead sentence and the prose word count. A helper
 * the emitters share; the leading `_` keeps it out of the emitter registry.
 *
 * Fences are found with the renderer's own reader (blocks/code.mjs), so "inside a fence"
 * means here exactly what it means on the page. Markers attach to a fence the way
 * scripts/check-public-docs.mjs attaches them: the contiguous run of marker lines, blank
 * lines allowed, directly above it.
 */

import { fenceOpener, isFenceCloser } from "../blocks/code.mjs";

const MARKER = /^\s*<!--\s*(include|verified-by|output-of)\s*:\s*(.*?)\s*-->\s*$/;
const INCLUDE_TARGET = /^([^\s#]+)(?:#L(\d+)-L(\d+))?$/;
const PAGE_META = /^\s*<!--\s*page:\s*(.*?)\s*-->\s*$/;

/** A document's lines, `\r\n` folded, without the phantom line after a final newline. */
export function toLines(text) {
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** A line with its HTML comments (and an unclosed one's opening) blanked, as the docs gate reads prose. */
export function stripLineComments(line) {
  return line.replace(/<!--.*?(?:-->|$)/g, (match) => " ".repeat(match.length));
}

/** A provenance marker on a line of its own, or null. */
export function readMarker(line) {
  const match = MARKER.exec(line);
  if (!match) return null;
  const marker = { kind: match[1], target: match[2] };
  if (marker.kind === "include") {
    const include = INCLUDE_TARGET.exec(match[2]);
    if (!include) return { ...marker, malformed: true };
    Object.assign(marker, { path: include[1], start: include[2] ? Number(include[2]) : null, end: include[3] ? Number(include[3]) : null });
  }
  return marker;
}

/**
 * Fences, comment lines and markers of one page. `inComment` marks the lines after the
 * first line of a comment that spans lines, as the docs gate does; a comment within one
 * line is removed with `stripLineComments`.
 *
 * @returns {{ lines: string[], inFence: Uint8Array, inComment: Uint8Array,
 *   fences: Array<{ open: number, close: number | null, indent: number, info: string, language: string, markers: any[] }> }}
 */
export function scanSource(markdown) {
  const lines = toLines(markdown);
  const inFence = new Uint8Array(lines.length);
  const inComment = new Uint8Array(lines.length);
  const fences = [];
  const markers = new Map();
  let open = null;
  let commentOpen = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (open) {
      inFence[index] = 1;
      if (isFenceCloser(line, open.opener)) {
        open.close = index;
        open = null;
      }
      continue;
    }
    if (commentOpen) {
      inComment[index] = 1;
      if (line.includes("-->")) commentOpen = false;
      continue;
    }
    const opener = fenceOpener(line);
    if (opener) {
      open = { open: index, close: null, indent: opener.indent, info: opener.info, language: opener.language.toLowerCase(), markers: [], opener };
      fences.push(open);
      inFence[index] = 1;
      continue;
    }
    const marker = readMarker(line);
    if (marker) {
      markers.set(index, marker);
      continue;
    }
    const lastOpen = line.lastIndexOf("<!--");
    if (lastOpen !== -1 && !line.slice(lastOpen).includes("-->")) commentOpen = true;
  }
  for (const fence of fences) {
    for (let index = fence.open - 1; index >= 0; index -= 1) {
      if (lines[index].trim() === "") continue;
      const marker = markers.get(index);
      if (!marker) break;
      fence.markers.unshift(marker);
    }
    delete fence.opener;
  }
  return { lines, inFence, inComment, fences };
}

/**
 * The page metadata comment (spec: line 2, `<!-- page: type=how-to status=ready backed-by=… -->`),
 * looked for in the first five lines. `key=value` pairs; a bare word is `true`.
 */
export function pageMeta(lines) {
  for (const line of lines.slice(0, 5)) {
    const match = PAGE_META.exec(line);
    if (!match) continue;
    const meta = {};
    for (const token of match[1].split(/\s+/).filter(Boolean)) {
      const equals = token.indexOf("=");
      if (equals <= 0) meta[token] = true;
      else meta[token.slice(0, equals)] = token.slice(equals + 1).replace(/^(["'])(.*)\1$/, "$2");
    }
    return meta;
  }
  return {};
}

/** Lines inside `<details>` … `</details>` (outside fences and comments): where Source citations live. */
export function detailsLines(scan) {
  const inside = new Uint8Array(scan.lines.length);
  let depth = 0;
  scan.lines.forEach((line, index) => {
    if (scan.inFence[index] || scan.inComment[index]) return;
    const opens = (line.match(/<details[\s>]/gi) ?? []).length;
    if (depth > 0 || opens > 0) inside[index] = 1;
    depth = Math.max(0, depth + opens - (line.match(/<\/details>/gi) ?? []).length);
  });
  return inside;
}

/** Heading level and text of a line, or null. */
export function headingOf(line) {
  const match = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
  return match ? { depth: match[1].length, text: match[2] } : null;
}

/** Sections whose words a page's budget leaves out (spec A1.5: the options explanations). */
const UNBUDGETED_SECTION = /^(options|configuration)\b/i;

/**
 * Words of prose: every line outside fences, comments and table rows, less link
 * destinations, HTML tags and Markdown markup, and less the `## Options` /
 * `## Configuration` sections (spec A1.5). An estimate for the quality report; the
 * page-meta gate owns the budget rule.
 */
export function proseWords(scan) {
  let words = 0;
  let skipping = false;
  scan.lines.forEach((line, index) => {
    if (scan.inFence[index] || scan.inComment[index]) return;
    const heading = headingOf(line);
    if (heading && heading.depth <= 2) skipping = heading.depth === 2 && UNBUDGETED_SECTION.test(heading.text);
    if (skipping || /^\s*\|/.test(line)) return;
    const text = stripLineComments(line)
      .replace(/\]\([^)]*\)/g, "]")
      .replace(/<[^>]+>/g, " ");
    words += (text.match(/[\p{L}\p{N}]+(?:['’_.-][\p{L}\p{N}]+)*/gu) ?? []).length;
  });
  return words;
}

const CODE_SPAN = /(?<!`)(`+)(?!`)[\s\S]+?(?<!`)\1(?!`)/g;

/** Flatten inline Markdown outside code spans: links to their text, emphasis markers dropped. */
export function plainInline(text) {
  const spans = [];
  return text.replace(CODE_SPAN, (span) => `\u0000${spans.push(span) - 1}\u0000`)
    .replace(/!\[([^\]]*)\]\([^)\s]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)\s]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s.,;:)!?]|$)/g, "$1$2")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\u0000(\d+)\u0000/g, (_match, index) => spans[Number(index)]);
}

function leadParagraph(lines, { acrossSections = false, quotes = false } = {}) {
  let started = false;
  const paragraph = [];
  let fence = null;
  for (const raw of lines) {
    const quote = quotes && started ? /^\s*>\s?/.exec(raw) : null;
    const line = quote ? raw.slice(quote[0].length) : raw;
    if (fence) {
      if (isFenceCloser(line, fence)) fence = null;
      continue;
    }
    const heading = headingOf(line);
    if (!started) {
      if (heading?.depth === 1) started = true;
      continue;
    }
    if (heading) {
      if (paragraph.length > 0 || (!acrossSections && heading.depth <= 2)) break;
      continue;
    }
    const opener = fenceOpener(line);
    if (opener) {
      if (paragraph.length > 0) break;
      fence = opener;
      continue;
    }
    if ((quotes && !quote) || line.trim() === "" || /^\s*([|>]|[-*+]\s|\d+[.)]\s|<)/.test(line) ||
        (acrossSections && /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line))) {
      if (paragraph.length > 0) break;
      continue;
    }
    paragraph.push(line.trim());
  }
  return paragraph.join(" ");
}

function firstSentence(paragraph) {
  const text = plainInline(paragraph.replace(/\r?\n/g, " "));
  const prose = text.replace(CODE_SPAN, (span) => "`".repeat(span.length));
  const end = /^(.+?[.!?])(?=\s+[A-Z0-9`"'([])/.exec(prose)?.[1].length;
  return text.slice(0, end).replace(/:$/, ".");
}

/**
 * The first sentence of a page's lead: the first paragraph after its H1 and before its
 * first H2, from Markdown with comments removed. "" when there is none. A sentence
 * over `max` characters is cut to `max` with an ellipsis.
 */
export function leadSentence(lines, max = 300) {
  const sentence = firstSentence(leadParagraph(lines));
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
}

/**
 * Index leads take the first sentence of the opening paragraph, then try the explicit
 * description (front matter, or the authored summary of emit/_summaries.mjs), then the first ordinary prose paragraph after the H1 across sections.
 * A quoted paragraph supplies the lead when the page has no ordinary prose.
 */
export function indexLeadSentence(lines, description = "") {
  return leadSentence(lines, Infinity) || firstSentence(description) ||
    firstSentence(leadParagraph(lines, { acrossSections: true })) ||
    firstSentence(leadParagraph(lines, { acrossSections: true, quotes: true }));
}
