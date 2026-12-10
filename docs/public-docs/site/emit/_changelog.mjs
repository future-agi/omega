/**
 * @module emit/_changelog
 *
 * The changelog page, when the site has one, and its dated entries: the input of the
 * Atom feed (emit/changelog-feed.mjs) and of the feed link in the page head
 * (emit/_head.mjs). A helper the emitters share; the leading `_` keeps it out of the
 * emitter registry.
 *
 * The changelog is the first of CHANGELOG_SLUGS that builds. Its entries are its H2
 * headings that start with a date (`## 2026-09-24` or `## 2026-09-24 · Title`, the
 * changelog shape in the docs spec); other H2s are not entries. No such page, or no
 * dated entry on it, means no feed.
 */

export const CHANGELOG_SLUGS = ["help/changelog", "changelog"];

const DATED = /^(\d{4}-\d{2}-\d{2})(?!\d)/;

function realDate(text) {
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

const feeds = new WeakMap();

/**
 * The changelog page and its entries, in page order, or null.
 *
 * @returns {{ page: any, entries: Array<{ date: string, id: string, title: string }>, updated: string } | null}
 */
export function changelogFeed(site) {
  if (feeds.has(site)) return feeds.get(site);
  const bySlug = new Map(site.pages.map((page) => [page.slug, page]));
  const page = CHANGELOG_SLUGS.map((slug) => bySlug.get(slug)).find(Boolean);
  let feed = null;
  if (page) {
    const entries = page.headings
      .filter((heading) => heading.depth === 2)
      .map((heading) => ({ date: DATED.exec(heading.text)?.[1], id: heading.id, title: heading.text }))
      .filter((entry) => entry.date && realDate(entry.date));
    if (entries.length > 0) {
      const updated = entries.map((entry) => entry.date).sort().at(-1);
      feed = { page, entries, updated };
    }
  }
  feeds.set(site, feed);
  return feed;
}
