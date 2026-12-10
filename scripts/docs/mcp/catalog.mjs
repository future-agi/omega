/**
 * @module docs-mcp/catalog
 *
 * The built site as the tools read it: its pages (in sidebar order), their Markdown twins, their
 * metadata, and the URL to cite for each. One catalog is loaded per site build and cached until
 * the site is rebuilt.
 *
 * The page list and titles come from the search index (`search/meta.js`). Page metadata (type,
 * evidence, status, last-changed) comes from the site's static JSON API (`api/pages.json`) when
 * the build emits one; otherwise from each page's line-2 metadata in its source, found with the
 * site builder's own discovery (`site/pages.mjs`) and read with the docs gates' own parser
 * (`scripts/docs/gates/_page.mjs`). The source path is always taken from that discovery. A page
 * that declares no metadata has type and evidence null; last-changed is null unless the API
 * records it.
 *
 * Paths. A tool accepts a page as `guides/agents`, `guides/agents.md`, `guides/agents.html`,
 * a canonical URL, or any of those with `#anchor`. Anything that is not a built page, including
 * every path that climbs out of the site (`..`, absolute paths, backslashes), is refused.
 */

import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./site.mjs";

const SITE_LIB = path.join(REPO_ROOT, "docs", "public-docs", "site");
const importSite = (relative) => import(pathToFileURL(path.join(SITE_LIB, ...relative.split("/"))).href);

/** A tool error: the tool answers `isError: true` with this message instead of a result. */
export class ToolError extends Error {}

