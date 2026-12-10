/**
 * @module emit/_symbols
 *
 * Where each documented symbol lives on the site: the data behind `api/symbols.json` and
 * the signatures in OMEGA-RULES.md. A helper the emitters share.
 *
 * The names are read, never typed:
 *   - `scripts/docs/sdk-reference.exports.json` `sdk[]` (generated from PUBLIC_SDK_VALUE_EXPORTS;
 *     each is `sdk-surface`), with its kind, import path and summary;
 *   - `scripts/docs/core-reference.symbols.json`, when it exists (the core reference's symbol
 *     list): an array of names, or of `{ name, kind?, module? }`, or `{ symbols: [...] }`;
 *   - every reference page heading that is exactly one inline-code identifier (`## \`runAgent\``).
 *
 * A name's place is, first, a heading on a reference page (a page under `reference/` or
 * with `type=reference`) whose text is the name (`runAgent` or `runAgent()`); otherwise the
 * section holding a table row whose first cell is the name in inline code (the SDK export
 * table today). A name with neither is listed with a null page. `signature` is the first
 * ```` ```signature ```` fence in the heading's own section (the reference template's
 * `### Signature`), when there is one.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { agentContext } from "./_agent.mjs";
import { outline, sectionRange } from "./_outline.mjs";

const IDENTIFIER = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;

function readJson(repoRoot, relative) {
  try {
    return JSON.parse(readFileSync(path.join(repoRoot, relative), "utf8"));
  } catch {
    return null;
  }
}

const bare = (text) => text.replace(/`/g, "").replace(/\(.*\)$/, "").trim();
const indexes = new WeakMap();

/** `Map<name, { name, kind, import, summary, surface, page, anchor, signature }>` for one build. */
export function symbolIndex(site) {
  if (indexes.has(site)) return indexes.get(site);
  const { repoRoot, sequence } = site;
  const context = agentContext(site);
  const symbols = new Map();
  const add = (name, fields) => {
    if (!IDENTIFIER.test(name)) return;
    const known = symbols.get(name) ?? { name, kind: null, import: null, summary: null, surface: "core", page: null, anchor: null, signature: null };
    for (const [key, value] of Object.entries(fields)) if (value !== null && value !== undefined && known[key] === null) known[key] = value;
    if (fields.surface === "sdk") known.surface = "sdk";
    symbols.set(name, known);
  };

  for (const entry of readJson(repoRoot, "scripts/docs/sdk-reference.exports.json")?.sdk ?? []) {
    if (typeof entry?.name === "string") add(entry.name, { kind: entry.kind ?? null, import: entry.from ?? null, summary: entry.summary ?? null, surface: "sdk" });
  }
  const core = readJson(repoRoot, "scripts/docs/core-reference.symbols.json");
  for (const entry of Array.isArray(core) ? core : Array.isArray(core?.symbols) ? core.symbols : []) {
    if (typeof entry === "string") add(entry, {});
    else if (typeof entry?.name === "string") add(entry.name, { kind: entry.kind ?? null, import: entry.module ?? entry.import ?? null });
  }

  const reference = sequence.filter((page) => page.slug.startsWith("reference/") || context.meta(page).type === "reference");
  const places = [];
  for (const page of reference) {
    const { scan, headings, sectionAt } = outline(page);
    for (const heading of headings) {
      if (heading.depth < 2) continue;
      const source = scan.lines[heading.line].replace(/^#+\s+/, "").trim();
      const name = bare(heading.text);
      if (/^`[^`]+`(\(.*\))?$/.test(source) && IDENTIFIER.test(name)) add(name, {});
      places.push({ name, page, heading, kind: "heading" });
    }
    scan.lines.forEach((line, index) => {
      if (scan.inFence[index] || scan.inComment[index]) return;
      const row = /^\s*\|\s*`([^`|]+)`\s*\|/.exec(line);
      if (row && !/^\s*\|\s*`?-{3,}/.test(line)) places.push({ name: row[1].trim(), page, heading: sectionAt(index), kind: "row" });
    });
  }

  for (const symbol of symbols.values()) {
    const place = places.find((candidate) => candidate.kind === "heading" && candidate.name === symbol.name) ?? places.find((candidate) => candidate.kind === "row" && candidate.name === symbol.name);
    if (!place) continue;
    symbol.page = place.page;
    symbol.anchor = place.heading ? place.heading.id : "";
    if (place.kind === "heading") symbol.signature = signatureIn(place.page, place.heading);
  }
  indexes.set(site, symbols);
  return symbols;
}

/** The body of the first signature fence directly in a heading's section, or null. */
function signatureIn(page, heading) {
  const { scan } = outline(page);
  const { from, to } = sectionRange(page, heading);
  const fence = scan.fences.find((candidate) => candidate.open >= from && candidate.open < to && candidate.language === "signature" && candidate.close !== null);
  return fence ? scan.lines.slice(fence.open + 1, fence.close).join("\n") : null;
}
