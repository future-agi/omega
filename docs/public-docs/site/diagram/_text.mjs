/**
 * @module diagram/_text
 *
 * Label text: a mermaid label parsed into lines of segments, measured without a browser,
 * wrapped to a width, and written as SVG `<text>`.
 *
 * A label is plain text with two additions: `<br>` / `<br/>` breaks the line, and
 * `` `code` `` is set in the monospace font (the backticks are not drawn). Any other HTML
 * tag is refused, so a label never carries markup the site would not render.
 */

import { DiagramError, escapeHtml, num } from "./_common.mjs";

const BREAK = /<br\s*\/?>/gi;
const TAG = /<\/?[A-Za-z][^>]*>/;

/**
 * Parse a label into lines, each a list of `{ text, code }` segments.
 * @param {string} raw  the label as written, quotes already removed
 * @param {number} line  the fence line, for errors
 */
export function parseLabel(raw, line = 0) {
  return String(raw)
    .split(BREAK)
    .map((part) => {
      const tag = TAG.exec(part);
      if (tag) throw new DiagramError(`HTML tag ${tag[0]} in a label: only <br/> is supported (use \`code\` for code)`, line, raw);
      const pieces = part.split("`");
      if (pieces.length % 2 === 0) throw new DiagramError("a label has an unclosed ` (code span)", line, raw);
      const segments = [];
      pieces.forEach((text, index) => {
        const code = index % 2 === 1;
        const value = code ? text : text.replace(/\s+/g, " ");
        if (value !== "") segments.push({ text: value, code });
      });
      if (segments.length > 0) {
        segments[0].text = segments[0].code ? segments[0].text : segments[0].text.trimStart();
        const last = segments[segments.length - 1];
        if (!last.code) last.text = last.text.trimEnd();
      }
      return segments.filter((segment) => segment.text !== "");
    })
    .filter((segments, index, all) => segments.length > 0 || all.length === 1);
}

/** The code spans of a parsed label, for the diagram-ids gate. */
export function codeSpans(lines) {
  return lines.flat().filter((segment) => segment.code).map((segment) => segment.text);
}

/** The label as plain text (code spans without backticks, lines joined by spaces). */
export function plainLabel(lines) {
  return lines.map((segments) => segments.map((segment) => segment.text).join("")).join(" ");
}

// Advance widths as fractions of the font size, close to the common system sans fonts.
// The layout only needs them roughly right: boxes carry padding.
const WIDTHS = [
  [/[ijl.,:;'|!]/, 0.28],
  [/[ftrI()[\]{}/\\" -]/, 0.36],
  [/[mw]/, 0.84],
  [/[MW@]/, 0.92],
  [/[A-Z&%#]/, 0.68],
  [/[0-9]/, 0.56],
  [/[a-z]/, 0.54]
];
const CODE_WIDTH = 0.6 * 0.9; // monospace advance times the .dg-c font scale

function charWidth(char) {
  const point = char.codePointAt(0);
  if (point >= 0x2e80) return 1; // CJK and other wide scripts
  for (const [pattern, width] of WIDTHS) if (pattern.test(char)) return width;
  return 0.62;
}

/** The width of one line of segments at `size` px. */
export function lineWidth(segments, size) {
  let width = 0;
  for (const segment of segments) {
    for (const char of segment.text) width += segment.code ? CODE_WIDTH : charWidth(char);
  }
  return width * size;
}

/**
 * Wrap each line to `maxWidth`, breaking at spaces in plain text. Code spans never break,
 * so a line holding one long code span stays as wide as the span.
 */
export function wrapLines(lines, size, maxWidth) {
  const out = [];
  for (const segments of lines) {
    if (lineWidth(segments, size) <= maxWidth) {
      out.push(segments);
      continue;
    }
    // Tokens: words of plain text and whole code spans, each remembering whether a space preceded it.
    const tokens = [];
    for (const segment of segments) {
      if (segment.code) {
        tokens.push({ text: segment.text, code: true, space: false });
        continue;
      }
      segment.text.split(/( )/).forEach((piece) => {
        if (piece === " ") {
          if (tokens.length > 0) tokens[tokens.length - 1].after = true;
        } else if (piece !== "") tokens.push({ text: piece, code: false, space: false });
      });
    }
    for (let index = 1; index < tokens.length; index += 1) tokens[index].space = Boolean(tokens[index - 1].after);
    let current = [];
    for (const token of tokens) {
      const candidate = [...current, ...(current.length > 0 && token.space ? [{ text: " ", code: false }] : []), token];
      if (current.length > 0 && token.space && lineWidth(candidate, size) > maxWidth) {
        out.push(merge(current));
        current = [token];
      } else current = candidate;
    }
    if (current.length > 0) out.push(merge(current));
  }
  return out;
}

function merge(tokens) {
  const segments = [];
  for (const { text, code } of tokens) {
    const last = segments[segments.length - 1];
    if (last && last.code === code && !code) last.text += text;
    else segments.push({ text, code });
  }
  return segments;
}

/** Size of wrapped lines: `{ width, height, lineHeight }`. */
export function measure(lines, size) {
  const lineHeight = Math.round(size * 1.3);
  const width = Math.max(0, ...lines.map((segments) => lineWidth(segments, size)));
  return { width, height: lines.length * lineHeight, lineHeight };
}

/**
 * SVG `<text>` for wrapped lines centred on (x, y). `anchor` is `middle` or `start` (then
 * x is the left edge).
 */
export function svgText(lines, { x, y, size, anchor = "middle" }) {
  const lineHeight = Math.round(size * 1.3);
  const first = y - ((lines.length - 1) * lineHeight) / 2 + size * 0.35;
  const spans = lines.map((segments, index) => {
    const content = segments
      .map((segment) => (segment.code ? `<tspan class="dg-c">${escapeHtml(segment.text)}</tspan>` : escapeHtml(segment.text)))
      .join("");
    return `<tspan x="${num(x)}" y="${num(first + index * lineHeight)}">${content}</tspan>`;
  });
  return `<text text-anchor="${anchor}">${spans.join("")}</text>`;
}
