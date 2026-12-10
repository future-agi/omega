#!/usr/bin/env node
/**
 * Rewrite the examples' imports of the shared test helpers to `@omega/core/testing`.
 *
 * The cookbook's `_shared/model.mjs` and `_shared/fixtures.mjs`, the docs' `_shared/replay-fetch.ts`,
 * `_shared/wire-builders.ts` and `_shared/no-network.ts`, and `how-to/multi-agent/hma1/routed-replay.ts`
 * moved to `@omega/core/testing` with their names unchanged. This codemod changes ONLY the module
 * specifier of one `import ... from`, `import type ... from` or `export ... from` statement: one statement
 * stays one statement, so no file gains or loses a line, and the 3,000+ `<!-- include: ...#Lx-Ly -->`
 * markers and `file:line` citations into example code stay valid. `pnpm docs:sync-snippets` then re-syncs
 * the fences that show a rewritten import. A file left with two statements from `@omega/core/testing` is
 * merged afterwards by `merge-testing-imports.mjs`, which also moves the include markers into it.
 *
 *   node scripts/codemods/examples-use-testing-api.mjs [--scope cookbook|docs|all] [--write] [--report out.json] [--citations] [--coverage]
 *
 * Without `--write` it is a dry run: it prints the plan and exits 1 when changes are pending (0 when
 * there are none), so it doubles as a check. Files it reads:
 *   cookbook  examples/cookbook/**\/*.mjs (not `_shared/`), and the fences of examples/cookbook/**\/README.md
 *   docs      examples/docs/**\/*.ts (not `_shared/` or `_fixtures/`; `_templates/` included), and the fences
 *             of the other examples/**\/README.md, docs/public-docs/**\/*.md and skills/**\/*.md
 *   all       both (the default)
 * A fence directly below an `<!-- include: -->` marker is skipped: `docs:sync-snippets` regenerates it.
 *
 * A source file's specifier is resolved against the file's directory and compared with the module paths
 * above; a fence's specifier is matched by its `_shared/<file>` (or `hma1/routed-replay.ts`) suffix. A
 * statement is rewritten only when every name it imports moved. Everything else is left on the module,
 * which keeps working as a re-export, and reported with its rule:
 *   L1 a name that did not move (`isMain`, `LIVE_KEY_ENV`, `loadFixture`, `VENDOR_ENDPOINTS`), a default or
 *      namespace import: splitting the statement would move lines
 *   L2 a replay-fetch import in a file that passes fixture NAMES (`withReplay("openai/tool-call", ...)`)
 *      or declares a `ReplayFixture | string` value: core takes fixture objects
 *   L3 a wire-builders import in a file that replays `azure:`, or every vendor (`Object.keys(MODELS)`,
 *      `MODEL_IDS`): core needs AZURE_OPENAI_ENDPOINT, which the docs module supplies
 *   L4 any `no-network.ts` import: one `NetworkBlockedError` class until that module re-exports core's
 *   L5 a side-effect-only import (`import "../_shared/no-network.ts"`)
 *   L6 a dynamic import or a path string (`new URL(".../_shared/model.mjs")`): not a static statement
 *   L7 the module's own test (`hma1/routed-replay.test.ts` imports `./routed-replay.ts`): it checks that
 *      the module re-exports core, so it must keep importing the module
 *
 * Self-checks (a failure throws and nothing is written): every file keeps its line count; every changed
 * line differs from the original only in the specifier; a second run over the result changes nothing.
 *
 * `--citations` lists every `file:line` citation and include marker in the scanned Markdown (plus the root
 * README.md) that points into one of the six modules, with the declarations the range covers and the line
 * range of each one's counterpart in packages/core/src/testing/*.ts (from its `/**` to the line before the
 * next top-level statement). `--coverage` lists, per page, the include markers and citations whose range
 * covers a line this run rewrites: the fences `docs:sync-snippets` will touch and the lock entries
 * `check-public-docs.mjs --update-lock` will re-record.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractCitations, proseLines, scanMarkdown, toLines } from "../check-public-docs.mjs";

export const TARGET = "@omega/core/testing";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CORE_TESTING_DIR = "packages/core/src/testing";

/** The modules whose names moved, repo-relative, and the names that moved. */
export const MODULES = Object.freeze([
  {
    id: "cookbook-model",
    file: "examples/cookbook/_shared/model.mjs",
    suffix: "_shared/model.mjs",
    core: "packages/core/src/testing.ts",
    moved: ["scriptedModel", "functionModel", "toolOutputs", "lastToolOutputs", "liveOrScripted", "withCallBudget", "isLive", "liveModelSpec", "liveModelName", "createLiveModel", "LIVE_ENV_VARS"]
  },
  { id: "cookbook-fixtures", file: "examples/cookbook/_shared/fixtures.mjs", suffix: "_shared/fixtures.mjs", core: "packages/core/src/testing/fake-openai-server.ts", moved: ["startFakeOpenAIServer"] },
  {
    id: "docs-replay-fetch",
    file: "examples/docs/_shared/replay-fetch.ts",
    suffix: "_shared/replay-fetch.ts",
    core: "packages/core/src/testing/replay-fetch.ts",
    moved: ["withReplay", "installReplayFetch", "viewRequest", "expectationProblems", "SseEvent", "ReplayExpectation", "ReplayResponse", "ReplayExchange", "ReplayFixture", "ModelRequestView", "RecordedRequest", "ReplayHandle"]
  },
  {
    id: "docs-wire-builders",
    file: "examples/docs/_shared/wire-builders.ts",
    suffix: "_shared/wire-builders.ts",
    core: "packages/core/src/testing/wire-replies.ts",
    moved: ["vendorEndpoint", "vendorReply", "replyExchange", "Wire", "ToolCallReply", "ReplyOptions"]
  },
  { id: "docs-no-network", file: "examples/docs/_shared/no-network.ts", suffix: "_shared/no-network.ts", core: "packages/core/src/testing/network-guard.ts", moved: [] },
  { id: "hma1-routed-replay", file: "examples/docs/how-to/multi-agent/hma1/routed-replay.ts", suffix: "hma1/routed-replay.ts", core: "packages/core/src/testing/routed-replay.ts", moved: ["withRoutedReplay", "lastUserText", "Responder", "ErrorReply"] }
]);

