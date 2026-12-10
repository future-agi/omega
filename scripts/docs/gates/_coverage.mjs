/**
 * @module gates/_coverage
 *
 * Which files CI executes, derived from the runners themselves rather than from a hand list, for
 * the include-tested gate (an included file must be run by CI) and page-meta (`backed-by=` must
 * name something CI runs).
 *
 * 1. Wired scripts: every `pnpm <script>` / `pnpm run <script>` in a `run:` line of
 *    `.github/workflows/*.yml`, plus every script those scripts call the same way, transitively.
 *    A package.json script that no workflow reaches covers nothing.
 * 2. Entry files, per wired script, read from its command:
 *      `node [flags] --test <glob> ...`  every file the globs match;
 *      `node [flags] <file>`             that file;
 *      `pnpm --filter @omega/core exec vitest run <src test paths>`  the named core suites.
 *    Runners that discover their own work get an adapter that applies the runner's own rule:
 *      examples/cookbook/run-all.mjs            each `<nn>-<slug>/index.test.mjs`, and `_shared/*.test.mjs`;
 *      docs/developer-guide/examples/run-all.mjs every `*.mjs` beside it except itself and `*.test.mjs`;
 *      the `docs:snippets` script               every `examples/docs/**\/*.test.ts` (spec 5.4).
 * 3. Reach: from the entry files, follow relative imports and every string literal that names an
 *    existing file (`join(HERE, "omega.agent.json")`, `new URL("../.dockerignore", ...)`), with
 *    comments stripped, through JavaScript and TypeScript files. A file is covered when it is an
 *    entry or is reached. `packages/*\/src`, `packages/*\/dist` and `node_modules` are not walked.
 *
 * KNOWN GAPS: reaching a file means a test names it, not that the test asserts on it; a path built
 * from pieces (`join(dir, name + ".json")`) is not seen, so such a file reads as uncovered.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const SCRIPT_CODE = /\.(?:mjs|cjs|js|ts|mts|cts|tsx)$/;
const SKIP_WALK = /^(?:node_modules\/|.*\/node_modules\/|packages\/[^/]+\/(?:src|dist)\/)/;
const COOKBOOK_FOLDER = /^\d{2}-[a-z0-9-]+$/;

function read(root, relative) {
  try {
    return readFileSync(path.join(root, relative), "utf8");
  } catch {
    return null;
  }
}

function isFile(root, relative) {
  try {
    return statSync(path.join(root, relative)).isFile();
  } catch {
    return false;
  }
}

function list(root, relative) {
  try {
    return readdirSync(path.join(root, relative), { withFileTypes: true });
  } catch {
    return [];
  }
}

/** A glob (`*` in a segment, `**` across) as a RegExp over repo-relative paths. */
export function globRegExp(glob) {
  const source = glob
    .split(/(\*\*\/?|\*)/)
    .map((part) => (part.startsWith("**") ? "(?:.*/)?" : part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${source}$`);
}

/** Repo files matching a glob, walking only below its fixed prefix. */
export function expandGlob(root, glob) {
  const clean = glob.replace(/^\.\//, "");
  if (!/[*?]/.test(clean)) return isFile(root, clean) ? [clean] : [];
  const fixed = clean.split("/");
  const base = [];
  while (fixed.length > 1 && !/[*?]/.test(fixed[0])) base.push(fixed.shift());
  const pattern = globRegExp(clean);
  const out = [];
  const walk = (relative) => {
    for (const entry of list(root, relative)) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else if (pattern.test(child)) out.push(child);
    }
  };
  walk(base.join("/"));
  return out.sort();
}

/** Script names a workflow runs, closed over `pnpm <script>` calls inside scripts. */
export function wiredScripts(root) {
  let scripts = {};
  try {
    scripts = JSON.parse(read(root, "package.json") ?? "{}").scripts ?? {};
  } catch {
    scripts = {};
  }
  const calls = (text) => [...String(text).matchAll(/\bpnpm\s+(?:run\s+)?([\w:.-]+)/g)].map((match) => match[1]).filter((name) => Object.hasOwn(scripts, name));
  const wired = new Set();
  const queue = [];
  for (const entry of list(root, ".github/workflows")) {
    if (!/\.ya?ml$/.test(entry.name)) continue;
    const text = read(root, `.github/workflows/${entry.name}`) ?? "";
    for (const line of text.split("\n")) if (/\bpnpm\b/.test(line)) queue.push(...calls(line));
  }
  while (queue.length > 0) {
    const name = queue.shift();
    if (wired.has(name)) continue;
    wired.add(name);
    queue.push(...calls(scripts[name]));
  }
  return { scripts, wired };
}

/** Entry files of one script command (see the module comment). */
export function commandEntries(root, command) {
  const out = [];
  for (const segment of String(command).split(/&&|\|\||;/)) {
    const tokens = segment.trim().split(/\s+/).map((token) => token.replace(/^["']|["']$/g, ""));
    while (tokens.length > 0 && /^[A-Z_][A-Z0-9_]*=/.test(tokens[0])) tokens.shift();
    if (tokens.slice(0, 6).join(" ") === "pnpm --filter @omega/core exec vitest run") {
      const files = tokens.slice(6);
      if (files.every((file) => /^src\/(?:[\w-]+\/)*[\w.-]+\.test\.ts$/.test(file))) {
        for (const file of files) out.push(...expandGlob(root, `packages/core/${file}`));
      }
      continue;
    }
    if (tokens[0] !== "node") continue;
    const positional = [];
    let test = false;
    for (let index = 1; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token === "--test") test = true;
      else if (/^--(?:import|require|loader|test-reporter|test-name-pattern|conditions)$/.test(token) || token === "-r") index += 1;
      else if (!token.startsWith("-")) {
        positional.push(token);
        if (!test) break;
      }
    }
    for (const argument of test ? positional : positional.slice(0, 1)) out.push(...expandGlob(root, argument));
  }
  return out;
}

/** Files a self-discovering runner runs, by the runner's own rule. */
function adapterEntries(root, runner) {
  if (runner === "examples/cookbook/run-all.mjs") {
    const entries = list(root, "examples/cookbook");
    const folders = entries.filter((entry) => entry.isDirectory() && COOKBOOK_FOLDER.test(entry.name)).map((entry) => `examples/cookbook/${entry.name}/index.test.mjs`);
    const shared = list(root, "examples/cookbook/_shared").filter((entry) => entry.isFile() && entry.name.endsWith(".test.mjs")).map((entry) => `examples/cookbook/_shared/${entry.name}`);
    return [...folders.filter((file) => isFile(root, file)), ...shared];
  }
  if (runner === "docs/developer-guide/examples/run-all.mjs") {
    return list(root, "docs/developer-guide/examples")
      .filter((entry) => entry.isFile() && entry.name.endsWith(".mjs") && entry.name !== "run-all.mjs" && !entry.name.endsWith(".test.mjs"))
      .map((entry) => `docs/developer-guide/examples/${entry.name}`);
  }
  return [];
}

/** Relative paths a script names: import specifiers and path-like string literals, comments stripped. */
export function mentionedPaths(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
  const out = new Set();
  for (const match of code.matchAll(/(["'`])((?:(?!\1)[^\\\n])*)\1/g)) {
    let value = match[2];
    // A template literal names files in the directory before its first `${...}`.
    if (match[1] === "`" && value.includes("${")) value = value.slice(0, value.indexOf("${")).replace(/[^/]*$/, "");
    if (value.length === 0 || value.length > 200 || /\s|\$\{/.test(value)) continue;
    if (value.includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(value) || /^(?:Dockerfile|Makefile|Containerfile)$/.test(value)) out.add(value);
    else if (/^[\w.-]+$/.test(value)) out.add(`./${value}/`);
  }
  return [...out];
}

