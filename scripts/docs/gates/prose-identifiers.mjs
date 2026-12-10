/**
 * @module gates/prose-identifiers
 *
 * Every API name a page mentions in prose is a name the code still has (A4.10 `prose-identifiers`,
 * packet G5; closes QA-02 and AR-05). Each inline-code span in reader-visible prose that looks like
 * an identifier must resolve:
 *
 *   unknown-identifier  a camelCase or PascalCase name (`runAgent`, `RunAgentOptions`, `app.session()`:
 *                       each camelCase segment of a dotted chain; a trailing `()`, `(args)` or `(` is the call).
 *                       Resolves to an export, an identifier in package code, an option type or field,
 *                       a name in a file the page includes, links to on that line, or is backed by.
 *   unknown-flag        a token starting with `--` (each flag in it), or a flag in `omega <family> ...`.
 *   unknown-env         an `OMEGA_*` name (`OMEGA_X`, `$OMEGA_X`, `OMEGA_X=1`, `process.env.OMEGA_X`;
 *                       `OMEGA_LIVE_*` matches any name with that prefix).
 *   unknown-family      `omega <family>`: a CLI family or alias from the CLI reference.
 *   unknown-package     `@omega/<pkg>[/<subpath>]`: a workspace package and an export subpath of it
 *                       (`*` in the subpath matches any).
 * _identifier-universe.mjs documents where each kind of name comes from. Lower-case words, snake_case
 * tool names, file names and code expressions are not identifier-like and are not checked.
 *
 * Exempt: code fences, HTML comments, link destinations and YAML front matter (not prose); generated
 * pages; ADRs (a record of a past decision names the API of its day); `<!-- tab: Before … -->`
 * panels. On migration pages and migration skills (`skills/omega-migrate-*`), the other framework's
 * names are declared foreign by the first ("theirs") column of the `## Concept map` table, the
 * `<!-- prompt: -->` search list and a "Find what to port" section; a name declared there passes
 * anywhere on that page.
 * A name that is correct but cannot resolve here (a Node.js global, another tool's flag) goes in
 * `identifier-allowlist.json` with its reason, globally or for one page.
 *
 * Severity: warnings; `--release` fails on them (A4 rule 8). Nothing goes into baseline.json.
 */

import { readGateJson } from "./_gate-data.mjs";
import { codeNames, FLAG_TEXT, identifierUniverse } from "./_identifier-universe.mjs";
import { backedBy, beforePanels, conceptMapTheirs, frontMatterEnd, includeTargets, isDecisionRecord, isMigration, linkedCodeFiles, searchListLines } from "./_page-includes.mjs";
import { proseLines, stripLinkTargets } from "./_page.mjs";

export const ALLOWLIST_FILE = "identifier-allowlist.json";
const WARN = { severity: "warning" };
const IDENT_CHAIN = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*$/;
const OMEGA_ENV = /^OMEGA_[A-Z0-9_]*\*?$/;

/**
 * camelCase (`runAgent`, `isTTY`) or PascalCase with at least two humps (`RunAgentOptions`). A name
 * with no lower-case letter (`MAX_TOKENS`, `_POOL`) is a constant or a fragment, not checked here.
 */
export function isCamel(name) {
  return /^[a-z_$]*[a-z][a-z0-9_$]*[A-Z]/.test(name) || /^[A-Z][a-z0-9]*[a-z][a-z0-9]*[A-Z]/.test(name);
}

