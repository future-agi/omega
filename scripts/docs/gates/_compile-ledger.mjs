#!/usr/bin/env node
/**
 * @module gates/_compile-ledger
 *
 * Compiles the Docs v2 feature-placement ledger into `scripts/docs/gates/feature-coverage.json`,
 * the data the feature-coverage gate reads. The ledger and the inventory live outside this
 * repository (the step-zero workspace), so CI reads the compiled copy; this script is the recipe.
 *
 *   node scripts/docs/gates/_compile-ledger.mjs --ledger <feature-placement.csv> --features <features.json> [--out <json>]
 *
 * Inputs:
 *   feature-placement.csv  area,id,oss,status,name,placement,v2_destination,note (docs-v2/critic/);
 *                          placement E (named), I (implied), N (critic adds a page or section),
 *                          K (known issue + Limits), EE (the hosted-server pill), X (excluded).
 *   features.json          the inventory; its `entry` is the API, command or env var a feature is
 *                          reached through.
 *
 * Per row it writes `destinations` (parsed from v2_destination) and `identifiers` (what the page
 * must name):
 *   - destinations: `;` and ` + ` separate destinations; `(...)` notes and trailing words are
 *     dropped; `#anchor` is kept for the message only; a bare slug continues the previous
 *     destination's directory (`how-to/memory/a; b` means `how-to/memory/b`); `<a|b>` is either
 *     page; `<backend>` and `*` are "any page in that directory". Text that names no page
 *     ("examples disposition table") is kept as `unplaced`.
 *   - identifiers: from `entry` (else `name`): `omega <family> <sub>` commands (each `a|b`
 *     alternative), `node packages/cli/dist/index.js <family> ...` as `omega <family> ...`, and
 *     code-shaped tokens: camelCase (5+ chars), PascalCase with two humps, CONSTANT_CASE,
 *     snake_case tool names, and dotted chains (`harness.os.society`). File paths and
 *     `(path.ts:12)` notes are dropped first. OVERRIDES names the identifiers for rows whose entry
 *     is only a file or prose. Failing those, a row whose feature is a file (an example) uses the
 *     file's path. A row left with none (the docs-audit rows, whose feature is a page) is checked
 *     for its destination page only.
 * The output is deterministic (rows in ledger order, stable key order), so re-running it on the
 * same inputs changes nothing.
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** RFC 4180 CSV rows (quoted fields, doubled quotes, CRLF). */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') quoted = false;
      else field += character;
    } else if (character === '"') quoted = true;
    else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n" || character === "\r") {
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += character;
  }
  if (field !== "" || row.length > 0) rows.push([...row, field]);
  return rows.filter((cells) => cells.some((cell) => cell !== ""));
}

/**
 * Parsed destinations of one v2_destination cell. The ledger names the hosted-server pill by the private
 * repository's name; the compiled file, which is public, says "hosted" (the `requires=hosted` spelling).
 */
export function parseDestinations(cell) {
  const destinations = [];
  const unplaced = [];
  let directory = null;
  for (const raw of cell.replace(/omega-e{2}\b/gu, "hosted").replace(/\([^()]*\)/g, " ").split(/;|\s\+\s/)) {
    const text = raw.trim();
    const token = text.split(/\s+/)[0] ?? "";
    if (token === "" || token === "-") continue;
    const [pathPart, anchor] = token.split("#");
    let slug = pathPart;
    if (!/^[a-z0-9][a-z0-9\-/<>|*_.]*$/i.test(slug)) {
      unplaced.push(raw.trim());
      continue;
    }
    if (!slug.includes("/")) {
      if (!directory || /\s/.test(text)) {
        unplaced.push(raw.trim());
        continue;
      }
      slug = `${directory}/${slug}`;
    }
    directory = path.posix.dirname(slug.replace(/<[^>]*>|\*/g, "x"));
    const placeholder = /<([^>]*)>/.exec(slug);
    if (placeholder && placeholder[1].includes("|")) {
      destinations.push({ pages: placeholder[1].split("|").map((part) => slug.replace(placeholder[0], part)), ...(anchor ? { anchor } : {}) });
    } else if (placeholder || slug.includes("*")) {
      destinations.push({ glob: slug.replace(/<[^>]*>/, "*"), ...(anchor ? { anchor } : {}) });
    } else {
      destinations.push({ pages: [slug], ...(anchor ? { anchor } : {}) });
    }
  }
  return { destinations, unplaced };
}

const FILE_LIKE = /\.(?:ts|mts|js|mjs|cjs|json|md|py|sh|ya?ml)\b/;
const PATH_ROOT = /^(?:\.{0,2}\/|packages\/|examples\/|docs\/|scripts\/|src\/|dist\/|bench\/|sdks\/|tools\/|schemas\/|core\/|stores\/|@)/;

/**
 * Hand-picked identifiers for rows whose inventory entry is only a file, a command file or prose,
 * so the heuristics find nothing a page would print. Keyed by `<area>/<id>`.
 */
export const OVERRIDES = {
  "evals-observability/F17": ["omega learning feedback-from-eval", "feedback-from-eval"],
  "evals-observability/F20": ["omega experiment run", "omega experiment"],
  "evals-observability/F21": ["omega trace communication-review", "omega trace communication-summary", "communication-review"],
  "evals-observability/F22": ["omega attribute"],
  "evals-observability/F07": ["--trace-out", "--max-turns"],
  "multi-agent/MA-37": ["agent-harness"],
  "multi-agent/MA-41": ["agent-harness bench run tb2", "tb2"],
  "selfhost-install/F7": ["--deployment-endpoint"],
  "selfhost-install/F20": ["install.sh"],
  "selfhost-install/F26": ["/privacy"],
  "tools-governance/F11": ["allowlist"],
  "memory/F56": ["runtime-admin"],
  "sdk-agents-models/F02": ["agent("],
  "sdk-agents-models/F03": ["tool("],
  "tools-governance/F01": ["tool("],
  // The inventory's entry is a retired page (docs/public-docs/examples.md, gone since f5f09969d);
  // what the installation page must name is the command itself.
  "integrations-examples/docs-build-cmd": ["pnpm build"]
};

