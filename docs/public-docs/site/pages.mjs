/**
 * @module pages
 *
 * Which pages the site has and in what order: discovering page sources (the docs
 * tree at any depth, plus INCLUDES rendered in place), and turning NAV into
 * sidebar groups and the previous/next sequence. No rendering and no output.
 */

import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { isExcludedSource } from "./exclude.mjs";

export const toPosix = (value) => value.split(path.sep).join("/");

export function globToRegExp(pattern) {
  const source = pattern
    .split(/(\*\*|\*)/)
    .map((part) => (part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${source}$`);
}

const naturalOrder = (left, right) => left.localeCompare(right, "en", { numeric: true });

/** `README` names its directory's index page, unless an index.md sits beside it. */
function pageName(fileName, siblings) {
  const base = fileName.replace(/\.md$/, "");
  return base.toLowerCase() === "readme" && !siblings.includes("index.md") ? "index" : base;
}

async function markdownFiles(directory) {
  return (await readdir(directory)).filter((name) => name.endsWith(".md")).sort(naturalOrder);
}

/** Every page source: INCLUDES first (they claim their files), then the docs tree. */
export async function discoverSources({ repoRoot, docsDir, includes }) {
  const sources = [];
  const claimed = new Set();
  const add = (sourcePath, slug) => {
    if (isExcludedSource(sourcePath)) return; // AGENTS.md, CLAUDE.md: see exclude.mjs
    claimed.add(sourcePath);
    sources.push({ sourcePath, slug });
  };

  for (const include of includes) {
    const absolute = path.join(repoRoot, include.from);
    const info = await stat(absolute).catch(() => null);
    if (!info) throw new Error(`INCLUDES names ${include.from}, which does not exist`);
    if (info.isDirectory() && include.readmes) {
      // One page per subdirectory README (examples/cookbook/<slug>/README.md -> cookbook/<slug>),
      // plus the directory's own README.md as its index, so a recipe's README is its only page source.
      if ((await stat(path.join(absolute, "README.md")).catch(() => null))?.isFile()) {
        add(path.posix.join(include.from, "README.md"), `${include.to}/index`);
      }
      const entries = await readdir(absolute, { withFileTypes: true });
      for (const name of entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(naturalOrder)) {
        if (name.startsWith("_") || name.startsWith(".")) continue;
        if ((await stat(path.join(absolute, name, "README.md")).catch(() => null))?.isFile()) {
          add(path.posix.join(include.from, name, "README.md"), `${include.to}/${name}`);
        }
      }
    } else if (info.isDirectory()) {
      const names = await markdownFiles(absolute);
      for (const name of names) add(path.posix.join(include.from, name), `${include.to}/${pageName(name, names)}`);
    } else {
      add(include.from, include.to);
    }
  }

  const docsRelative = toPosix(path.relative(repoRoot, docsDir));
  async function walk(directory, slugPrefix) {
    const entries = await readdir(directory, { withFileTypes: true });
    const names = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".md")).map((entry) => entry.name);
    for (const name of names.sort(naturalOrder)) {
      const sourcePath = toPosix(path.relative(repoRoot, path.join(directory, name)));
      if (!claimed.has(sourcePath)) add(sourcePath, `${slugPrefix}${pageName(name, names)}`);
    }
    for (const entry of entries.filter((candidate) => candidate.isDirectory()).sort((a, b) => naturalOrder(a.name, b.name))) {
      if (/^[._]/.test(entry.name) || entry.name === "node_modules") continue;
      await walk(path.join(directory, entry.name), `${slugPrefix}${entry.name}/`);
    }
  }
  if (docsRelative.startsWith("..")) throw new Error(`docs directory ${docsDir} is outside the repository root`);
  await walk(docsDir, "");

  const seen = new Map();
  for (const source of sources) {
    if (seen.has(source.slug)) {
      throw new Error(`two sources build to ${source.slug}.html: ${seen.get(source.slug)} and ${source.sourcePath}`);
    }
    seen.set(source.slug, source.sourcePath);
  }
  return sources;
}

/** Sidebar groups from NAV. Returns the groups, the NAV slugs with no page, and the pages under "More". */
export function resolveNav(nav, pages) {
  const bySlug = new Map(pages.map((page) => [page.slug, page]));
  const ordered = [...pages].sort((left, right) => naturalOrder(left.slug, right.slug));
  const named = new Set();
  (function collect(items) {
    for (const item of items) {
      if (item.items) collect(item.items);
      else if (!(typeof item === "string" ? item : item.page).includes("*")) named.add(typeof item === "string" ? item : item.page);
    }
  })(nav.flatMap((group) => group.items));

  const placed = new Set();
  const missing = [];
  const place = (page, label) => {
    placed.add(page.slug);
    // "2 · Memory — the store is not the switch" is a heading, not a sidebar label.
    page.navTitle = label ?? page.title.split(" — ")[0];
    return { page };
  };
  function expand(items) {
    const out = [];
    for (const item of items) {
      if (item.items) {
        const nested = expand(item.items);
        if (nested.length > 0) out.push({ title: item.title, items: nested });
        continue;
      }
      const slug = typeof item === "string" ? item : item.page;
      if (slug.includes("*")) {
        const pattern = globToRegExp(slug);
        for (const page of ordered) {
          if (pattern.test(page.slug) && !named.has(page.slug) && !placed.has(page.slug)) out.push(place(page));
        }
      } else if (!bySlug.has(slug)) {
        missing.push(slug);
      } else if (!placed.has(slug)) {
        const placedItem = place(bySlug.get(slug), typeof item === "string" ? undefined : item.title);
        // `childAnchor` is read by shell/_sidebar.mjs (the heading this link targets from a page under it).
        out.push(typeof item === "object" && item.childAnchor ? { ...placedItem, childAnchor: item.childAnchor } : placedItem);
      }
    }
    return out;
  }

  // A group's `tab` (the top-level tab it belongs to, see shell/_nav.mjs) is carried through untouched.
  const groups = nav
    .map((group) => ({ ...(group.tab ? { tab: group.tab } : {}), title: group.title, items: expand(group.items) }))
    .filter((group) => group.items.length > 0);
  const more = ordered.filter((page) => !placed.has(page.slug));
  if (more.length > 0) groups.push({ title: "More", items: more.map((page) => place(page)) });
  const flatten = (items) => items.flatMap((item) => (item.items ? flatten(item.items) : [item.page]));
  return { groups, sequence: groups.flatMap((group) => flatten(group.items)), missing, more };
}