function isDirectory(root, relative) {
  try {
    return statSync(path.join(root, relative)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The file a mention names (`{ file }`), a directory below the mentioning file's own directory
 * (`{ dir }`: `join(HERE, "agent")` copied whole, `./agents/${id}.json`), or null. Only a directory
 * strictly below the file's own counts: `join(HERE, "..")` or a repo-relative "examples/cookbook"
 * in a test's arguments names nothing in particular.
 */
function resolveMention(root, fromFile, value) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("/")) return null;
  const directory = path.posix.dirname(fromFile);
  const bareWord = /^\.\/[\w.-]+\/$/.test(value);
  const local = path.posix.normalize(path.posix.join(directory, value)).replace(/\/+$/, "");
  const candidates = [local];
  if (!value.startsWith(".")) candidates.push(path.posix.normalize(value).replace(/\/+$/, ""));
  for (const candidate of candidates) {
    if (candidate.startsWith("..") || candidate === ".") continue;
    const variants = bareWord ? [] : [candidate];
    if (/\.js$/.test(candidate)) variants.push(candidate.replace(/\.js$/, ".ts"), candidate.replace(/\.js$/, ".mts"));
    if (!bareWord && !/\.[A-Za-z0-9]+$/.test(candidate)) variants.push(`${candidate}.mjs`, `${candidate}.js`, `${candidate}.ts`, `${candidate}/index.mjs`, `${candidate}/index.ts`);
    for (const variant of variants) if (isFile(root, variant)) return { file: variant };
  }
  const below = directory !== "." && local.startsWith(`${directory}/`);
  return below && isDirectory(root, local) ? { dir: local } : null;
}

/** Files below a directory (for a directory mention), capped. */
function filesBelow(root, relative, limit = 500) {
  const out = [];
  const walk = (directory) => {
    for (const entry of list(root, directory)) {
      if (out.length >= limit || entry.name === "node_modules") continue;
      const child = `${directory}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) out.push(child);
    }
  };
  walk(relative);
  return out;
}

/** Files reached from `entries` (see the module comment). */
export function reach(root, entries, limit = 20000) {
  const seen = new Set();
  const queue = [...entries];
  while (queue.length > 0 && seen.size < limit) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!SCRIPT_CODE.test(file) || SKIP_WALK.test(file)) continue;
    const source = read(root, file);
    if (source === null) continue;
    for (const value of mentionedPaths(source)) {
      const target = resolveMention(root, file, value);
      if (!target || SKIP_WALK.test(target.file ?? `${target.dir}/`)) continue;
      for (const found of target.file ? [target.file] : filesBelow(root, target.dir)) if (!seen.has(found)) queue.push(found);
    }
  }
  return seen;
}

/**
 * What CI runs: `{ wired, runners: [{ script, entries }], covers(file), coversPath(fileOrDir), summary }`.
 */
export function ciCoverage(root) {
  const { scripts, wired } = wiredScripts(root);
  const runners = [];
  for (const script of [...wired].sort()) {
    const entries = new Set();
    for (const entry of commandEntries(root, scripts[script])) {
      entries.add(entry);
      for (const extra of adapterEntries(root, entry)) entries.add(extra);
    }
    if (script === "docs:snippets") for (const file of expandGlob(root, "examples/docs/**/*.test.ts")) entries.add(file);
    if (entries.size > 0) runners.push({ script, entries: [...entries].sort() });
  }
  const reached = reach(root, runners.flatMap((runner) => runner.entries));
  const covers = (file) => reached.has(file);
  const coversPath = (relative) => {
    const clean = relative.replace(/\/+$/, "");
    if (reached.has(clean)) return true;
    for (const file of reached) if (file.startsWith(`${clean}/`)) return true;
    return false;
  };
  return {
    wired,
    runners,
    covers,
    coversPath,
    summary: `${runners.length} CI script(s) with entry files (${[...wired].length} wired), ${reached.size} file(s) reached`
  };
}