const SCOPES = ["cookbook", "docs", "all"];
const STATIC = /\b(import|export)(\s+type)?\s+(\{[^}]*\}|\*\s+as\s+[\w$]+|\*|[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[\w$]+))?)\s*from\s*(["'])([^"'\n]+)\4/g;
const SIDE_EFFECT = /\bimport\s*(["'])([^"'\n]+)\1/g;
const STRING = /(["'`])([^"'`\n]*?)\1/g;

// ---------------------------------------------------------------------------------------------
// Which files a scope reads
// ---------------------------------------------------------------------------------------------

function walk(root, relative, keep, out = []) {
  let entries;
  try {
    entries = readdirSync(path.join(root, relative), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(root, child, keep, out);
    else if (entry.isFile() && keep(child)) out.push(child);
  }
  return out;
}

const isModuleFile = (file) => MODULES.some((module) => module.file === file);

/** The source files and Markdown pages a scope rewrites, repo-relative and sorted. */
export function scopeFiles(root, scope = "all") {
  if (!SCOPES.includes(scope)) throw new Error(`--scope must be one of ${SCOPES.join(", ")}; got '${scope}'`);
  const cookbook = scope !== "docs";
  const docs = scope !== "cookbook";
  const sources = [
    ...(cookbook ? walk(root, "examples/cookbook", (file) => file.endsWith(".mjs") && !file.includes("/_shared/")) : []),
    ...(docs ? walk(root, "examples/docs", (file) => file.endsWith(".ts") && !file.endsWith(".d.ts") && !/\/_(?:shared|fixtures)\//.test(file)) : [])
  ].filter((file) => !isModuleFile(file));
  const pages = [
    ...walk(root, "examples", (file) => file.endsWith("/README.md") && (file.startsWith("examples/cookbook/") ? cookbook : docs)),
    ...(docs ? walk(root, "docs/public-docs", (file) => file.endsWith(".md")) : []),
    ...(docs ? walk(root, "skills", (file) => file.endsWith(".md")) : [])
  ];
  return { sources: sources.sort(), pages: pages.sort() };
}

// ---------------------------------------------------------------------------------------------
// One statement at a time
// ---------------------------------------------------------------------------------------------

/** The names a statement's clause imports: `{ a, type B, c as d }` → a, B, c; a default or namespace import → `default` / `*`. */
export function clauseNames(clause) {
  const braces = /\{([^}]*)\}/.exec(clause);
  const names = braces
    ? braces[1].split(",").map((part) => part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim()).filter(Boolean)
    : [];
  const head = clause.replace(/\{[^}]*\}/, "").replace(/,/g, " ").trim();
  if (head.startsWith("*")) names.push("*");
  else if (head.length > 0) names.push("default");
  return names;
}

/** The local names a statement binds for `name` (`withReplay as replay` binds `replay`). */
function localNames(clause, name) {
  const braces = /\{([^}]*)\}/.exec(clause)?.[1] ?? "";
  return braces
    .split(",")
    .map((part) => part.trim().replace(/^type\s+/, "").split(/\s+as\s+/))
    .filter(([original]) => original?.trim() === name)
    .map(([original, alias]) => (alias ?? original).trim());
}

/** The module `specifier` names, from a source file in `fromDir` or (fromDir null) from a fence. */
export function moduleFor(specifier, fromDir) {
  if (fromDir === null) {
    return MODULES.find((module) => specifier === module.suffix || specifier.endsWith(`/${module.suffix}`)) ?? null;
  }
  if (!specifier.startsWith(".")) return null;
  const resolved = path.posix.normalize(path.posix.join(fromDir, specifier));
  return MODULES.find((module) => module.file === resolved) ?? null;
}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * L2: the text calls the replay with a fixture NAME (a string, a string array, or a string-typed
 * identifier), or declares a value typed `ReplayFixture | string` (a table of fixtures and names).
 */
function passesFixtureNames(text, clause) {
  if (/\bReplayFixture\s*\|\s*string\b|\bstring\s*\|\s*ReplayFixture\b/.test(text)) return true;
  const callees = [...localNames(clause, "withReplay"), ...localNames(clause, "installReplayFetch")];
  for (const callee of callees) {
    const call = new RegExp(`\\b${escape(callee)}\\(\\s*([\\s\\S]{0,200})`, "g");
    for (const match of text.matchAll(call)) {
      const args = match[1];
      if (/^["'`]/.test(args) || /^\[[^\]]*["'`]/.test(args)) return true;
      if (callee === localNames(clause, "installReplayFetch")[0] && /^[^)]*?,\s*["'`]/.test(args)) return true;
      const identifier = /^([A-Za-z_$][\w$]*)\s*[,)]/.exec(args)?.[1];
      if (identifier && new RegExp(`\\b${escape(identifier)}\\s*(?::\\s*string\\b|(?::[^=;\\n]+)?=\\s*["'\`])`).test(text)) return true;
    }
  }
  return false;
}

/** L3: the text replays `azure:` (its endpoint comes from the docs module), or every vendor at once. */
function replaysAzure(text) {
  return /azure/i.test(text) || /\b(?:Object\.(?:keys|values|entries)\(\s*MODELS\s*\)|MODEL_IDS\b)/.test(text);
}

/** L7: `file` is the module's own test (`routed-replay.test.ts` next to `routed-replay.ts`), which checks the re-export. */
function testsTheModule(module, file) {
  const strip = (name) => path.posix.basename(name).replace(/\.[^.]+$/, "");
  return path.posix.dirname(file) === path.posix.dirname(module.file) && strip(file) === `${strip(module.file)}.test`;
}

/** Why a statement stays on its module, or null when it can move. `file` is "" for a fence. */
function leaveRule(module, names, clause, text, file) {
  if (module.id === "docs-no-network") return { rule: "L4", reason: "a no-network.ts import keeps one NetworkBlockedError class" };
  if (file && testsTheModule(module, file)) return { rule: "L7", reason: `tests ${path.posix.basename(module.file)} itself, so it imports the module, not core` };
  const stay = names.filter((name) => !module.moved.includes(name));
  if (stay.length > 0) return { rule: "L1", reason: `${stay.join(", ")} did not move` };
  if (module.id === "docs-replay-fetch" && passesFixtureNames(text, clause)) return { rule: "L2", reason: "passes fixture names; core takes fixture objects" };
  if (module.id === "docs-wire-builders" && replaysAzure(text)) return { rule: "L3", reason: "replays azure:, whose endpoint the docs module supplies" };
  return null;
}

/**
 * The rewrite of one text (a source file, or a fence body when `fromDir` is null): the new text, the
 * statements rewritten and the statements left, with 1-based lines relative to `lineOffset`.
 */
export function rewriteText(text, fromDir, { file = "", lineOffset = 0 } = {}) {
  const rewritten = [];
  const left = [];
  const lineAt = (index) => lineOffset + text.slice(0, index).split("\n").length;
  const covered = [];
  const output = text.replace(STATIC, (statement, _kind, _type, clause, quote, specifier, offset) => {
    covered.push([offset, offset + statement.length]);
    const module = moduleFor(specifier, fromDir);
    if (module === null) return statement;
    const names = clauseNames(clause);
    const where = { file, line: lineAt(offset + statement.lastIndexOf(specifier)), module: module.id, specifier, names };
    const leave = leaveRule(module, names, clause, text, fromDir === null ? "" : file);
    if (leave) {
      left.push({ ...where, ...leave });
      return statement;
    }
    rewritten.push(where);
    const at = statement.lastIndexOf(`${quote}${specifier}${quote}`);
    return `${statement.slice(0, at)}${quote}${TARGET}${quote}${statement.slice(at + specifier.length + 2)}`;
  });
  for (const match of text.matchAll(SIDE_EFFECT)) {
    const module = moduleFor(match[2], fromDir);
    if (module) left.push({ file, line: lineAt(match.index), module: module.id, specifier: match[2], names: [], rule: "L5", reason: "a side-effect-only import" });
  }
  for (const match of text.matchAll(STRING)) {
    if (covered.some(([start, end]) => match.index >= start && match.index < end)) continue;
    if (/\bimport\s*$/.test(text.slice(Math.max(0, match.index - 12), match.index))) continue;
    const literal = match[2];
    const module = MODULES.find((candidate) => literal === candidate.suffix || literal.endsWith(`/${candidate.suffix}`));
    if (module) left.push({ file, line: lineAt(match.index), module: module.id, specifier: literal, names: [], rule: "L6", reason: "a dynamic import or a path string, not a static statement" });
  }
  return { text: output, rewritten, left };
}

/** Throw unless `after` differs from `before` only in rewritten specifiers, line for line. */
export function assertSafeRewrite(file, before, after) {
  const was = before.split("\n");
  const now = after.split("\n");
  if (was.length !== now.length) throw new Error(`${file}: the rewrite changed the line count (${was.length} → ${now.length})`);
  was.forEach((line, index) => {
    if (line === now[index]) return;
    const specifier = /(["'])([^"'\n]+)\1/g;
    const restored = now[index].replace(new RegExp(`(["'])${escape(TARGET)}\\1`), "\u0000");
    const original = [...line.matchAll(specifier)].find((match) => line.replace(match[0], "\u0000") === restored);
    if (!original) throw new Error(`${file}:${index + 1}: the rewrite changed more than the import specifier`);
  });
}

/** The rewrite of one Markdown page: fences without an include marker only. */
export function rewritePage(text, file) {
  const scan = scanMarkdown(text);
  const lines = text.split("\n");
  const rewritten = [];
  const left = [];
  for (const fence of scan.fences) {
    if (fence.markers.some((marker) => marker.kind === "include")) continue;
    const end = fence.close ?? scan.lines.length;
    if (end <= fence.open + 1) continue;
    const body = lines.slice(fence.open + 1, end).join("\n");
    const result = rewriteText(body, null, { file, lineOffset: fence.open + 1 });
    rewritten.push(...result.rewritten);
    left.push(...result.left);
    if (result.text !== body) lines.splice(fence.open + 1, end - fence.open - 1, ...result.text.split("\n"));
  }
  return { text: lines.join("\n"), rewritten, left };
}

// ---------------------------------------------------------------------------------------------
// The plan, the self-checks and the reports
// ---------------------------------------------------------------------------------------------

/** What a run would change: per file, its new text and the statements rewritten and left. */
export function planCodemod({ root = REPO_ROOT, scope = "all" } = {}) {
  const { sources, pages } = scopeFiles(root, scope);
  const files = [];
  for (const file of [...sources, ...pages]) {
    const before = readFileSync(path.join(root, file), "utf8");
    const result = file.endsWith(".md") ? rewritePage(before, file) : rewriteText(before, path.posix.dirname(file), { file });
    if (result.rewritten.length === 0 && result.left.length === 0) continue;
    if (result.text !== before) {
      assertSafeRewrite(file, before, result.text);
      const again = file.endsWith(".md") ? rewritePage(result.text, file) : rewriteText(result.text, path.posix.dirname(file), { file });
      if (again.text !== result.text) throw new Error(`${file}: a second run would change the file again`);
    }
    files.push({ file, before, after: result.text, rewritten: result.rewritten, left: result.left });
  }
  const rewritten = files.flatMap((entry) => entry.rewritten);
  const left = files.flatMap((entry) => entry.left);
  const byRule = {};
  for (const entry of left) byRule[entry.rule] = (byRule[entry.rule] ?? 0) + 1;
  return {
    scope,
    files,
    rewritten,
    left,
    counts: { filesScanned: sources.length + pages.length, filesChanged: files.filter((entry) => entry.after !== entry.before).length, rewritten: rewritten.length, left: byRule }
  };
}

/** Top-level declarations of a source file: name, exported or not, and the 1-based line range from its doc comment. */
export function declarations(lines) {
  const BOUNDARY = /^(?:\/\*\*|\/\/|export\b|import\b|function\b|async\b|const\b|let\b|var\b|class\b|interface\b|type\b|enum\b|declare\b)/;
  const DECL = /^(export\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([\w$]+)/;
  const starts = [];
  let inComment = false;
  lines.forEach((line, index) => {
    if (!inComment && BOUNDARY.test(line)) starts.push(index);
    if (inComment && line.includes("*/")) inComment = false;
    else if (!inComment && /^\s*\/\*/.test(line) && !line.includes("*/")) inComment = true;
  });
  const out = [];
  starts.forEach((index, position) => {
    const match = DECL.exec(lines[index]);
    if (!match) return;
    let from = index;
    const previous = starts[position - 1];
    if (previous !== undefined && lines[previous].startsWith("/**")) {
      const between = lines.slice(previous, index);
      if (between.every((line) => /^\s*(?:\/\*\*|\*|\*\/)/.test(line) || line.trim().startsWith("*"))) from = previous;
    }
    let to = (starts[position + 1] ?? lines.length) - 1;
    while (to > index && lines[to].trim() === "") to -= 1;
    out.push({ name: match[2], exported: Boolean(match[1]), start: from + 1, end: to + 1 });
  });
  return out;
}

/** The 1-based range of a file's opening comment (the module comment), or null when it has none. */
export function moduleCommentRange(lines) {
  let first = 0;
  if (lines[0]?.startsWith("#!")) first = 1;
  if (!lines[first]?.startsWith("/**") && !lines[first]?.startsWith("/*")) return null;
  const end = lines.findIndex((line, index) => index >= first && line.includes("*/"));
  return end === -1 ? null : { start: first + 1, end: end + 1 };
}

function coreDeclarations(root) {
  const out = new Map();
  for (const file of walk(root, CORE_TESTING_DIR, (name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))) {
    for (const declaration of declarations(toLines(readFileSync(path.join(root, file), "utf8")))) {
      if (!out.has(declaration.name)) out.set(declaration.name, { file, ...declaration });
    }
  }
  return out;
}

/** The Markdown whose citations and include markers the reports read. */
function reportPages(root) {
  const { pages } = scopeFiles(root, "all");
  return [...pages, ...walk(root, "", (file) => file === "README.md")].sort();
}

/** Every reference (citation or include marker) on `page`, as `{ kind, line, path, start, end, raw }`. */
function pageReferences(root, page) {
  const scan = scanMarkdown(readFileSync(path.join(root, page), "utf8"));
  const out = [];
  for (const marker of scan.markers) {
    if (marker.kind !== "include" || marker.malformed) continue;
    out.push({ kind: "include", line: marker.line + 1, path: path.posix.normalize(marker.path.replace(/^\.\//, "")), start: marker.start, end: marker.end, raw: `<!-- include: ${marker.path}${marker.start ? `#L${marker.start}-L${marker.end}` : ""} -->` });
  }
  proseLines(scan).forEach((line, index) => {
    if (line === null) return;
    for (const citation of extractCitations(line)) {
      out.push({ kind: "citation", line: index + 1, path: path.posix.normalize(citation.path.replace(/^\.\//, "")), start: citation.start, end: citation.end, raw: citation.raw });
    }
  });
  return out;
}

/** `--citations`: the references into the six modules, with what they cover and where it lives in core now. */
export function citationReport(root = REPO_ROOT) {
  const core = coreDeclarations(root);
  const moduleDeclarations = new Map();
  const out = [];
  for (const page of reportPages(root)) {
    for (const reference of pageReferences(root, page)) {
      const module = MODULES.find((candidate) => candidate.file === reference.path);
      if (!module) continue;
      if (!moduleDeclarations.has(module.file)) moduleDeclarations.set(module.file, declarations(toLines(readFileSync(path.join(root, module.file), "utf8"))));
      const start = reference.start ?? 1;
      const end = reference.end ?? Number.MAX_SAFE_INTEGER;
      const covers = moduleDeclarations.get(module.file).filter((declaration) => declaration.start <= end && declaration.end >= start);
      const header = moduleCommentRange(toLines(readFileSync(path.join(root, module.file), "utf8")));
      const coreHeader = existsSync(path.join(root, module.core)) ? moduleCommentRange(toLines(readFileSync(path.join(root, module.core), "utf8"))) : null;
      const comment = header !== null && header.start <= end && header.end >= start
        ? [{ name: "(module comment)", exported: false, old: `${module.file}:${header.start}-${header.end}`, core: coreHeader ? `${module.core}:${coreHeader.start}-${coreHeader.end}` : null }]
        : [];
      out.push({
        page,
        ...reference,
        module: module.id,
        covers: [
          ...comment,
          ...covers.map((declaration) => {
            const counterpart = core.get(declaration.name);
            return {
              name: declaration.name,
              exported: declaration.exported,
              old: `${module.file}:${declaration.start}-${declaration.end}`,
              core: counterpart ? `${counterpart.file}:${counterpart.start}-${counterpart.end}` : null
            };
          })
        ]
      });
    }
  }
  return out;
}

/** `--coverage`: per page, the references whose range covers a line `plan` rewrites. */
export function coverageReport(plan, root = REPO_ROOT) {
  const changed = new Map();
  for (const entry of plan.rewritten) (changed.get(entry.file) ?? changed.set(entry.file, new Set()).get(entry.file)).add(entry.line);
  const out = {};
  for (const page of reportPages(root)) {
    for (const reference of pageReferences(root, page)) {
      const lines = changed.get(reference.path);
      if (!lines) continue;
      const start = reference.start ?? 1;
      const end = reference.end ?? Number.MAX_SAFE_INTEGER;
      const hit = [...lines].filter((line) => line >= start && line <= end).sort((a, b) => a - b);
      if (hit.length > 0) (out[page] ??= []).push({ kind: reference.kind, line: reference.line, raw: reference.raw, rewrittenLines: hit });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------------------------

export function parseArgs(argv) {
  const options = { scope: "all", write: false, report: null, citations: false, coverage: false, root: REPO_ROOT };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--write") options.write = true;
    else if (arg === "--citations") options.citations = true;
    else if (arg === "--coverage") options.coverage = true;
    else if (arg === "--scope" || arg === "--report" || arg === "--root") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`);
      options[arg.slice(2)] = arg === "--root" ? path.resolve(value) : value;
      index += 1;
    } else throw new Error(`unknown argument '${arg}'`);
  }
  if (!SCOPES.includes(options.scope)) throw new Error(`--scope must be one of ${SCOPES.join(", ")}; got '${options.scope}'`);
  return options;
}

export function main(argv = process.argv.slice(2), out = process.stdout) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    out.write(`examples-use-testing-api: ${error.message}\n`);
    return 2;
  }
  const plan = planCodemod({ root: options.root, scope: options.scope });
  const changed = plan.files.filter((entry) => entry.after !== entry.before);
  const report = {
    scope: plan.scope,
    counts: plan.counts,
    rewritten: plan.rewritten,
    left: plan.left,
    ...(options.citations ? { citations: citationReport(options.root) } : {}),
    ...(options.coverage ? { coverage: coverageReport(plan, options.root) } : {})
  };
  if (options.write) for (const entry of changed) writeFileSync(path.join(options.root, entry.file), entry.after);
  if (options.report) writeFileSync(path.resolve(options.report), `${JSON.stringify(report, null, 2)}\n`);
  const rules = Object.entries(plan.counts.left).map(([rule, count]) => `${rule} ${count}`).join(", ") || "none";
  out.write(
    `examples-use-testing-api (${plan.scope}): ${plan.counts.filesScanned} files scanned; ${plan.counts.rewritten} statement(s) in ${changed.length} file(s) ` +
      `${options.write ? "rewritten" : "to rewrite"} to ${TARGET}; left on the module: ${rules}.\n`
  );
  if (options.citations) out.write(`citations and include markers into the moved modules: ${report.citations.length}\n`);
  if (options.coverage) out.write(`pages whose references cover a rewritten line: ${Object.keys(report.coverage).length}\n`);
  if (!options.write && changed.length > 0) {
    for (const entry of changed.slice(0, 20)) out.write(`  ${entry.file}: ${entry.rewritten.length} statement(s)\n`);
    if (changed.length > 20) out.write(`  ... and ${changed.length - 20} more file(s); --report writes them all\n`);
    out.write("Dry run: nothing written. Run with --write to apply.\n");
    return 1;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