/** Parse one search index file (`OmegaSearch.add("name",<json>);`) into its data. */
export function parseIndexFile(text, file) {
  const match = /^OmegaSearch\.add\(("(?:[^"\\]|\\.)*"),([\s\S]*)\);\s*$/.exec(text);
  if (!match) throw new Error(`${file} is not a search index file`);
  return JSON.parse(match[2]);
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** `api/pages.json` entries keyed by slug, when the site has the file (shape: emit/_shapes.mjs). */
function apiPages(dir) {
  const api = readJson(path.join(dir, "api", "pages.json"));
  const bySlug = new Map();
  for (const entry of Array.isArray(api?.pages) ? api.pages : []) {
    if (typeof entry?.slug === "string") bySlug.set(entry.slug, entry);
  }
  return bySlug;
}

/** Another file of the site's static JSON API (`api/<name>`), or null when the build wrote none. */
export function readApi(dir, name) {
  return readJson(path.join(dir, "api", ...name.split("/")));
}

/** Each page's line-2 metadata read from its source, keyed by slug. */
async function sourceMeta(repoRoot) {
  const [{ discoverSources }, { siteIncludes }, { parseMeta }] = await Promise.all([
    importSite("pages.mjs"),
    import(pathToFileURL(path.join(repoRoot, "scripts", "docs", "generate-options-tables.mjs")).href),
    import(pathToFileURL(path.join(repoRoot, "scripts", "docs", "gates", "_page.mjs")).href)
  ]);
  const sources = await discoverSources({ repoRoot, docsDir: path.join(repoRoot, "docs", "public-docs"), includes: await siteIncludes() });
  const bySlug = new Map();
  for (const { slug, sourcePath } of sources) {
    let values = {};
    try {
      values = parseMeta(readFileSync(path.join(repoRoot, sourcePath), "utf8").split("\n"))?.values ?? {};
    } catch {
      values = {};
    }
    bySlug.set(slug, { source: sourcePath, values });
  }
  return bySlug;
}

const normalizeTab = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");

/**
 * Load the catalog of a stamped site.
 *
 * @param {{ dir: string, stamp: { docVersion: string, baseUrl?: string, repoPublic?: boolean, repoUrl?: string | null } }} site
 */
export async function loadCatalog(site, repoRoot = REPO_ROOT) {
  const { dir, stamp } = site;
  const meta = parseIndexFile(readFileSync(path.join(dir, "search", "meta.js"), "utf8"), "search/meta.js");
  const api = apiPages(dir);
  const derived = await sourceMeta(repoRoot);
  const pages = meta.pages.map(([title, htmlPath, crumb, firstDoc, demoted], index) => {
    const slug = htmlPath.replace(/\.html$/, "");
    const fromApi = api.get(slug);
    const fromSource = derived.get(slug);
    const values = fromApi ?? fromSource?.values ?? {};
    return {
      index,
      slug,
      title,
      tab: crumb,
      firstDoc,
      demoted: Boolean(demoted),
      source: fromSource?.source ?? fromApi?.source ?? null,
      type: values.type ?? null,
      evidence: values.evidence ?? null,
      status: values.status ?? null,
      lastChanged: fromApi?.["last-changed"] ?? fromApi?.lastChanged ?? null
    };
  });
  const bySlug = new Map(pages.map((page) => [page.slug, page]));
  const baseUrl = String(stamp.baseUrl ?? "").replace(/\/+$/, "");
  const twins = new Map();

  const catalog = {
    dir,
    meta,
    pages,
    docVersion: stamp.docVersion,
    stamp,
    /**
     * The URL to cite for a site path (`guides/agents.html#anchor`), written the way the site's
     * own twins and llms files write it: under `--base-url` when the build had one, otherwise a
     * path from the site root (`/guides/agents.html#anchor`).
     */
    canonical(sitePath) {
      const hash = sitePath.indexOf("#");
      const file = hash >= 0 ? sitePath.slice(0, hash) : sitePath;
      const encoded = file.split("/").map(encodeURIComponent).join("/");
      return `${baseUrl}/${encoded}${hash >= 0 ? sitePath.slice(hash) : ""}`;
    },
    /** The page at a slug, or undefined. */
    page(slug) {
      return bySlug.get(slug);
    },
    /** Resolve a reader-supplied page reference to `{ page, anchor }`, or throw a ToolError. */
    resolve(reference) {
      const raw = String(reference ?? "").trim();
      if (raw === "" || raw.includes("\0") || raw.includes("\\")) throw new ToolError(`"${raw}" is not a page path`);
      let value = raw;
      if (baseUrl && value.startsWith(`${baseUrl}/`)) value = value.slice(baseUrl.length);
      if (/^[a-z][a-z0-9+.-]*:/i.test(value)) throw new ToolError(`"${raw}" is not a page of this site; pass a path such as guides/agents or its canonical URL`);
      const hash = value.indexOf("#");
      const anchor = hash >= 0 ? value.slice(hash + 1) : null;
      if (hash >= 0) value = value.slice(0, hash);
      try {
        value = decodeURIComponent(value);
      } catch {
        throw new ToolError(`"${raw}" is not a page path`);
      }
      // A canonical path starts at the site root ("/guides/agents.html"); only built pages resolve.
      value = value.replace(/^\/(?!\/)/, "").replace(/^\.\//, "").replace(/\/+$/, "");
      if (value.startsWith("/") || value.includes("\0") || value.split("/").some((segment) => segment === ".." || segment === ".")) {
        throw new ToolError(`"${raw}" points outside the docs site; pass a path from the site root such as guides/agents`);
      }
      const slug = value.replace(/\.(html|md)$/, "") || "index";
      const page = bySlug.get(slug) ?? bySlug.get(`${slug}/index`);
      if (!page) throw new ToolError(`No page "${slug}" in this docs build. Call list_pages or search_docs to find the right path.`);
      return { page, anchor: anchor || null };
    },
    /** A page's Markdown twin as lines (cached). */
    twin(page) {
      if (!twins.has(page.slug)) {
        const file = path.join(dir, ...`${page.slug}.md`.split("/"));
        const real = path.resolve(file);
        if (!real.startsWith(path.resolve(dir) + path.sep)) throw new ToolError(`"${page.slug}" points outside the docs site`);
        twins.set(page.slug, readFileSync(real, "utf8").replace(/\r\n/g, "\n").split("\n"));
      }
      return twins.get(page.slug);
    },
    /** The twin's size in bytes. */
    twinBytes(page) {
      return statSync(path.join(dir, ...`${page.slug}.md`.split("/"))).size;
    },
    /** Pages in sidebar order whose tab and type match (either may be omitted). */
    filter({ tab, type } = {}) {
      return pages.filter((page) => (tab === undefined || normalizeTab(page.tab) === normalizeTab(tab)) && (type === undefined || page.type === type));
    },
    /** The tab names, in sidebar order. */
    tabs() {
      return [...new Set(pages.map((page) => page.tab))];
    },
    /** The page's section rows `[heading, anchor, parent, lead]` from the search index (cached). */
    sections(page) {
      return loadDocs(dir, page.index);
    },
    /** Where the site's HTML page is on this machine, to open in a browser. */
    localUrl(page, anchor) {
      return `${pathToFileURL(path.join(dir, ...`${page.slug}.html`.split("/"))).href}${anchor ? `#${anchor}` : ""}`;
    }
  };
  return catalog;
}

const docsCache = new Map();
function loadDocs(dir, index) {
  const key = `${dir}\0${index}`;
  if (!docsCache.has(key)) {
    const file = path.join(dir, "search", `d-${index}.js`);
    docsCache.set(key, parseIndexFile(readFileSync(file, "utf8"), `search/d-${index}.js`));
  }
  return docsCache.get(key);
}

/** Forget cached index files (after a rebuild). */
export function clearCatalogCaches() {
  docsCache.clear();
}

/** GitHub's heading ids, exactly as the site builder assigns them. */
export async function slugger() {
  const { createSlugger, headingText } = await importSite("lib/slug.mjs");
  return { createSlugger, headingText };
}

/**
 * The headings of a twin with their ids and 0-based lines, skipping fenced code:
 * `[{ line, depth, text, id }]`.
 */
export async function twinHeadings(lines) {
  const { createSlugger, headingText } = await slugger();
  const slug = createSlugger();
  const found = [];
  let fence = null;
  lines.forEach((line, index) => {
    if (fence) {
      const closer = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (closer && closer[1][0] === fence[0] && closer[1].length >= fence.length) fence = null;
      return;
    }
    const opener = /^\s*(`{3,}|~{3,})/.exec(line);
    if (opener) {
      fence = opener[1];
      return;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const text = headingText(heading[2].replace(/\s+#+\s*$/, "").trim());
      found.push({ line: index, depth: heading[1].length, text, id: slug(text) });
    }
  });
  return found;
}

/** The lines of the section a heading opens: up to the next heading of the same or a higher level. */
export function sectionRange(headings, lines, at) {
  const start = headings[at];
  const next = headings.slice(at + 1).find((heading) => heading.depth <= start.depth);
  return { from: start.line, to: next ? next.line : lines.length };
}
