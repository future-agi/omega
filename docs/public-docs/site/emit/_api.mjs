/**
 * @module emit/_api
 *
 * The data of the static JSON API (docs spec A4.6 item 4, AR-10), built from the same
 * pages, metadata and headings as the HTML. emit/api-json.mjs writes it; emit/_shapes.mjs
 * documents and checks each file's shape. A helper the emitters share.
 *
 * URLs are written as the site writes URLs for machines (emit/_urls.mjs): relative to the
 * SITE ROOT under the default relative build (`guides/agents.html`, as in search-index.json),
 * rooted or absolute under a `--base-url`. `canonical` is the URL to cite (emit/_agent.mjs).
 * Every file carries `doc-version`.
 *
 *   pages.json        every built page: slug, title, url, markdown (its twin), canonical, source,
 *                     sourceUrl (only with --repo-public), tab, group, type, status, evidence,
 *                     requires, applies-to, vendor, last-changed, lead, headings.
 *   symbols.json      every documented symbol (emit/_symbols.mjs): name, kind, import, summary,
 *                     surface ("sdk" or "core"), page, anchor, url, markdown, signature.
 *   options/<T>.json  one per public option type: the fields table of its `<!-- fields: T -->`
 *                     region when a page has one (rows: name, type, required, default,
 *                     description, providers, example), else the field names from
 *                     scripts/docs/options-types.json; plus the page and anchor of the region.
 *   options/index.json  every option type and its file.
 *   examples.json     every included file: its runner, test file, evidence and the pages
 *                     (and anchors) that include it, with the line ranges shown.
 *   errors.json       headings on `reference/errors/*` pages (error classes and codes), and
 *                     the exact error messages troubleshooting pages are keyed by.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { agentContext } from "./_agent.mjs";
import { runnerFor } from "./docs-quality.mjs";
import { outline } from "./_outline.mjs";
import { symbolIndex } from "./_symbols.mjs";
import { siteHref } from "./_urls.mjs";

const REGION_OPEN = /^\s*<!--\s*fields:\s*(\S+)\s*-->\s*$/;
const REGION_CLOSE = /^\s*<!--\s*\/fields\s*-->\s*$/;
const NO_VALUE = new Set(["", "—", "-"]);

function readJson(repoRoot, relative) {
  try {
    return JSON.parse(readFileSync(path.join(repoRoot, relative), "utf8"));
  } catch {
    return null;
  }
}

/** Table cells of a `| a | b |` row, with `\|` kept inside a cell. */
export function tableCells(line) {
  const cells = [];
  let cell = "";
  const text = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\\" && text[index + 1] === "|") {
      cell += "|";
      index += 1;
    } else if (text[index] === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += text[index];
  }
  cells.push(cell.trim());
  return cells;
}