/** The names an inline-code token asks the gate to resolve: `[{ kind, name }]`. */
export function candidates(raw) {
  let token = raw.trim().replace(/^\$\s+/, "");
  const out = [];
  const command = /^omega\s+([a-z][a-z0-9-]*)(.*)$/s.exec(token);
  if (command) {
    out.push({ kind: "family", name: command[1] });
    for (const flag of command[2].matchAll(FLAG_TEXT)) out.push({ kind: "flag", name: flag[0] });
    return out;
  }
  if (token.startsWith("--")) {
    for (const flag of token.matchAll(FLAG_TEXT)) out.push({ kind: "flag", name: flag[0] });
    return out;
  }
  const pkg = /^@omega\/([a-z0-9][a-z0-9-]*)((?:\/[\w.*-]+)*)\/?$/.exec(token);
  if (pkg) return [{ kind: "package", name: `@omega/${pkg[1]}${pkg[2]}`, pkg: `@omega/${pkg[1]}`, subpath: pkg[2].replace(/^\//, "") }];
  token = token
    .replace(/^(?:new|await)\s+/, "")
    .replace(/^\$(?=OMEGA_)/, "")
    .replace(/^(OMEGA_[A-Z0-9_]*)=.*$/s, "$1")
    .replace(/\((?:[^()]|\([^()]*\))*\)$|\($/, "")
    .replace(/<[^<>]*>$/, "");
  if (OMEGA_ENV.test(token)) return [{ kind: "env", name: token }];
  if (!IDENT_CHAIN.test(token)) return out;
  for (const segment of token.split(/\??\./)) {
    if (OMEGA_ENV.test(segment)) out.push({ kind: "env", name: segment });
    else if (isCamel(segment)) out.push({ kind: "identifier", name: segment });
  }
  return out;
}

const keyOf = (candidate) => (candidate.kind === "family" ? `omega ${candidate.name}` : candidate.name);

function globMatch(pattern, value) {
  return new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(value);
}

/** Whether `candidate` resolves in `universe`, given the names `local` of the page's own code. */
export function resolves(candidate, universe, local) {
  const { kind, name } = candidate;
  if (kind === "identifier") return universe.exports.has(name) || universe.identifiers.has(name) || universe.fields.has(name) || local.identifiers.has(name);
  if (kind === "flag") return universe.flags.has(name) || local.flags.has(name);
  if (kind === "family") return universe.families === null || universe.families.has(name);
  if (kind === "package") {
    const subpaths = universe.packages.get(candidate.pkg);
    if (!subpaths) return false;
    return candidate.subpath.includes("*") ? [...subpaths].some((subpath) => globMatch(candidate.subpath, subpath)) : subpaths.has(candidate.subpath);
  }
  const known = (value) => universe.env.has(value) || universe.identifiers.has(value) || universe.exports.has(value) || local.omega.has(value) || local.identifiers.has(value);
  if (name.endsWith("*")) {
    const prefix = name.slice(0, -1);
    return [...universe.env, ...local.omega].some((value) => value.startsWith(prefix));
  }
  return known(name);
}

const MESSAGES = {
  identifier: (name) => `\`${name}\` names no export, package identifier, option field or name in this page's own code; fix the name, or put it in a code fence if it is not an API name`,
  flag: (name) => `\`${name}\` is not a flag of the CLI or of any script, example or package in this repository`,
  env: (name) => `\`${name}\` is not an environment variable or name the code reads (scripts/docs/env-reference.hits.json, package code, examples)`,
  family: (name) => `\`omega ${name}\` is not a CLI family or alias in the CLI reference`,
  package: (name) => `\`${name}\` is not a workspace package or one of its export subpaths (packages/*/package.json \`exports\`)`
};

function localNames(context, page) {
  const out = { identifiers: new Set(), flags: new Set(), omega: new Set() };
  const files = [...includeTargets(page).map((target) => target.path), backedBy(page)].filter(Boolean);
  for (const file of files) {
    const names = codeNames(context.root, file);
    if (!names) continue;
    for (const [kind, set] of Object.entries(names)) for (const name of set) out[kind].add(name);
  }
  return out;
}

/**
 * On a migration page or skill, the other framework's names: inline code in the Before panels, in
 * the first ("theirs") column of the concept map, in the `<!-- prompt: -->` and in the "Find what to
 * port" list. The page may name them anywhere, as those places already declare them foreign.
 */
function foreignNames(page, before, theirs, searchList) {
  const out = new Set();
  const take = (text) => {
    for (const match of text.matchAll(/(`+)(.+?)\1(?!`)/g)) {
      out.add(match[2].trim());
      for (const candidate of candidates(match[2])) out.add(keyOf(candidate));
    }
  };
  page.lines.forEach((line, index) => {
    if (before[index] && !page.scan.inFence[index]) take(line);
    const column = theirs.get(index);
    if (column) take(line.slice(column[0], column[1]));
    if (searchList.has(index) || (isMigration(page) && /^\s*<!--\s*prompt:/.test(line))) take(line);
  });
  return out;
}

function lineNames(context, page, line, base) {
  const files = linkedCodeFiles(page, line);
  if (files.length === 0) return base;
  const out = { identifiers: new Set(base.identifiers), flags: new Set(base.flags), omega: new Set(base.omega) };
  for (const file of files) {
    const names = codeNames(context.root, file);
    if (!names) continue;
    for (const [kind, set] of Object.entries(names)) for (const name of set) out[kind].add(name);
  }
  return out;
}

export const gate = {
  name: "prose-identifiers",
  description: "identifiers, flags, env vars, CLI families and @omega/ packages named in prose exist in the current code",
  check(context, report) {
    const allow = readGateJson(context.root, ALLOWLIST_FILE);
    if (allow.error) {
      report(allow.file, 0, "allowlist-unreadable", allow.error, { key: ALLOWLIST_FILE });
      return;
    }
    const global = new Set(Object.keys(allow.data?.identifiers ?? {}));
    const byPage = allow.data?.pages ?? {};
    const pages = context.pages.filter((page) => !page.generated && !isDecisionRecord(page));
    if (pages.length === 0) return;
    const universe = identifierUniverse(context.root);
    for (const note of universe.notes) context.note?.(`prose-identifiers: ${note}`);
    for (const page of pages) {
      const before = beforePanels(page);
      const theirs = conceptMapTheirs(page);
      const allowed = new Set([...global, ...Object.keys(byPage[page.file] ?? {}), ...foreignNames(page, before, theirs, searchListLines(page))]);
      const local = localNames(context, page);
      const header = frontMatterEnd(page);
      proseLines(page).forEach((line, index) => {
        if (line === null || before[index] || index <= header) return;
        let visible = stripLinkTargets(line);
        const column = theirs.get(index);
        if (column) visible = visible.slice(0, column[0]) + " ".repeat(column[1] - column[0]) + visible.slice(column[1]);
        let names = null;
        for (const match of visible.matchAll(/(`+)(.+?)\1(?!`)/g)) {
          for (const candidate of candidates(match[2])) {
            const key = keyOf(candidate);
            if (allowed.has(key) || allowed.has(match[2].trim())) continue;
            names ??= lineNames(context, page, line, local);
            if (resolves(candidate, universe, names)) continue;
            report(page.file, index, `unknown-${candidate.kind}`, MESSAGES[candidate.kind](candidate.name), { key, ...WARN });
          }
        }
      });
    }
  }
};