/** Repo paths an entry names (`examples/fleet-evolve.mjs`), for rows whose feature is a file. */
export function extractPaths(text) {
  const out = [];
  for (const token of String(text ?? "").split(/[\s,;]+/)) {
    const clean = token.replace(/:\d+(?:-\d+)?$/, "").replace(/[()]/g, "");
    if (/[{}<>*]/.test(clean) || !clean.includes("/") || !FILE_LIKE.test(clean) || clean.startsWith("@")) continue;
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

/** Identifiers a page must name for a feature, from its inventory entry (see the module comment). */
export function extractIdentifiers(text) {
  const out = [];
  const add = (value) => {
    if (!out.includes(value)) out.push(value);
  };
  const source = String(text ?? "");
  for (const match of source.matchAll(/(?:\bomega|packages\/cli\/dist\/index\.js)\s+([a-z][a-z0-9-]*(?:\|[a-z][a-z0-9-]*)*)((?:\s+[a-z][a-z0-9-]*(?:\|[a-z][a-z0-9-]*)*)?)/g)) {
    const subs = match[2].trim();
    for (const family of match[1].split("|")) {
      if (subs === "" || match[1].includes("|")) add(`omega ${family}`);
      else for (const sub of subs.split("|")) add(`omega ${family} ${sub}`);
    }
  }
  // Paths go; `a/b/c` lists of names (`proposeX/applyX`, `.commandAllowlist/commandDenylist`) stay as alternatives.
  const code = source
    .replace(/\([^()]*(?:\/|\.(?:ts|js|mjs|json|md)\b|:\d)[^()]*\)/g, " ")
    .split(/[\s,;+]+/)
    .map((token) => (token.includes("/") ? (FILE_LIKE.test(token) || PATH_ROOT.test(token) ? " " : token.replace(/\//g, " ")) : FILE_LIKE.test(token) ? " " : token))
    .join(" ");
  for (const token of code.match(/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g) ?? []) {
    for (const part of token.split(".")) {
      const camel = /^[a-z][a-z0-9]*[A-Z]/.test(part) && part.length >= 5;
      const pascal = /^[A-Z][a-z0-9]+[A-Z]/.test(part) && part.length >= 6;
      const constant = /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(part);
      const snake = /^[a-z]+_[a-z_]+$/.test(part) && part.length >= 6;
      if (camel || pascal || constant || snake) add(part);
    }
    if (/^[a-z]\w*(?:\.[a-z]\w*){2,}$/.test(token)) add(token);
  }
  return out;
}

/** Entry identifiers, else the name's, else (outside the docs-audit rows, which are pages) the entry's paths. */
function identifiersFor(area, fromEntry, entry, name) {
  if (fromEntry.length > 0) return fromEntry;
  const fromName = extractIdentifiers(name);
  if (fromName.length > 0) return fromName;
  return area === "docs-audit" ? [] : extractPaths(entry);
}

export function compileLedger(csvText, features) {
  const [header, ...rows] = parseCsv(csvText);
  const column = (name) => {
    const at = header.indexOf(name);
    if (at === -1) throw new Error(`the ledger has no ${name} column`);
    return at;
  };
  const columns = Object.fromEntries(["area", "id", "status", "name", "placement", "v2_destination"].map((name) => [name, column(name)]));
  const byKey = new Map(features.map((feature) => [`${feature.area}/${feature.id}`, feature]));
  return rows.map((cells) => {
    const area = cells[columns.area];
    const id = cells[columns.id];
    const feature = byKey.get(`${area}/${id}`);
    const fromEntry = OVERRIDES[`${area}/${id}`] ?? extractIdentifiers(feature?.entry);
    const { destinations, unplaced } = parseDestinations(cells[columns.v2_destination]);
    return {
      feature: `${area}/${id}`,
      name: cells[columns.name],
      status: cells[columns.status],
      placement: cells[columns.placement],
      entry: feature?.entry ?? null,
      identifiers: identifiersFor(area, fromEntry, feature?.entry, cells[columns.name]),
      destinations,
      ...(unplaced.length > 0 ? { unplaced } : {})
    };
  });
}

function main(argv) {
  const value = (flag) => {
    const at = argv.indexOf(flag);
    return at === -1 ? undefined : argv[at + 1];
  };
  const ledger = value("--ledger");
  const featuresFile = value("--features");
  if (!ledger || !featuresFile) {
    process.stderr.write("usage: node scripts/docs/gates/_compile-ledger.mjs --ledger <feature-placement.csv> --features <features.json> [--out <json>]\n");
    return 2;
  }
  const out = value("--out") ?? path.join(HERE, "feature-coverage.json");
  const rows = compileLedger(readFileSync(ledger, "utf8"), JSON.parse(readFileSync(featuresFile, "utf8")));
  const about =
    "Compiled by scripts/docs/gates/_compile-ledger.mjs from the Docs v2 feature-placement ledger (docs-v2/critic/feature-placement.csv) and the inventory's entry field. " +
    "The feature-coverage gate fails when a placed feature's identifiers are missing from the destination page. Recompile; do not edit rows by hand.";
  writeFileSync(out, `${JSON.stringify({ version: 1, about, rows }, null, 1)}\n`);
  process.stdout.write(`wrote ${rows.length} rows to ${path.relative(process.cwd(), out)}\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