const plain = (cell) => (NO_VALUE.has(cell.trim()) ? null : cell.replace(/^`([^`]*)`$/, "$1").trim());

/** The rows of the first table between two line indexes, keyed by lower-case header. */
function tableRows(lines, from, to) {
  const start = lines.slice(from, to).findIndex((line) => /^\s*\|/.test(line));
  if (start < 0) return null;
  const at = from + start;
  const header = tableCells(lines[at]).map((cell) => cell.toLowerCase());
  const rows = [];
  for (let index = at + 2; index < to && /^\s*\|/.test(lines[index]); index += 1) {
    const cells = tableCells(lines[index]);
    rows.push(Object.fromEntries(header.map((key, column) => [key, cells[column] ?? ""])));
  }
  return rows;
}

/** A context of URL helpers for one build. */
function urls(site) {
  const { baseUrl = "" } = site.config;
  const root = (target) => siteHref("index.html", target, baseUrl);
  return { html: (page, anchor = "") => `${root(`${page.slug}.html`)}${anchor ? `#${anchor}` : ""}`, markdown: (page, anchor = "") => `${root(`${page.slug}.md`)}${anchor ? `#${anchor}` : ""}` };
}

export function pagesJson(site) {
  const context = agentContext(site);
  const { html, markdown } = urls(site);
  const pages = site.sequence.map((page) => {
    const meta = context.meta(page);
    const place = context.placement(page);
    const record = {
      slug: page.slug,
      title: page.title,
      url: html(page),
      markdown: markdown(page),
      canonical: context.canonical(page),
      source: page.sourcePath,
      tab: place.tab,
      group: place.group,
      type: meta.type,
      status: meta.status,
      evidence: meta.evidence,
      requires: meta.requires,
      "applies-to": meta.appliesTo,
      vendor: meta.vendor,
      "last-changed": typeof page.lastChanged === "string" ? page.lastChanged : null,
      lead: page.description ?? "",
      headings: (page.headings ?? []).map(({ depth, text, id }) => ({ depth, text, id }))
    };
    if (context.repoPublic) record.sourceUrl = page.sourceUrl;
    return record;
  });
  const { config, shell } = site;
  return {
    "doc-version": context.docVersion,
    site: { title: shell.siteTitle, baseUrl: config.baseUrl ?? "", repoUrl: config.repoUrl, repoRef: config.repoRef, repoPublic: context.repoPublic, prerelease: context.prerelease },
    pages
  };
}

export function symbolsJson(site) {
  const { html, markdown } = urls(site);
  const symbols = [...symbolIndex(site).values()]
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    .map((symbol) => ({
      name: symbol.name,
      kind: symbol.kind,
      import: symbol.import,
      summary: symbol.summary,
      surface: symbol.surface,
      page: symbol.page ? symbol.page.slug : null,
      anchor: symbol.page ? symbol.anchor || null : null,
      url: symbol.page ? html(symbol.page, symbol.anchor) : null,
      markdown: symbol.page ? markdown(symbol.page, symbol.anchor) : null,
      signature: symbol.signature
    }));
  return { "doc-version": agentContext(site).docVersion, symbols };
}

/** One options document per type: `{ file, document }`, plus the index. */
export function optionsJson(site) {
  const { html } = urls(site);
  const docVersion = agentContext(site).docVersion;
  const listed = readJson(site.repoRoot, "scripts/docs/options-types.json")?.types ?? [];
  const types = new Map();
  for (const entry of listed) {
    if (typeof entry?.name !== "string") continue;
    types.set(entry.id ?? entry.name, {
      type: entry.name,
      id: entry.id ?? entry.name,
      module: entry.module ?? null,
      declaredIn: entry.declaredIn ?? null,
      page: null,
      anchor: null,
      url: null,
      fields: (entry.fields ?? [])
        .map((field) => (typeof field === "string" ? field : field?.name))
        .filter((name) => typeof name === "string")
        .map((name) => ({ name, type: null, required: null, default: null, description: null, providers: null, example: null }))
    });
  }
  for (const page of site.sequence) {
    const { scan, sectionAt } = outline(page);
    scan.lines.forEach((line, index) => {
      if (scan.inFence[index]) return;
      const open = REGION_OPEN.exec(line);
      if (!open) return;
      let close = index + 1;
      while (close < scan.lines.length && !REGION_CLOSE.test(scan.lines[close])) close += 1;
      const ref = open[1];
      const name = ref.includes("#") ? ref.slice(ref.indexOf("#") + 1) : ref;
      const key = types.has(ref) ? ref : [...types.values()].find((type) => type.type === name)?.id ?? ref;
      const rows = tableRows(scan.lines, index + 1, close) ?? [];
      const heading = sectionAt(index);
      const known = types.get(key) ?? { type: name, id: key, module: null, declaredIn: null, fields: [] };
      if (known.page) return; // the first page that shows the table is the one to cite
      known.page = page.slug;
      known.anchor = heading ? heading.id : null;
      known.url = html(page, heading ? heading.id : "");
      known.fields = rows.map((row) => ({
        name: plain(row.name ?? "") ?? "",
        type: plain(row.type ?? ""),
        required: row.required === undefined ? null : /^yes$/i.test(row.required.trim()),
        default: plain(row.default ?? ""),
        description: plain(row.description ?? ""),
        providers: row.providers === undefined ? null : row.providers.split(",").map((cell) => cell.trim()).filter((cell) => cell && !NO_VALUE.has(cell)),
        example: row.example === undefined ? null : plain(row.example)
      }));
      types.set(key, known);
    });
  }
  const names = new Map();
  for (const type of types.values()) names.set(type.type, (names.get(type.type) ?? 0) + 1);
  const fileOf = (type) => `${(names.get(type.type) > 1 ? type.id : type.type).replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "")}.json`;
  const documents = [...types.values()]
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .map((type) => ({ file: fileOf(type), document: { "doc-version": docVersion, ...type } }));
  const index = {
    "doc-version": docVersion,
    types: documents.map(({ file, document }) => ({ type: document.type, id: document.id, file: `options/${file}`, page: document.page, anchor: document.anchor }))
  };
  return { documents, index };
}

/** The test file beside an included file that CI runs, or null. */
function testFileFor(file, repoRoot) {
  const directory = path.posix.dirname(file);
  let names = [];
  try {
    names = readdirSync(path.join(repoRoot, directory)).sort();
  } catch {
    return null;
  }
  const base = path.posix.basename(file).replace(/\.[^.]+$/, "");
  const own = names.find((name) => name === `${base}.test.ts` || name === `${base}.test.mjs`);
  const any = own ?? names.find((name) => /\.test\.(ts|mjs)$/.test(name));
  return any ? `${directory}/${any}` : null;
}

export function examplesJson(site) {
  const context = agentContext(site);
  const { html } = urls(site);
  const evidence = context.evidence();
  const files = new Map();
  for (const page of site.sequence) {
    const { scan, sectionAt } = outline(page);
    for (const fence of scan.fences) {
      for (const marker of fence.markers) {
        if (marker.kind !== "include" || marker.malformed) continue;
        const entry = files.get(marker.path) ?? { path: marker.path, runner: runnerFor(marker.path, site.repoRoot), test: testFileFor(marker.path, site.repoRoot), pages: [] };
        const heading = sectionAt(fence.open);
        entry.pages.push({
          page: page.slug,
          anchor: heading ? heading.id : null,
          url: html(page, heading ? heading.id : ""),
          lines: marker.start === null ? null : `L${marker.start}-L${marker.end}`
        });
        files.set(marker.path, entry);
      }
    }
  }
  const examples = [...files.values()]
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    .map((entry) => ({ ...entry, evidence: evidence.for(entry) }));
  return { "doc-version": context.docVersion, evidenceFile: evidence.given, examples };
}

export function errorsJson(site) {
  const context = agentContext(site);
  const { html } = urls(site);
  const errors = [];
  const messages = [];
  for (const page of site.sequence) {
    const troubleshooting = context.meta(page).type === "troubleshooting" || /(^|\/)troubleshooting(\/|$)/.test(page.slug);
    const reference = page.slug.startsWith("reference/errors/") || page.slug === "reference/errors";
    if (!troubleshooting && !reference) continue;
    for (const heading of page.headings ?? []) {
      if (heading.depth < 2) continue;
      const entry = { text: heading.text, page: page.slug, anchor: heading.id, url: html(page, heading.id) };
      if (reference) errors.push({ name: heading.text.replace(/`/g, ""), ...entry });
      else messages.push(entry);
    }
  }
  return { "doc-version": context.docVersion, errors, messages };
}
