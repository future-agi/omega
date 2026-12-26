#!/usr/bin/env node
/**
 * Generate docs/public-docs/reference/env.md from the source that reads the environment.
 *
 *   node scripts/docs/generate-env-reference.mjs            # write the page and the hits JSON
 *   node scripts/docs/generate-env-reference.mjs --check    # exit 1 if either is out of date
 *
 * What it scans. Every packages/<pkg>/src/**\/*.ts file except `*.test.ts` and `*.test-helper.ts`, packages/cli/src/chat/tui/**,
 * the internal, unpublished packages (scripts/lib/internal-packages.mjs: no public page documents them)
 * and the generated models.dev snapshot (MODELS_DEV_SNAPSHOT below: data, whose per-provider key and URL
 * variables the models.dev providers page lists), for environment variables named OMEGA_*, OTEL_*, GOOGLE_*, TELEGRAM_*,
 * ROS_* or *_API_KEY (plus any other name listed in scripts/docs/env-descriptions.json).
 * It also scans the Harbor entry for OMEGA_HARBOR_* route switches.
 *
 * Two kinds of evidence, kept apart because only one of them is a read:
 *   - READ: `process.env.X`, `env.X`, `env?.X`, `env["X"]`, `env?.["X"]`, `const { X } = process.env`,
 *     `hostVariable("X")` (the helper that reads a host variable only when `process.env` holds it: core's
 *     sandbox-request.ts and the hosted provider's own-request.ts), and `env[ALIAS]` or `hostVariable(ALIAS)` where
 *     `const ALIAS = "X"` is declared in the same file.
 *   - NAMED: the exact string literal "X" in an environment context (the line mentions env, or the list
 *     it is an item of does, or it initialises a constant used on an env line). That is how lookup
 *     tables name a variable (`apiKeyEnv: "OPENAI_API_KEY"`) before a generic `env[entry.apiKeyEnv]`
 *     reads it. A named-only variable is shown with its naming sites and marked as such; nothing claims
 *     it was read there. Any other exact literal (an error code, an event prefix) is kept out of the
 *     page and listed in the hits JSON under `literalOnlyNotShown`.
 *
 * What it writes.
 *   - docs/public-docs/reference/env.md: one table per group from env-descriptions.json, then
 *     "Undocumented" for every variable found with no description, then any described variable the
 *     scan did not find. Gaps in both directions stay visible.
 *   - scripts/docs/env-reference.hits.json: every hit with file, line, kind and package.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { isInInternalPackage } from "../lib/internal-packages.mjs";
import { loadDistribution } from "../release/coordinates.mjs";
import {
  REPO_ROOT,
  finishOutputs,
  generatedBanner,
  inlineCode,
  parseGeneratorArgs,
  readDataFile,
  repoRelative,
  stableJson,
  tableCell,
  writeOutput
} from "./lib.mjs";

const SCRIPT = "generate-env-reference.mjs";
const PAGE = path.join(REPO_ROOT, "docs", "public-docs", "reference", "env.md");
const HITS = path.join(REPO_ROOT, "scripts", "docs", "env-reference.hits.json");
const DESCRIPTIONS_FILE = "env-descriptions.json";
const PACKAGES_DIR = path.join(REPO_ROOT, "packages");
const HARBOR_ENTRY = "integrations/harbor/omega-entry.mjs";
const MAX_SITES = 3;
const UNDOCUMENTED = "Undocumented";

export const NAME_PATTERN = /^(?:OMEGA_|OTEL_|GOOGLE_|TELEGRAM_|ROS_)[A-Z0-9_]+$|^[A-Z][A-Z0-9_]*_API_KEY$/;

/** True for a source file the scan covers (repo-relative, forward slashes). */
export function isScannedFile(relative) {
  if (relative === HARBOR_ENTRY) return true;
  if (!/^packages\/[^/]+\/src\/.+\.ts$/.test(relative)) return false;
  if (relative.endsWith(".test.ts") || relative.endsWith(".test-helper.ts") || relative.endsWith(".d.ts")) return false;
  if (relative.startsWith("packages/cli/src/chat/tui/")) return false;
  if (isInInternalPackage(relative)) return false;
  if (relative === MODELS_DEV_SNAPSHOT) return false;
  return true;
}

