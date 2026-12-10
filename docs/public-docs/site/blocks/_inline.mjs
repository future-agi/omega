/**
 * @module blocks/_inline
 *
 * Inline spans inside a block: code, images, links, strong and emphasis. A helper
 * the blocks share (the leading `_` keeps it out of the block registry).
 *
 * Every link and image goes through `options.linkResolver`, so the caller sees (and
 * can check) exactly the hrefs that reach the page.
 *
 * A link into the glossary also carries the term's one-line definition, when the caller
 * passes `termDefinition` (blocks/_terms.mjs): `<a class="term" …>text<span class="term-def">…</span></a>`.
 *
 * `<kbd>…</kbd>` is the one inline HTML kept as HTML (GitHub renders it too; the chat
 * pages name keys with it). Any other tag is escaped and shows as text.
 */

import { escapeHtml, unescapeHtml } from "../lib/html.mjs";

/** Inline spans. Code is extracted first so its contents are never re-parsed. */
/**
 * A code span that is only a repo-relative citation, `path/to/file.ts:12` or `:12-30`: the same file
 * extensions scripts/check-public-docs.mjs reads as citations, with at least one directory.
 */
const CITE_SPAN = /^((?:[\w@+.-]+\/)+(?:[\w@+-][\w@+.-]*\.(?:tsx?|mts|cts|jsx?|mjs|cjs|jsonc?|jsonl|py|mdx?|sh|bash|zsh|ya?ml|toml|html?|s?css|sql|txt|rs|go|java|kt|swift|rb|example|lock|cfg|ini|conf|proto|graphql)|Dockerfile|Makefile|Containerfile)):(\d+)(?:-(\d+))?$/;

export function renderInline(source, { linkResolver = (href) => href, termDefinition = null, citeResolver = null } = {}) {
  const codeSpans = [];
  const withPlaceholders = source.replace(/`([^`]+)`/g, (_match, code) => {
    codeSpans.push(code);
    return `\u0000CODE${codeSpans.length - 1}\u0000`;
  });

  let html = escapeHtml(withPlaceholders);

  // Images before links: the syntaxes differ only by a leading '!'. The href was
  // escaped with the text around it, so the resolver gets it unescaped.
  html = html.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt, src) => {
    return `<img src="${escapeHtml(linkResolver(unescapeHtml(src), { image: true }))}" alt="${alt}" loading="lazy">`;
  });

  html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, text, href) => {
    const raw = unescapeHtml(href);
    const resolved = linkResolver(raw, { image: false });
    if (resolved === null) return text;
    const external = /^https?:\/\//.test(resolved);
    const attrs = external ? ' target="_blank" rel="noopener noreferrer"' : "";
    const definition = typeof termDefinition === "function" ? termDefinition(raw) : null;
    if (definition) return `<a class="term" href="${escapeHtml(resolved)}"${attrs}>${text}<span class="term-def">${escapeHtml(definition)}</span></a>`;
    return `<a href="${escapeHtml(resolved)}"${attrs}>${text}</a>`;
  });

  html = html.replace(/&lt;kbd&gt;((?:(?!&lt;\/?kbd&gt;).)+?)&lt;\/kbd&gt;/g, "<kbd>$1</kbd>");
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s.,;:)!?]|$)/g, "$1<em>$2</em>");

  // A code span already inside a link keeps its plain form, so links never nest.
  html = html.replace(/<a\b[^>]*>[\s\S]*?<\/a>/g, (anchor) => anchor.replace(/\u0000CODE(\d+)\u0000/g, "\u0000PLAIN$1\u0000"));

  return html.replace(/\u0000(CODE|PLAIN)(\d+)\u0000/g, (_m, kind, index) => {
    const code = codeSpans[Number(index)];
    const plain = `<code>${escapeHtml(code)}</code>`;
    if (kind === "PLAIN" || typeof citeResolver !== "function") return plain;
    const cite = CITE_SPAN.exec(code);
    if (!cite) return plain;
    const start = Number(cite[2]);
    const href = citeResolver(cite[1], start, Number(cite[3] ?? cite[2]));
    return href ? `<a class="cite" href="${escapeHtml(href)}">${plain}</a>` : plain;
  });
}
