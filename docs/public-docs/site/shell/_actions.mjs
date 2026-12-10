/**
 * @module shell/_actions
 *
 * The "Open in" items of the Copy page menu (A4 E12, A4.5 [AR-17]): a new chat in Claude,
 * ChatGPT or Cursor, prefilled with a prompt that names the page's canonical `.md` twin.
 * A helper for shell/_page-tools.mjs; the leading `_` keeps it out of the part registry.
 *
 * The items are written only when the build has an absolute `--base-url`, because only
 * then does the page have a URL another service can read. A relative build (a preview,
 * `file://`) has none, so it writes none: no hidden items, and no script that fills them
 * from `location`.
 *
 * The links are plain `<a href>` elements (E18): nothing is loaded from those services,
 * and each is opened only when a reader clicks it.
 */

/** The prompt: the canonical twin URL is appended to "Read", then the reader types their question. */
export const ASK_PROMPT = "Read {url} and help me with: ";

/** In menu order (E12): Claude, ChatGPT, Cursor. */
export const OPEN_IN = [
  { label: "Open in Claude", base: "https://claude.ai/new?q=", note: "Ask Claude about this page" },
  { label: "Open in ChatGPT", base: "https://chatgpt.com/?q=", note: "Ask ChatGPT about this page" },
  { label: "Open in Cursor", base: "https://cursor.com/link/prompt?text=", note: "Ask Cursor's agent about this page" }
];

/** True for a URL another service can fetch: http(s) and absolute. */
export const isAbsoluteUrl = (url) => /^https?:\/\/[^/]/i.test(url);

/**
 * The "Open in" links for a page whose twin is at `markdownUrl`, or [] when that URL is not
 * absolute.
 *
 * @returns {Array<{ label: string, note: string, href: string }>}
 */
export function openInLinks(markdownUrl) {
  if (!isAbsoluteUrl(markdownUrl)) return [];
  const prompt = encodeURIComponent(ASK_PROMPT.replace("{url}", markdownUrl));
  return OPEN_IN.map(({ label, base, note }) => ({ label, note, href: `${base}${prompt}` }));
}
