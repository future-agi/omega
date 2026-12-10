/**
 * @module gates/_identifier-universe
 *
 * Every name a prose identifier can resolve to (the `prose-identifiers` gate, A4.10, packet G5),
 * built once per checked tree from what the tree itself says is current:
 *
 *   exports      value exports of @omega/sdk and every @omega/core entry point
 *                (scripts/docs/sdk-reference.exports.json, kept current by docs:generated-check).
 *   identifiers  every identifier, and every identifier-like word inside a string literal (event
 *                names, literal union members, metric ids), in the repository's code: package
 *                sources (`packages/<pkg>/src/**`, tests and .d.ts skipped), examples/**, scripts/**,
 *                the site builder and the benchmark runner under bench/.
 *                Read with the TypeScript scanner, so comments do not count. This is where exported
 *                types, option fields, methods and event names live: a renamed or removed API leaves
 *                the code, and prose that still names it fails.
 *   fields       option type names and fields from scripts/docs/options-types.json.
 *   env          environment variables: scripts/docs/env-reference.hits.json (read by packages or
 *                examples), plus any `OMEGA_*` name in the text of that code (tests included: a
 *                live test's switch is a variable a page may tell you to set).
 *   flags        `--flags` in the text of that code (comments included: a command's usage comment
 *                names its flags), of package.json and the CI workflows, and of the CLI reference.
 *   families     CLI families and aliases the CLI reference page documents (check-public-docs'
 *                DEFAULT_CLI_DOC, read with its own parser), else scripts/docs/cli-reference.report.json.
 *                `help` is always a family.
 *   packages     `@omega/<name>` → its export subpaths, from packages/<dir>/package.json.
 *
 * Also `codeNames(root, file)`: the names one code or JSON file declares or uses, for identifiers
 * a page explains from its own included example. A helper, not a gate.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { DEFAULT_CLI_DOC, parseDocFamilies } from "../../check-public-docs.mjs";
import { loadTypescript } from "./_load-typescript.mjs";

export const EXPORTS_FILE = "scripts/docs/sdk-reference.exports.json";

export const FLAG_TEXT = /(?<![\w-])--[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*/g;
export const OMEGA_NAME = /\bOMEGA_[A-Z0-9_]*[A-Z0-9]\b/g;
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
const TEXT_FILE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|sh|json|ya?ml|toml)$/;
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage"]);

function walk(root, relative, keep, out = []) {
  let entries;
  try {
    entries = readdirSync(path.join(root, relative), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") && relative !== "") continue;
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(root, child, keep, out);
    } else if (entry.isFile() && keep(child)) out.push(child);
  }
  return out;
}

const readJson = (root, file) => {
  try {
    return JSON.parse(readFileSync(path.join(root, file), "utf8"));
  } catch {
    return null;
  }
};

/**
 * Value exports of @omega/sdk and every @omega/core entry point, or null when the tree has no
 * export list. (The same reading as gates/diagram-ids.mjs; kept here so these gates do not load
 * the site's diagram renderer.)
 */
export function valueExports(root) {
  const data = readJson(root, EXPORTS_FILE);
  if (!data) return null;
  const names = new Set();
  for (const entry of data.sdk ?? []) if (entry?.name) names.add(entry.name);
  for (const entry of data.core ?? []) for (const name of entry?.values ?? []) names.add(name);
  return names;
}

/**
 * Identifiers, and the words, flags and OMEGA_* names inside string literals, of one source text,
 * read with the TypeScript scanner. Template literals and regular expressions are re-scanned the way
 * the parser would, so their contents are not read as code.
 */
