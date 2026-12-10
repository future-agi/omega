/**
 * @module docs/evidence/_markdown-links
 *
 * What the weekly link job reads out of a Markdown page (helpers for external-links.mjs):
 *
 *   externalLinks(markdown)  every http(s) URL in the prose: inline and reference links, autolinks,
 *                            raw `href`s and bare URLs. Code (fences and inline code spans), HTML
 *                            comments and YAML front matter are not prose, so a `curl https://…` in
 *                            a code block is never fetched.
 *   checkedOnRows(markdown)  every body row of a table with a "Checked on" column (docs spec E9: the
 *                            migration concept maps and the why-omega comparison tables), with the
 *                            row's date and the URL it was checked against.
 *   skipReason(url, skip)    why a URL is not fetched: a loopback, placeholder or reserved example
 *                            host, a templated URL, or a prefix the caller skips (the repository
 *                            itself while it is not public).
 */

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const TRAILING = /[.,;:!?*_~]+$/;

/** Blank out code spans on one line, keeping its length, so URLs inside them are not seen. */
function withoutCodeSpans(line) {
  return line.replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (span) => " ".repeat(span.length));
}

/**
 * The prose lines of a page: `[{ line: 1-based, text, raw }]`. Fences, comments and front matter are
 * left out; in `text`, inline code spans and comment tails are blanked too. `raw` is the line as written.
 */
export function proseLines(markdown) {
  const lines = markdown.split(/\r?\n/);
  const out = [];
  let fence = null;
  let comment = false;
  let front = lines[0]?.trim() === "---";
  lines.forEach((raw, index) => {
    if (front) {
      if (index > 0 && /^(---|\.\.\.)\s*$/.test(raw)) front = false;
      return;
    }
    if (fence) {
      const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(raw);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      return;
    }
    let text = raw;
    if (comment) {
      const end = text.indexOf("-->");
      if (end === -1) return;
      text = " ".repeat(end + 3) + text.slice(end + 3);
      comment = false;
    }
    const opener = FENCE.exec(text);
    if (opener && !(opener[1][0] === "`" && text.slice(opener.index + opener[0].length).includes("`"))) {
      fence = opener[1];
      return;
    }
    text = text.replace(/<!--[\s\S]*?-->/g, (span) => " ".repeat(span.length));
    const open = text.indexOf("<!--");
    if (open !== -1) {
      comment = true;
      text = text.slice(0, open);
    }
    out.push({ line: index + 1, text: withoutCodeSpans(text), raw });
  });
  return out;
}

/**
 * The URL that starts at `text[start]` ("http…"), as Markdown ends it: at whitespace or a quote, or
 * at a `)` or `]` that closes something opened before the URL (`[![x](badge.svg)](link)`), less the
 * punctuation that ends a sentence.
 */
export function takeUrl(text, start) {
  const depth = { "(": 0, "[": 0 };
  const closes = { ")": "(", "]": "[" };
  let end = start;
  for (; end < text.length; end += 1) {
    const char = text[end];
    if (/[\s<>"'`\\|]/.test(char)) break;
    if (char in depth) depth[char] += 1;
    else if (char in closes) {
      if (depth[closes[char]] === 0) break;
      depth[closes[char]] -= 1;
    }
  }
  return text.slice(start, end).replace(TRAILING, "");
}

/** Every external URL in the prose, in order: `[{ url, line }]`. */
export function externalLinks(markdown) {
  const found = [];
  for (const { line, text } of proseLines(markdown)) {
    for (const match of text.matchAll(/https?:\/\//g)) {
      const url = takeUrl(text, match.index);
      if (/^https?:\/\/[^/]/.test(url)) found.push({ url, line });
    }
  }
  return found;
}

const RESERVED_HOST = /(^|\.)(localhost|example|invalid|test|local|internal)$|(^|\.)example\.(com|org|net)$/;

/**
 * Why a URL is not fetched, or null to fetch it.
 *
 * @param {string} url
 * @param {string[]} [skipPrefixes]  URLs starting with one of these are skipped
 */
export function skipReason(url, skipPrefixes = []) {
  const prefix = skipPrefixes.find((candidate) => url === candidate || url.startsWith(candidate.endsWith("/") ? candidate : `${candidate}/`));
  if (prefix) return `skipped prefix ${prefix}`;
  if (/[{}$<>…]|%7B|\.\.\.$/i.test(url)) return "templated or elided URL";
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return "not a valid URL";
  }
  if (host === "" || !host.includes(".") && host !== "localhost") return "no public host";
  if (/^(127\.|0\.0\.0\.0$|10\.|192\.168\.|169\.254\.)|^\[?::1\]?$/.test(host) || RESERVED_HOST.test(host)) return "loopback, private or reserved example host";
  return null;
}

/** The cells of one GFM table row, trimmed; a `\|` stays inside its cell. */
export function tableCells(line) {
  let body = line.trim();
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|") && !body.endsWith("\\|")) body = body.slice(0, -1);
  return body.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

const isDelimiterRow = (line) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line);
const plain = (cell) => cell.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`]/g, "").trim();

/**
 * Every body row of every table that has a "Checked on" column.
 *
 * @returns {Array<{ line: number, label: string, cell: string, date: string | null, url: string | null }>}
 */
export function checkedOnRows(markdown) {
  const rows = [];
  const lines = proseLines(markdown);
  for (let index = 0; index + 1 < lines.length; index += 1) {
    const header = lines[index];
    const delimiter = lines[index + 1];
    if (!header.text.includes("|") || delimiter.line !== header.line + 1 || !isDelimiterRow(delimiter.text)) continue;
    const column = tableCells(header.text).findIndex((cell) => /^checked on$/i.test(plain(cell)));
    if (column === -1) continue;
    let at = index + 2;
    while (at < lines.length && lines[at].line === lines[at - 1].line + 1 && lines[at].text.includes("|")) {
      const cells = tableCells(lines[at].raw);
      const cell = cells[column] ?? "";
      rows.push({
        line: lines[at].line,
        label: plain(cells[0] ?? ""),
        cell,
        date: /\b(\d{4}-\d{2}-\d{2})\b/.exec(cell)?.[1] ?? null,
        url: /https?:\/\/[^\s)>\]]+/.exec(cell)?.[0] ?? null
      });
      at += 1;
    }
    index = at - 1;
  }
  return rows;
}
