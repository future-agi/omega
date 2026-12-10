/**
 * Hashes, the API-surface manifest (one line per symbol, so a PR diff reads as an API change) and the
 * coverage baseline (the undocumented count per package may only go down).
 */
import path from "node:path";
import { sha16 } from "./hash.mjs";

const DOC_KEYS = new Set(["doc", "source", "hashes", "usages", "refs", "links", "summary", "markdown", "html", "anchor", "deprecated", "since", "category", "experimental", "edition"]);

/** Copy of a value without docs, sources, link spans and the like: what is left is the API shape. */
function shapeOf(value) {
  if (Array.isArray(value)) return value.map(shapeOf);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) if (!DOC_KEYS.has(k)) out[k] = shapeOf(v);
    return out;
  }
  return value;
}

/** Every doc body reachable from a symbol, in order. */
function docsOf(value, out = []) {
  if (Array.isArray(value)) value.forEach((v) => docsOf(v, out));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k === "doc" && v && typeof v === "object") out.push(v.markdown ?? v.summary ?? "");
      else if (k === "deprecated" && v && typeof v === "object") out.push(`deprecated:${v.message ?? ""}`);
      else if (k !== "source" && k !== "hashes" && k !== "usages") docsOf(v, out);
    }
  }
  return out;
}

export function hashesOf(symbol) {
  return { signature: sha16(JSON.stringify(shapeOf(symbol))), doc: sha16(docsOf(symbol).join("\u0000")) };
}

export const isDocumented = (symbol) => Boolean(symbol.doc && (symbol.doc.summary || symbol.doc.markdown));

/** One manifest line per symbol. */
export function manifestLine(symbol) {
  return {
    id: symbol.id,
    kind: symbol.kind,
    signature: symbol.hashes.signature,
    doc: symbol.hashes.doc,
    documented: isDocumented(symbol),
    deprecated: Boolean(symbol.deprecated),
    edition: symbol.edition ?? "oss",
    importPaths: symbol.importPaths ?? [],
  };
}

export function manifestText(shard) {
  const lines = shard.symbols.map((s) => `  ${JSON.stringify(manifestLine(s))}`);
  return lines.length === 0 ? "[]\n" : `[\n${lines.join(",\n")}\n]\n`;
}

export const manifestPath = (apiSurfaceDir, shard) => path.join(apiSurfaceDir, shard.package.language, `${shard.package.slug}.json`);

/** `{ undocumented: { "<language>:<slug>": n } }` */
export function coverageCounts(shards) {
  const undocumented = {};
  for (const shard of shards) undocumented[shard.package.id] = shard.symbols.filter((s) => !isDocumented(s)).length;
  return undocumented;
}

export function baselineText(undocumented) {
  const sorted = Object.fromEntries(Object.entries(undocumented).sort(([a], [b]) => (a < b ? -1 : 1)));
  return `${JSON.stringify({ comment: "Undocumented exported symbols per package. CI fails when a count goes up; regenerate with node scripts/reference/extract.mjs after documenting symbols.", undocumented: sorted }, null, 2)}\n`;
}