/** The generated models.dev catalog: ~170 third-party key variables, listed per provider on their own page. */
const MODELS_DEV_SNAPSHOT = "packages/core/src/model-registry/models-dev-providers.ts";

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(absolute, out);
    else if (entry.isFile()) out.push(absolute);
  }
}

function packageNames() {
  const names = new Map();
  const { ship } = loadDistribution();
  const shipped = new Set([ship.cli, ...ship.libraries]);
  for (const entry of readdirSync(PACKAGES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const manifest = JSON.parse(readFileSync(path.join(PACKAGES_DIR, entry.name, "package.json"), "utf8"));
      names.set(entry.name, shipped.has(manifest.name) ? manifest.name : `packages/${entry.name}`);
    } catch {
      names.set(entry.name, entry.name);
    }
  }
  return names;
}

const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;
const DIRECT_READS = [
  /\benv\s*(?:\?\.|\.)\s*([A-Z][A-Z0-9_]*)\b/g,
  /\benv\s*(?:\?\.)?\[\s*["'`]([A-Z][A-Z0-9_]*)["'`]\s*\]/g,
  /\bhostVariable\(\s*["'`]([A-Z][A-Z0-9_]*)["'`]\s*\)/g
];
/** A call of the host-variable reader (PPOLL-SANDBOX-c): its line is an environment line, as `env` on it would make it. */
const HOST_VARIABLE_CALL = /\bhostVariable\(/;
const isEnvLine = (line) => ENV_WORD.test(line) || HOST_VARIABLE_CALL.test(line);
const DESTRUCTURE = /\{([^{}]*)\}\s*=\s*(?:process\.)?env\b/g;
const ALIAS_DECLARATION = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*["'`]([A-Z][A-Z0-9_]*)["'`]/g;
const STRING_LITERAL = /(["'`])([A-Z][A-Z0-9_]*)\1/g;
const ALIAS_DECLARATION_LINE = /(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*["'`][A-Z][A-Z0-9_]*["'`]/;

const ENV_WORD = /env(?!elop)/i;
const LIST_ITEM = /^\s*(["'`])[A-Z][A-Z0-9_]*\1\s*,?\s*(?:\/\/.*)?$/;

/**
 * Whether a string literal on line `index` sits in an environment context: the line mentions env
 * (`apiKeyEnv: "X"`, `readEnvKey(env, ["X"])`), or it is one item of a list whose opening line does
 * (`requiredEnv: [` … `"X",`), or it initialises a constant that the file uses on an env line
 * (`const ALLOWED = "X"` … `jsonStringArray(env, ALLOWED)`).
 */
function inEnvContext(lines, index, name, envUsedConstants) {
  if (ENV_WORD.test(lines[index])) return true;
  if (LIST_ITEM.test(lines[index])) {
    let opener = index - 1;
    while (opener >= 0 && (LIST_ITEM.test(lines[opener]) || COMMENT_LINE.test(lines[opener]))) opener -= 1;
    if (opener >= 0 && ENV_WORD.test(lines[opener])) return true;
  }
  const declared = new RegExp(`(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=]+)?=\\s*["'\`]${name}["'\`]`).exec(lines[index]);
  return Boolean(declared && envUsedConstants.has(declared[1]));
}

/**
 * Every environment hit in one file's text. `wanted(name)` decides which names count. Line numbers are
 * 1-based and taken from the line the match is on. Kinds: `read`, `named` (a string literal in an
 * environment context) and `literal` (any other exact string literal; kept out of the page).
 */
export function scanText(text, wanted) {
  const lines = text.split("\n");
  const aliases = new Map();
  for (const match of text.matchAll(ALIAS_DECLARATION)) {
    if (wanted(match[2])) aliases.set(match[1], match[2]);
  }
  const envUsedConstants = new Set();
  for (const identifier of aliases.keys()) {
    const use = new RegExp(`\\b${identifier.replace(/\$/g, "\\$")}\\b`);
    if (lines.some((line) => !ALIAS_DECLARATION_LINE.test(line) && use.test(line) && isEnvLine(line))) envUsedConstants.add(identifier);
  }
  const aliasNames = [...aliases.keys()].map((name) => name.replace(/\$/g, "\\$")).join("|");
  const aliasRead = aliases.size > 0 ? new RegExp(`\\benv\\s*(?:\\?\\.)?\\[\\s*(${aliasNames})\\s*\\]`, "g") : undefined;
  const aliasHostRead = aliases.size > 0 ? new RegExp(`\\bhostVariable\\(\\s*(${aliasNames})\\s*\\)`, "g") : undefined;
  const hits = [];
  lines.forEach((line, index) => {
    if (COMMENT_LINE.test(line)) return;
    const lineNo = index + 1;
    const seenHere = new Set();
    // One hit per name per line, and a read outranks a naming (reads are scanned first): a line that
    // reads a variable twice (`typeof env.X === "string" && env.X.trim()`) is one read site, not two
    // citations of the same line.
    const push = (name, kind) => {
      if (!wanted(name)) return;
      if (seenHere.has(name)) return;
      seenHere.add(name);
      hits.push({ name, line: lineNo, kind });
    };
    for (const pattern of DIRECT_READS) {
      for (const match of line.matchAll(pattern)) push(match[1], "read");
    }
    for (const match of line.matchAll(DESTRUCTURE)) {
      for (const part of match[1].split(",")) {
        const name = part.split(":")[0].split("=")[0].trim();
        if (/^[A-Z][A-Z0-9_]*$/.test(name)) push(name, "read");
      }
    }
    for (const pattern of [aliasRead, aliasHostRead]) {
      if (pattern) for (const match of line.matchAll(pattern)) push(aliases.get(match[1]), "read");
    }
    for (const match of line.matchAll(STRING_LITERAL)) {
      push(match[2], inEnvContext(lines, index, match[2], envUsedConstants) ? "named" : "literal");
    }
  });
  return hits;
}

/** Direct reads of `names` in examples/ (not tests), for described variables no package reads. */
function scanExamples(names) {
  const found = new Map();
  if (names.size === 0) return found;
  const files = [];
  walk(path.join(REPO_ROOT, "examples"), files);
  const wantedHere = (name) => names.has(name);
  for (const absolute of files.sort()) {
    const relative = repoRelative(absolute);
    if (!/\.(?:mjs|cjs|js|ts)$/.test(relative) || /\.test\.[cm]?[jt]s$/.test(relative)) continue;
    for (const hit of scanText(readFileSync(absolute, "utf8"), wantedHere)) {
      if (hit.kind !== "read") continue;
      if (!found.has(hit.name)) found.set(hit.name, []);
      found.get(hit.name).push({ file: relative, line: hit.line, package: "examples" });
    }
  }
  return found;
}

function sitesCell(sites) {
  const byFile = new Map();
  for (const site of sites) if (!byFile.has(site.file)) byFile.set(site.file, site);
  const firstPerFile = [...byFile.values()];
  const picked = [...firstPerFile, ...sites.filter((site) => !firstPerFile.includes(site))].slice(0, MAX_SITES);
  const more = sites.length - picked.length;
  const cited = picked.map((site) => inlineCode(`${site.file}:${site.line}`)).join(", ");
  return more > 0 ? `${cited} (+${more} more)` : cited;
}

function sitesCellLimited(sites, limit) {
  const byFile = new Map();
  for (const site of sites) if (!byFile.has(site.file)) byFile.set(site.file, site);
  const firstPerFile = [...byFile.values()];
  const picked = [...firstPerFile, ...sites.filter((site) => !firstPerFile.includes(site))].slice(0, limit);
  const more = sites.length - picked.length;
  const cited = picked.map((site) => inlineCode(`${site.file}:${site.line}`)).join(", ");
  return more > 0 ? `${cited} (+${more} more)` : cited;
}

/** Reads first; naming sites fill whatever room is left under MAX_SITES, labelled as such. */
function evidenceCell(row) {
  if (row.reads.length === 0) return `named only: ${sitesCell(row.named)}`;
  const cell = sitesCell(row.reads);
  const room = MAX_SITES - Math.min(row.reads.length, MAX_SITES);
  if (row.named.length === 0 || room === 0) return cell;
  return `${cell}; named at ${sitesCellLimited(row.named, room)}`;
}

function renderTable(rows, { withDescription }) {
  const header = withDescription
    ? ["| Variable | Description | Read at | Package |", "| --- | --- | --- | --- |"]
    : ["| Variable | Read at | Package |", "| --- | --- | --- |"];
  const body = rows.map((row) => {
    const packages = [...new Set([...row.reads, ...row.named].map((site) => site.package))].sort();
    const cells = [inlineCode(row.name), ...(withDescription ? [row.description] : []), evidenceCell(row), packages.map((name) => inlineCode(name)).join(", ")];
    return `| ${cells.map((cell) => tableCell(cell)).join(" | ")} |`;
  });
  return [...header, ...body].join("\n");
}

function renderPage({ groups, groupNotes, documented, undocumented, missing, totals, describedPrefixes }) {
  const out = [];
  out.push("# Environment variables", "");
  out.push(generatedBanner(SCRIPT, `Descriptions live in \`scripts/docs/${DESCRIPTIONS_FILE}\`; every hit is in \`scripts/docs/env-reference.hits.json\`.`), "");
  out.push(
    `The package scan finds names that start with \`OMEGA_\`, \`OTEL_\`, \`GOOGLE_\`, \`TELEGRAM_\` or \`ROS_\`, or end in \`_API_KEY\`${describedPrefixes.length > 0 ? `, plus the ${describedPrefixes.map(inlineCode).join(", ")} names described here` : ""}. It covers \`packages/*/src/**/*.ts\` except tests (\`*.test.ts\`), the terminal UI (\`packages/cli/src/chat/tui/\`), unpublished internal packages and the generated models.dev catalog snapshot (\`${MODELS_DEV_SNAPSHOT}\`). See [models.dev providers](../integrations/models/models-dev.md) for each catalog provider's key and URL variables. The scan also covers the \`OMEGA_HARBOR_*\` route switches in \`${HARBOR_ENTRY}\`.`,
    "",
    `The scan found ${totals.variables} variables: ${totals.documented} with a description here and ${totals.undocumented} without one.${totals.exampleOnly > 0 ? ` ${totals.exampleOnly} more described variables are read only by examples under \`examples/\`; their rows cite those reads and name \`examples\` as the package.` : ""}`,
    ""
  );
  out.push(
    `**Read at** cites the lines that read the variable, at most ${MAX_SITES}, one per file first. A read is \`process.env.X\`, \`env.X\`, \`env["X"]\`, a destructured \`process.env\`, \`hostVariable("X")\` (which reads a host variable only when the environment holds it), or \`env[ALIAS]\` or \`hostVariable(ALIAS)\` where \`ALIAS\` is a constant set to \`"X"\` in the same file. Some variables are only ever **named**: a lookup table holds the name as a string (for example \`apiKeyEnv: "OPENAI_API_KEY"\`) and generic code reads \`env[entry.apiKeyEnv]\`. For those, the column says "named only" and cites where the name appears.`,
    ""
  );
  out.push(
    `The **${UNDOCUMENTED}** section lists every variable the scan found that has no description yet. That keeps the gaps visible. To document one, add it to \`scripts/docs/${DESCRIPTIONS_FILE}\` and run \`node scripts/docs/generate-env-reference.mjs\`.`,
    ""
  );
  for (const group of groups) {
    const rows = documented.filter((row) => row.group === group);
    if (rows.length === 0) continue;
    out.push(`## ${group}`, "");
    if (groupNotes[group]) out.push(groupNotes[group], "");
    out.push(renderTable(rows, { withDescription: true }), "");
  }
  if (undocumented.length > 0) {
    out.push(`## ${UNDOCUMENTED}`, "");
    out.push(`${undocumented.length} variables the scan found without a description.`, "");
    out.push(renderTable(undocumented, { withDescription: false }), "");
  }
  if (missing.length > 0) {
    out.push("## Described but not found", "");
    out.push(
      `\`scripts/docs/${DESCRIPTIONS_FILE}\` describes these variables, but the scan found no reads or naming sites. The variables may be read outside the scan's scope or may have been removed.`,
      ""
    );
    out.push("| Variable | Group | Description |", "| --- | --- | --- |");
    for (const row of missing) out.push(`| ${inlineCode(row.name)} | ${tableCell(row.group)} | ${tableCell(row.description)} |`);
    out.push("");
  }
  return `${out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "")}\n`;
}

function main() {
  const options = parseGeneratorArgs(process.argv.slice(2));
  const data = readDataFile(DESCRIPTIONS_FILE);
  const descriptions = data.variables ?? {};
  const notEnv = new Set(data.notEnv ?? []);
  const groups = [...(data.groups ?? [])];
  for (const entry of Object.values(descriptions)) if (!groups.includes(entry.group)) groups.push(entry.group);
  // A name ending in "_" is a prefix (`startsWith("OMEGA_TB_")`), never a variable.
  const wanted = (name) => !notEnv.has(name) && !name.endsWith("_") && (NAME_PATTERN.test(name) || Object.hasOwn(descriptions, name));

  const packages = packageNames();
  const files = [];
  walk(PACKAGES_DIR, files);
  const scanned = [...files.map(repoRelative), HARBOR_ENTRY].filter(isScannedFile).sort();

  const byName = new Map();
  for (const relative of scanned) {
    const isHarbor = relative === HARBOR_ENTRY;
    const pkg = isHarbor ? path.posix.dirname(HARBOR_ENTRY) : packages.get(relative.split("/")[1]) ?? relative.split("/")[1];
    const wantedHere = isHarbor ? (name) => name.startsWith("OMEGA_HARBOR_") && wanted(name) : wanted;
    for (const hit of scanText(readFileSync(path.join(REPO_ROOT, relative), "utf8"), wantedHere)) {
      if (!byName.has(hit.name)) byName.set(hit.name, { reads: [], named: [], literals: [] });
      const site = { file: relative, line: hit.line, package: pkg };
      byName.get(hit.name)[hit.kind === "read" ? "reads" : hit.kind === "named" ? "named" : "literals"].push(site);
    }
  }
  // A name seen only as a plain string literal (an error code, an event prefix, an export name) is not
  // shown as a variable; it is listed in the hits JSON for review.
  const literalOnly = [...byName.entries()]
    .filter(([name, entry]) => entry.reads.length === 0 && entry.named.length === 0 && !Object.hasOwn(descriptions, name))
    .map(([name, entry]) => ({ name, sites: entry.literals.map((site) => `${site.file}:${site.line}`) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const { name } of literalOnly) byName.delete(name);
  const names = [...byName.keys()].sort();
  const rows = names.map((name) => ({
    name,
    ...byName.get(name),
    group: descriptions[name]?.group ?? UNDOCUMENTED,
    description: descriptions[name]?.description ?? ""
  }));
  const documented = rows.filter((row) => descriptions[row.name]);
  const undocumented = rows.filter((row) => !descriptions[row.name]);
  // A described variable the source scan cannot see may still be read by an example (the multinode
  // node, the knowledge example). Those reads are cited with `examples` as the package.
  const notInSources = Object.keys(descriptions).filter((name) => !byName.has(name));
  const exampleReads = scanExamples(new Set(notInSources));
  const exampleRows = notInSources
    .filter((name) => exampleReads.has(name))
    .map((name) => ({ name, reads: exampleReads.get(name), named: [], literals: [], group: descriptions[name].group, description: descriptions[name].description, exampleOnly: true }));
  documented.push(...exampleRows);
  // Within a group, rows follow the order of the descriptions file, which keeps related variables
  // (a vendor's key and its model) together.
  const fileOrder = new Map(Object.keys(descriptions).map((name, index) => [name, index]));
  documented.sort((a, b) => fileOrder.get(a.name) - fileOrder.get(b.name));
  const missing = notInSources
    .filter((name) => !exampleReads.has(name))
    .map((name) => ({ name, group: descriptions[name].group, description: descriptions[name].description }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const totals = { variables: rows.length, documented: documented.length - exampleRows.length, undocumented: undocumented.length, exampleOnly: exampleRows.length };

  const hits = {
    generator: `scripts/docs/${SCRIPT}`,
    scope: `packages/*/src/**/*.ts, excluding *.test.ts, packages/cli/src/chat/tui/**, the internal packages (scripts/lib/internal-packages.mjs) and ${MODELS_DEV_SNAPSHOT}; OMEGA_HARBOR_* in ${HARBOR_ENTRY}`,
    counts: {
      filesScanned: scanned.length,
      variables: rows.length,
      documented: totals.documented,
      undocumented: undocumented.length,
      namedOnly: rows.filter((row) => row.reads.length === 0).length,
      describedButNotFound: missing.length,
      readOnlyByExamples: exampleRows.length,
      literalOnlyNotShown: literalOnly.length,
      readSites: rows.reduce((sum, row) => sum + row.reads.length, 0),
      namedSites: rows.reduce((sum, row) => sum + row.named.length, 0)
    },
    describedButNotFound: missing.map((row) => row.name),
    readOnlyByExamples: Object.fromEntries(exampleRows.map((row) => [row.name, row.reads.map((site) => `${site.file}:${site.line}`)])),
    literalOnlyNotShown: Object.fromEntries(literalOnly.map((entry) => [entry.name, entry.sites])),
    variables: Object.fromEntries(
      rows.map((row) => [
        row.name,
        {
          group: row.group,
          documented: Boolean(descriptions[row.name]),
          packages: [...new Set([...row.reads, ...row.named].map((site) => site.package))].sort(),
          reads: row.reads.map((site) => `${site.file}:${site.line}`),
          named: row.named.map((site) => `${site.file}:${site.line}`),
          literals: row.literals.map((site) => `${site.file}:${site.line}`)
        }
      ])
    )
  };

  // Described names outside NAME_PATTERN (AWS_*, AZURE_*, WATSONX_*, AICORE_*) are scanned too; the intro names their prefixes.
  const describedPrefixes = [...new Set(Object.keys(descriptions).filter((name) => !NAME_PATTERN.test(name)).map((name) => `${name.split("_")[0]}_*`))].sort();
  const page = renderPage({ groups, groupNotes: data.groupNotes ?? {}, documented, undocumented, missing, totals, describedPrefixes });
  const outputs = [writeOutput(PAGE, page, options), writeOutput(HITS, stableJson(hits), options)];
  finishOutputs(
    SCRIPT,
    outputs,
    options,
    `${rows.length} variables in ${scanned.length} files: ${totals.documented} documented, ${undocumented.length} undocumented, ${hits.counts.namedOnly} named-only, ${exampleRows.length} read only by examples, ${missing.length} described but not found`
  );
}

if (process.argv[1]?.endsWith(SCRIPT)) main();