export function scanSource(ts, text, out = { identifiers: new Set(), flags: new Set(), omega: new Set() }) {
  const K = ts.SyntaxKind;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const templates = [];
  let depth = 0;
  let previous = K.Unknown;
  const endsExpression = new Set([K.Identifier, K.PrivateIdentifier, K.NumericLiteral, K.BigIntLiteral, K.StringLiteral, K.CloseParenToken, K.CloseBracketToken, K.CloseBraceToken, K.ThisKeyword, K.SuperKeyword, K.TrueKeyword, K.FalseKeyword, K.NullKeyword, K.PlusPlusToken, K.MinusMinusToken, K.NoSubstitutionTemplateLiteral, K.TemplateTail, K.RegularExpressionLiteral]);
  const strings = (value) => {
    for (const match of value.matchAll(/[A-Za-z_$][\w$]*/g)) out.identifiers.add(match[0]);
    for (const match of value.matchAll(FLAG_TEXT)) out.flags.add(match[0]);
    for (const match of value.matchAll(OMEGA_NAME)) out.omega.add(match[0]);
  };
  for (let kind = scanner.scan(); kind !== K.EndOfFileToken; kind = scanner.scan()) {
    if (kind === K.OpenBraceToken) depth += 1;
    else if (kind === K.CloseBraceToken) {
      if (templates.length > 0 && templates.at(-1) === depth) {
        kind = scanner.reScanTemplateToken(false);
        strings(scanner.getTokenValue());
        if (kind === K.TemplateTail) templates.pop();
        previous = kind;
        continue;
      }
      depth -= 1;
    } else if ((kind === K.SlashToken || kind === K.SlashEqualsToken) && !endsExpression.has(previous)) {
      kind = scanner.reScanSlashToken();
    }
    if (kind === K.TemplateHead) templates.push(depth);
    if (kind === K.Identifier || kind === K.PrivateIdentifier) out.identifiers.add(scanner.getTokenValue().replace(/^#/, ""));
    else if (kind === K.StringLiteral || kind === K.NoSubstitutionTemplateLiteral || kind === K.TemplateHead) strings(scanner.getTokenValue());
    previous = kind;
  }
  return out;
}

const fileNames = new Map();

/**
 * Names one file declares or uses: identifiers (code), `"keys"` (JSON), and flags and OMEGA_*
 * names in its strings. Cached per absolute path. Null when the file cannot be read.
 */
export function codeNames(root, file) {
  const absolute = path.join(root, file);
  if (fileNames.has(absolute)) return fileNames.get(absolute);
  let names = null;
  try {
    if (statSync(absolute).isFile()) {
      const text = readFileSync(absolute, "utf8");
      const ts = loadTypescript();
      names = { identifiers: new Set(), flags: new Set(), omega: new Set() };
      if (SOURCE_FILE.test(file) && ts) scanSource(ts, text, names);
      else {
        for (const match of text.matchAll(/[A-Za-z_$][\w$]*/g)) names.identifiers.add(match[0]);
        for (const match of text.matchAll(FLAG_TEXT)) names.flags.add(match[0]);
        for (const match of text.matchAll(OMEGA_NAME)) names.omega.add(match[0]);
      }
    }
  } catch {
    names = null;
  }
  fileNames.set(absolute, names);
  return names;
}

/** Code the universe reads: `[directory, keep(file)]`. Package tests are not API; example tests are docs code. */
const CODE_ROOTS = [
  ["examples", (file) => TEXT_FILE.test(file) || file.endsWith(".py")],
  ["scripts", (file) => TEXT_FILE.test(file)],
  ["docs/public-docs/site", (file) => TEXT_FILE.test(file)],
  ["sdks", (file) => file.endsWith(".py") || TEXT_FILE.test(file)],
  ["bench", (file) => file.endsWith(".py") || TEXT_FILE.test(file)],
  [".github/workflows", (file) => /\.ya?ml$/.test(file)]
];

/** Flags and OMEGA_* names anywhere in a text (comments included: a CLI's usage comment names its flags). */
function textNames(text, out) {
  for (const match of text.matchAll(FLAG_TEXT)) out.flags.add(match[0]);
  for (const match of text.matchAll(OMEGA_NAME)) out.omega.add(match[0]);
}

function readCode(root, file, ts, out, { identifiers = true } = {}) {
  const text = readFileSync(path.join(root, file), "utf8");
  textNames(text, out);
  if (!identifiers) return;
  if (SOURCE_FILE.test(file) && ts) scanSource(ts, text, out);
  else if (file.endsWith(".py")) for (const match of text.matchAll(/[A-Za-z_][\w]*/g)) out.identifiers.add(match[0]);
}

/** Identifiers, flags and OMEGA_* names of the repository's code (see the module comment). */
function repositoryCode(root, ts, notes) {
  const out = { identifiers: new Set(), flags: new Set(), omega: new Set() };
  if (!ts) notes.push("typescript could not be loaded: code identifiers are not read, so only exports, option fields, the page's own code and the allowlist resolve");
  let packages = [];
  try {
    packages = readdirSync(path.join(root, "packages"), { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    // no packages in this tree
  }
  for (const entry of packages) {
    for (const file of walk(root, `packages/${entry.name}/src`, (candidate) => SOURCE_FILE.test(candidate) && !candidate.endsWith(".d.ts"))) {
      readCode(root, file, ts, out, { identifiers: !/\.(?:test|spec)\.\w+$/.test(file) });
    }
  }
  for (const [directory, keep] of CODE_ROOTS) for (const file of walk(root, directory, keep)) readCode(root, file, ts, out);
  if (existsSync(path.join(root, "package.json"))) readCode(root, "package.json", ts, out, { identifiers: false });
  return out;
}

function cliNames(root, notes) {
  const pages = [DEFAULT_CLI_DOC, ...walk(root, "docs/public-docs/reference/cli", (file) => file.endsWith(".md"))].filter((file, index, all) => all.indexOf(file) === index && existsSync(path.join(root, file)));
  const flags = new Set();
  let families = null;
  for (const file of pages) {
    const text = readFileSync(path.join(root, file), "utf8");
    for (const match of text.matchAll(FLAG_TEXT)) flags.add(match[0]);
    const parsed = parseDocFamilies(text);
    if (parsed.families.size > 0) families = new Set([...(families ?? []), ...parsed.families.keys(), ...parsed.aliases]);
  }
  if (!families) {
    const report = readJson(root, "scripts/docs/cli-reference.report.json");
    if (Array.isArray(report?.families)) families = new Set(report.families.map((entry) => entry.family).filter(Boolean));
  }
  if (families) families.add("help");
  else notes.push(`no CLI reference (${DEFAULT_CLI_DOC} or scripts/docs/cli-reference.report.json): \`omega <family>\` is not checked`);
  return { flags, families };
}

function packageSpecs(root) {
  const out = new Map();
  let entries = [];
  try {
    entries = readdirSync(path.join(root, "packages"), { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return out;
  }
  for (const entry of entries) {
    const manifest = readJson(root, `packages/${entry.name}/package.json`);
    if (typeof manifest?.name !== "string") continue;
    const exportsMap = manifest.exports;
    const subpaths = new Set([""]);
    if (exportsMap && typeof exportsMap === "object" && !Array.isArray(exportsMap)) {
      for (const key of Object.keys(exportsMap)) if (key.startsWith(".")) subpaths.add(key.replace(/^\.\/?/, ""));
    }
    out.set(manifest.name, subpaths);
  }
  return out;
}

function optionNames(root) {
  const data = readJson(root, "scripts/docs/options-types.json");
  const out = new Set();
  for (const type of data?.types ?? []) {
    if (type?.name) out.add(type.name);
    for (const field of type?.fields ?? []) out.add(typeof field === "string" ? field : field?.name);
  }
  out.delete(undefined);
  return out;
}

function envNames(root) {
  const data = readJson(root, "scripts/docs/env-reference.hits.json");
  const out = new Set();
  for (const group of ["variables", "readOnlyByExamples", "literalOnlyNotShown"]) {
    const value = data?.[group];
    if (value && typeof value === "object") for (const name of Object.keys(value)) out.add(name);
  }
  return out;
}

const universes = new Map();

/** The universe for a tree (see the module comment), built once per root. */
export function identifierUniverse(root) {
  if (universes.has(root)) return universes.get(root);
  const notes = [];
  const exportsList = valueExports(root);
  if (!exportsList) notes.push(`${EXPORTS_FILE} is missing: identifiers resolve against package code, option fields, the page's own code and the allowlist`);
  const source = repositoryCode(root, loadTypescript(), notes);
  const cli = cliNames(root, notes);
  const flags = new Set([...source.flags, ...cli.flags]);
  const env = new Set([...envNames(root), ...source.omega]);
  const universe = {
    exports: exportsList ?? new Set(),
    identifiers: source.identifiers,
    fields: optionNames(root),
    env,
    flags,
    families: cli.families,
    packages: packageSpecs(root),
    notes
  };
  universes.set(root, universe);
  return universe;
}
