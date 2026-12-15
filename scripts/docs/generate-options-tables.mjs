#!/usr/bin/env node
/**
 * Generate the options tables (docs v2, Owner amendment A1) and the list of public option types.
 *
 *   node scripts/docs/generate-options-tables.mjs                    # rewrite the list and every fields region
 *   node scripts/docs/generate-options-tables.mjs --check            # write nothing; exit 1 if either is stale
 *   node scripts/docs/generate-options-tables.mjs --paths a.md,b.md  # fill the regions of these pages only
 *   node scripts/docs/generate-options-tables.mjs --report           # also list every listed field with no TSDoc
 *
 * A page asks for a table with a region; the generator owns everything between the two markers:
 *
 *   <!-- fields: DefineAgentOptions -->            (or `<!-- fields: @omega/core/harness-os-sdk#ToolDefinition -->`
 *   ...generated table...                           when two public types share a name)
 *   <!-- /fields -->
 *
 * Markers inside a fenced block are text, not regions. The table is Name | Type | Required | Default |
 * Description, one row per field (own fields first, then inherited ones, in declaration order):
 *   - Name is the property name; a member keyed by a unique symbol reads `[SYMBOL]`, as declared
 *     (the checker's own name for it carries a symbol id that changes whenever the program does).
 *   - Type is rendered from the declaration's type node, in source order. Aliases of literal unions are
 *     expanded to their literals (`Extract<…>` / `Exclude<…>` of them too), `true | false` reads
 *     `boolean`, `readonly` is dropped. A named option type links to its own table (the heading above
 *     its region; the first page by path when several have one). A type longer than 60 characters is
 *     summarised as code (`(tool, call) => …`, `{ a, b, … }`); a Type cell never links to source.
 *   - Required is "Yes" when the field is not optional.
 *   - Default comes from, in order: a `@default` / `@defaultValue` tag; a TSDoc sentence that says
 *     "Default `x`" / "Defaults to `x`" not followed by a condition (when, unless, if, ...), and not
 *     the bare "default `x`" after an article ("the default `psql` bridge" states no default); or the
 *     implementation, by this rule only: a function in packages/<pkg>/src whose parameter is annotated
 *     with the type (or `Readonly<>` / `Partial<>` of it, or a union with it) and that defaults the field
 *     with a parameter destructuring default, a `const { field = x } = param` in its body, or
 *     `param.field ?? x` (`param.field` read as is, or through P-POLL B2's own-field helpers:
 *     `ownField(param, "field") ?? x`, `declaredField(param, "field") ?? x`), where x is a literal (or a
 *     `const` bound to one). Every such site must give the same literal; any disagreement, or any
 *     non-literal default, and the cell says "—".
 *   - Description is the first paragraph of the field's TSDoc summary; "—" when there is none. The
 *     options-coverage gate reports each "—" as a TSDoc gap at the field's declaration.
 *
 * scripts/docs/options-types.json holds hand-written `seeds` (kept as they are; a seed may carry a
 * `why`) and the computed `types`. The list rule (A1 §4): a named interface or object type alias
 * declared in packages/<pkg>/src is listed when
 *   1. it is a seed type; or
 *   2. its name ends in Options, Config, Configuration, Policy, Spec, Input, Settings, Definition,
 *      Params, Limits, Budget or Filter, and it is reachable, through unions, intersections, arrays and
 *      `Readonly<>`-style wrappers, from a parameter of a seed symbol's entry signatures or from a
 *      listed type's fields. A seed symbol's entry signatures are its own call and construct
 *      signatures, a class's public static methods (`await OpenSearchMemoryStore.open(options)`) and
 *      instance methods (`store.listBlocks(filter)`), and the methods of the object a function returns,
 *      one level (`createManagedMemoryGate(o).recall(input)`); or
 *   3. a site page gives it a fields region and public API reaches it whatever its name: through
 *      fields, and the parameters and results of callbacks and methods, from a listed type or a seed
 *      symbol's entry signatures (a tool's `execute(input, context)` hands over ToolExecutionContext).
 *      A region type nothing reaches stays out, and options-coverage reports it (options-unlisted).
 * A function type (call or construct signatures and no fields: `type BuildAgentSpec = (spec, …) =>
 * AgentSpec`) is never listed, whatever its name, and a seed type that is one is a problem: it is a
 * callback, documented in prose next to the option that takes it. Types reached through its
 * parameters and result are still reached by rule 3. An alias written as an intersection
 * (`Route & ({ a } | { b })`) is one named type even when the checker distributes it into a union.
 * Seed symbols: `seeds.symbols`, every name in `seeds.surfaces` (the SDK's
 * PUBLIC_SDK_VALUE_EXPORTS), every name in `seeds.symbolFiles` that exist (R2's
 * core-reference.symbols.json), and every function or class of a `seeds.pageScan` module that a site
 * page names in code (the @omega/memory API used in the docs) or, for an entry with
 * `"match": "imports"`, that code the pages show imports from the module: fenced blocks, and the files
 * their include markers name under `includeRoots` (the @omega/core API the docs examples import).
 *
 * Reads packages/<pkg>/src through the TypeScript compiler API (`typescript` is a root devDependency),
 * resolving @omega/* imports to source, so no build is needed. The page set is the site's own
 * (docs/public-docs/site/pages.mjs discoverSources with the INCLUDES of build.mjs, read as data).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { REPO_ROOT, finishOutputs, inlineCode, stableJson, tableCell, writeOutput } from "./lib.mjs";
import { INTERNAL_PACKAGE_NAMES } from "../lib/internal-packages.mjs";

const SCRIPT = "generate-options-tables.mjs";
export const TYPES_FILE = "scripts/docs/options-types.json";
const SITE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "docs", "public-docs", "site");
const REGION_OPEN = /^\s*<!--\s*fields:\s*(\S+)\s*-->\s*$/;
const REGION_CLOSE = /^\s*<!--\s*\/fields\s*-->\s*$/;
const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;
const HEADING = /^(#{1,6})\s+(.*)$/;
export const OPTION_NAME = /(?:Options|Config|Configuration|Policy|Spec|Input|Settings|Definition|Params|Limits|Budget|Filter)$/;
export const NO_VALUE = "—";
const LONG_TYPE = 60;
const NON_LITERAL = Symbol("non-literal");
/** P-POLL B2's own-field reads: `ownField(value, "key")` and `declaredField(value, "key")` read `value.key` without Object.prototype. */
const OWN_FIELD_READS = new Set(["ownField", "declaredField"]);
/** Not read for options: the CLI (a command, not a library), and the internal, unpublished packages. */
export const EXCLUDED_PACKAGES = new Set(["@omega/cli", ...INTERNAL_PACKAGE_NAMES]);
const PREFERRED_ROOTS = ["@omega/core", "@omega/memory", "@omega/sdk"];
/** Code-unit order: the same on every machine (localeCompare follows the host's locale). */
export const byCodeUnit = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

// ── Pages and regions (no TypeScript; the options-coverage gate imports these) ──────────────────────

/** Line kinds of a page: "fence" (inside or delimiting a fenced block), "comment" (a multi-line HTML comment) or "text". */
export function lineKinds(lines) {
  const kinds = [];
  let fence = null;
  let comment = false;
  for (const line of lines) {
    if (fence) {
      kinds.push("fence");
      if (new RegExp(`^\\s*${fence[0] === "`" ? "`" : "~"}{${fence.length},}\\s*$`).test(line)) fence = null;
    } else if (comment) {
      kinds.push("comment");
      if (line.includes("-->")) comment = false;
    } else if (FENCE_OPEN.test(line)) {
      fence = FENCE_OPEN.exec(line)[1];
      kinds.push("fence");
    } else {
      const open = line.lastIndexOf("<!--");
      comment = open >= 0 && !line.slice(open).includes("-->");
      kinds.push("text");
    }
  }
  return kinds;
}

/** The fields regions of a page (0-based `start`/`end` marker lines) and any malformed markers. */
export function findRegions(text) {
  const lines = text.split("\n");
  const kinds = lineKinds(lines);
  const regions = [];
  const problems = [];
  let open = null;
  lines.forEach((line, index) => {
    if (kinds[index] !== "text") return;
    const opening = REGION_OPEN.exec(line);
    if (opening) {
      if (open) problems.push({ line: index + 1, message: `a fields region opens inside the one opened at line ${open.start + 1}` });
      else open = { ref: opening[1], start: index };
    } else if (REGION_CLOSE.test(line)) {
      if (!open) problems.push({ line: index + 1, message: "<!-- /fields --> closes no region" });
      else regions.push({ ...open, end: index });
      open = null;
    }
  });
  if (open) problems.push({ line: open.start + 1, message: `<!-- fields: ${open.ref} --> is never closed with <!-- /fields -->` });
  return { lines, kinds, regions, problems };
}

/** Replace each region's body with `render(region)`, framed by blank lines (null keeps the body). Idempotent. */
export function fillRegions(text, render) {
  const { lines, regions, problems } = findRegions(text);
  if (problems.length > 0) throw new Error(problems.map((problem) => `line ${problem.line}: ${problem.message}`).join("; "));
  const out = [];
  let at = 0;
  for (const region of regions) {
    const body = render(region);
    out.push(...lines.slice(at, region.start + 1));
    if (body === null) out.push(...lines.slice(region.start + 1, region.end));
    else out.push("", ...body.split("\n"), "");
    at = region.end;
  }
  out.push(...lines.slice(at));
  return out.join("\n");
}

/** Heading ids of a page exactly as the site builder assigns them, with their 0-based lines. */
export async function headingAnchors(text) {
  const { createSlugger, headingText } = await import(pathToFileURL(path.join(SITE_DIR, "lib", "slug.mjs")).href);
  const lines = text.split("\n");
  const kinds = lineKinds(lines);
  const slug = createSlugger();
  const anchors = [];
  lines.forEach((line, index) => {
    const heading = kinds[index] === "text" ? HEADING.exec(line) : null;
    if (heading) anchors.push({ line: index, id: slug(headingText(heading[2].replace(/\s+#+\s*$/, "").trim())) });
  });
  return anchors;
}

/**
 * The site's INCLUDES, read without importing build.mjs (which loads the whole renderer): from
 * site/includes.mjs when it exists, else by evaluating the `INCLUDES` array literal in build.mjs.
 */
export async function siteIncludes() {
  const separate = path.join(SITE_DIR, "includes.mjs");
  if (existsSync(separate)) return (await import(pathToFileURL(separate).href)).INCLUDES;
  const match = /export const INCLUDES = (\[[\s\S]*?\n\]);/.exec(readFileSync(path.join(SITE_DIR, "build.mjs"), "utf8"));
  if (!match) throw new Error("docs/public-docs/site/build.mjs has no `export const INCLUDES = [...]` to read");
  return runInNewContext(match[1]);
}

/** Repo-relative Markdown sources of every site page (INCLUDES first, then docs/public-docs). */
export async function sitePages(root = REPO_ROOT, { includes } = {}) {
  const { discoverSources } = await import(pathToFileURL(path.join(SITE_DIR, "pages.mjs")).href);
  const list = includes ?? (await siteIncludes());
  const present = list.filter((include) => existsSync(path.join(root, include.from)));
  const sources = await discoverSources({ repoRoot: root, docsDir: path.join(root, "docs", "public-docs"), includes: present });
  return sources.map((source) => source.sourcePath).sort(byCodeUnit);
}

/** Identifiers written in code on a page: inline code spans and fenced blocks. */
export function codeIdentifiers(text) {
  const names = new Set();
  const lines = text.split("\n");
  const kinds = lineKinds(lines);
  const take = (value) => {
    for (const match of value.matchAll(/[A-Za-z_$][\w$]*/g)) names.add(match[0]);
  };
  lines.forEach((line, index) => {
    if (kinds[index] === "fence") take(line);
    else for (const span of line.matchAll(/(`+)([^`]+?)\1/g)) take(span[2]);
  });
  return names;
}

// ── The TypeScript program over packages/<pkg>/src ─────────────────────────────────────────────────

function loadTypeScript() {
  return createRequire(path.join(REPO_ROOT, "package.json"))("typescript");
}

function workspacePackages(root) {
  const dir = path.join(root, "packages");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(dir, entry.name, "package.json")))
    .map((entry) => ({ dir: path.join(dir, entry.name), manifest: JSON.parse(readFileSync(path.join(dir, entry.name, "package.json"), "utf8")) }))
    .filter((pkg) => typeof pkg.manifest.name === "string")
    .sort((left, right) => byCodeUnit(left.manifest.name, right.manifest.name));
}

function exportTarget(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") return value.types ?? value.import ?? value.node ?? value.default;
  return undefined;
}

/** `./dist/a.js` or `./dist/a.d.ts` → `<pkg>/src/a.ts` (or `.tsx`, or `a/index.ts`) when it exists. */
function distToSource(pkgDir, target) {
  if (typeof target !== "string") return undefined;
  const relative = target.replace(/^\.\//, "").replace(/^dist\//, "src/").replace(/\.d\.ts$/, ".ts").replace(/\.js$/, ".ts");
  for (const candidate of [relative, relative.replace(/\.ts$/, ".tsx"), relative.replace(/\.ts$/, "/index.ts")]) {
    if (candidate.endsWith(".ts") || candidate.endsWith(".tsx")) {
      const absolute = path.join(pkgDir, candidate);
      if (existsSync(absolute)) return absolute;
    }
  }
  return undefined;
}

function publicEntries(pkg) {
  const exportsMap = pkg.manifest.exports ?? (pkg.manifest.main ? { ".": pkg.manifest.main } : {});
  const map = typeof exportsMap === "string" ? { ".": exportsMap } : exportsMap;
  return Object.entries(map)
    .map(([key, value]) => ({
      importPath: key === "." ? pkg.manifest.name : `${pkg.manifest.name}/${key.replace(/^\.\//, "")}`,
      file: distToSource(pkg.dir, exportTarget(value))
    }))
    .filter((entry) => entry.file);
}

/** Entry order decides which import path names a type: preferred roots, other roots, then subpaths. */
function entryRank(entry) {
  const preferred = PREFERRED_ROOTS.indexOf(entry.importPath);
  if (preferred >= 0) return `0${preferred}`;
  return entry.importPath.split("/").length === 2 ? `1${entry.importPath}` : `2${entry.importPath}`;
}

export function createOptionsProgram(root = REPO_ROOT) {
  const ts = loadTypeScript();
  const all = workspacePackages(root);
  const byName = new Map(all.map((pkg) => [pkg.manifest.name, pkg]));
  const entries = all
    .filter((pkg) => !EXCLUDED_PACKAGES.has(pkg.manifest.name))
    .flatMap(publicEntries)
    .sort((left, right) => byCodeUnit(entryRank(left), entryRank(right)));
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
    types: existsSync(path.join(root, "node_modules", "@types", "node")) ? ["node"] : [],
    strict: true,
    exactOptionalPropertyTypes: true,
    skipLibCheck: true,
    noEmit: true
  };
  const host = ts.createCompilerHost(options, true);
  host.resolveModuleNameLiterals = (literals, containingFile, redirected, compilerOptions, containingSourceFile) =>
    literals.map((literal) => {
      const match = /^(@[^/]+\/[^/]+)(?:\/(.+))?$/.exec(literal.text);
      const pkg = match ? byName.get(match[1]) : undefined;
      if (pkg) {
        const target = exportTarget(pkg.manifest.exports?.[match[2] ? `./${match[2]}` : "."]) ?? (match[2] ? undefined : pkg.manifest.main);
        const file = distToSource(pkg.dir, target);
        if (file) return { resolvedModule: { resolvedFileName: file, extension: file.endsWith(".tsx") ? ts.Extension.Tsx : ts.Extension.Ts, isExternalLibraryImport: false } };
      }
      const mode = ts.getModeForUsageLocation(containingSourceFile, literal, compilerOptions);
      return ts.resolveModuleName(literal.text, containingFile, compilerOptions, host, undefined, redirected, mode);
    });
  const program = ts.createProgram({ rootNames: [...new Set(entries.map((entry) => entry.file))], options, host });
  const packagesDir = `${path.join(root, "packages")}${path.sep}`;
  const packageNames = all.map((pkg) => ({ dir: pkg.dir, name: pkg.manifest.name }));
  return { ts, root, program, checker: program.getTypeChecker(), entries, packagesDir, packageNames, exportsIndex: null, defaults: null };
}

const relative = (ctx, file) => path.relative(ctx.root, file).split(path.sep).join("/");
const isOwnFile = (ctx, file) => file.startsWith(ctx.packagesDir) && !file.includes(`${path.sep}node_modules${path.sep}`) && !file.endsWith(".d.ts");

function resolveAlias(ctx, symbol) {
  return symbol && symbol.flags & ctx.ts.SymbolFlags.Alias ? ctx.checker.getAliasedSymbol(symbol) : symbol;
}

/** name → [{ importPath, symbol }] and declaration → its import paths (entry order), over every public entry. */
function exportsIndex(ctx) {
  if (ctx.exportsIndex) return ctx.exportsIndex;
  const byName = new Map();
  const byDecl = new Map();
  for (const entry of ctx.entries) {
    const source = ctx.program.getSourceFile(entry.file);
    const moduleSymbol = source && ctx.checker.getSymbolAtLocation(source);
    if (!moduleSymbol) continue;
    for (const exported of ctx.checker.getExportsOfModule(moduleSymbol)) {
      const symbol = resolveAlias(ctx, exported);
      if (!symbol?.declarations?.length) continue;
      if (!byName.has(exported.name)) byName.set(exported.name, []);
      byName.get(exported.name).push({ importPath: entry.importPath, symbol });
      for (const decl of symbol.declarations) {
        if (!byDecl.has(decl)) byDecl.set(decl, []);
        byDecl.get(decl).push(entry.importPath);
      }
    }
  }
  ctx.exportsIndex = { byName, byDecl };
  return ctx.exportsIndex;
}

/** The symbol `name` exported by `module` (or, for a package root, by any of its subpaths). */
export function resolveExport(ctx, module, name) {
  const candidates = exportsIndex(ctx).byName.get(name) ?? [];
  const hit = candidates.find((candidate) => candidate.importPath === module) ?? candidates.find((candidate) => candidate.importPath.startsWith(`${module}/`));
  return hit?.symbol;
}

/** The import path a reader should use for a declaration: its own package's root, else one of its subpaths, else any. */
function publicModule(ctx, decl) {
  const paths = exportsIndex(ctx).byDecl.get(decl) ?? [];
  const file = decl.getSourceFile().fileName;
  const owner = ctx.packageNames.find((pkg) => file.startsWith(`${pkg.dir}${path.sep}`))?.name;
  return paths.find((importPath) => importPath === owner) ?? paths.find((importPath) => owner && importPath.startsWith(`${owner}/`)) ?? paths[0] ?? null;
}

function typeDeclaration(ctx, symbol) {
  return symbol?.declarations?.find((decl) => ctx.ts.isInterfaceDeclaration(decl) || ctx.ts.isTypeAliasDeclaration(decl));
}

/**
 * A function type: an alias of a function or constructor type (`type BuildAgentSpec = (spec, …) =>
 * AgentSpec`), or an interface of call and construct signatures only. Its name may end in Spec or
 * Policy, but it is a callback a reader writes, documented in prose next to the option that takes it;
 * it has no fields for a table to list. A callable type that also has fields is an options type and
 * stays listed. The test reads the declaration only: asking the checker for the declared type here
 * would change the order it resolves other types' members in, and so the row order of their tables.
 */
export function isFunctionType(ctx, decl) {
  const { ts } = ctx;
  if (ts.isTypeAliasDeclaration(decl)) {
    let node = decl.type;
    while (ts.isParenthesizedTypeNode(node)) node = node.type;
    return ts.isFunctionTypeNode(node) || ts.isConstructorTypeNode(node);
  }
  if (!ts.isInterfaceDeclaration(decl) || decl.heritageClauses?.length || decl.members.length === 0) return false;
  return decl.members.every((member) => ts.isCallSignatureDeclaration(member) || ts.isConstructSignatureDeclaration(member));
}

/**
 * A named option-type candidate: an own interface, or an own alias of an object or intersection type.
 * An alias written as an intersection counts even when the checker distributes it into a union:
 * `type VertexGeminiProviderOptions = RouteOptions & ({ serviceAccount } | { tokenSource })` is one
 * options type with every field of both shapes, not two anonymous ones.
 */
function namedOwnType(ctx, type) {
  const { ts } = ctx;
  const alias = type.aliasSymbol;
  if (alias && (type.flags & ts.TypeFlags.Object || type.isIntersection() || type.isUnion())) {
    const decl = typeDeclaration(ctx, alias);
    const shaped = !type.isUnion() || (decl && ts.isTypeAliasDeclaration(decl) && ts.isIntersectionTypeNode(decl.type));
    if (shaped && decl && isOwnFile(ctx, decl.getSourceFile().fileName)) return { symbol: alias, decl };
  }
  const symbol = type.symbol;
  if (symbol && symbol.flags & ts.SymbolFlags.Interface && !(symbol.flags & ts.SymbolFlags.Class)) {
    const decl = symbol.declarations?.find((candidate) => ts.isInterfaceDeclaration(candidate));
    if (decl && isOwnFile(ctx, decl.getSourceFile().fileName)) return { symbol, decl };
  }
  return undefined;
}

/** Named own object types inside a type: through unions, intersections, arrays and lib wrappers. */
function namedTypesIn(ctx, type, out = [], depth = 0) {
  if (!type || depth > 8) return out;
  if (type.isUnion() && !namedOwnType(ctx, type)) {
    for (const member of type.types) namedTypesIn(ctx, member, out, depth + 1);
    return out;
  }
  if (ctx.checker.isArrayType(type) || ctx.checker.isTupleType(type)) {
    for (const argument of ctx.checker.getTypeArguments(type)) namedTypesIn(ctx, argument, out, depth + 1);
    return out;
  }
  const named = namedOwnType(ctx, type);
  if (named) {
    out.push(named);
    return out;
  }
  if (type.isIntersection()) for (const member of type.types) namedTypesIn(ctx, member, out, depth + 1);
  if (type.aliasSymbol && type.aliasTypeArguments && !isOwnFile(ctx, type.aliasSymbol.declarations?.[0]?.getSourceFile().fileName ?? "")) {
    for (const argument of type.aliasTypeArguments) namedTypesIn(ctx, argument, out, depth + 1);
  }
  return out;
}

// ── The list of public option types ───────────────────────────────────────────────────────────────

function surfaceNames(root, surface) {
  const file = path.join(root, surface.file);
  if (!existsSync(file)) return [];
  const match = new RegExp(`${surface.constant}\\s*=\\s*\\[([\\s\\S]*?)\\]`).exec(readFileSync(file, "utf8"));
  return match ? [...match[1].matchAll(/["']([^"']+)["']/g)].map((name) => name[1]) : [];
}

/** R2's symbol file: a list of names or `{ module|importPath, name }`, bare or under `symbols`. */
function symbolFileNames(root, spec) {
  const file = path.join(root, spec.file);
  if (!existsSync(file)) return [];
  const data = JSON.parse(readFileSync(file, "utf8"));
  const list = Array.isArray(data) ? data : Array.isArray(data?.symbols) ? data.symbols : [];
  return list
    .map((item) => (typeof item === "string" ? { module: spec.module, name: item } : { module: item.module ?? item.importPath ?? spec.module, name: item.name }))
    .filter((item) => typeof item.name === "string");
}

function valueExportsOf(ctx, module) {
  const { ts } = ctx;
  const names = new Set();
  for (const [name, candidates] of exportsIndex(ctx).byName) {
    const own = candidates.some((candidate) => (candidate.importPath === module || candidate.importPath.startsWith(`${module}/`)) && candidate.symbol.flags & (ts.SymbolFlags.Function | ts.SymbolFlags.Class));
    if (own) names.add(name);
  }
  return names;
}

const INCLUDE_MARKER = /^\s*<!--\s*include:\s*([^\s#]+)(?:#L\d+-L\d+)?\s*-->\s*$/;
const IMPORT_LIST = /\bimport\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;

/**
 * The workspace name of an import specifier: the docs examples import a package by its published name
 * (`@future-agi/omega-core`, `@future-agi/omega` for the CLI) or its workspace name (`@omega/core`).
 */
function workspaceSpecifier(specifier) {
  if (specifier === "@future-agi/omega" || specifier.startsWith("@future-agi/omega/")) return `@omega/cli${specifier.slice("@future-agi/omega".length)}`;
  if (specifier.startsWith("@future-agi/omega-")) return `@omega/${specifier.slice("@future-agi/omega-".length)}`;
  return specifier;
}

/**
 * Names imported from `module` (or one of its subpaths) by `import { … } from "…"` statements in `code`,
 * under the module's workspace name or its published name.
 */
export function importedNames(code, module) {
  const names = new Set();
  for (const match of code.matchAll(IMPORT_LIST)) {
    const specifier = workspaceSpecifier(match[2]);
    if (specifier !== module && !specifier.startsWith(`${module}/`)) continue;
    for (const item of match[1].split(",")) {
      const name = item.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
    }
  }
  return names;
}

/**
 * The code a site page shows, for a page scan by imports: its fenced blocks, and every file its
 * `<!-- include: path#Lx-Ly -->` markers name under one of `roots` (the whole file: an include
 * usually shows a line range that leaves the imports out).
 */
function shownCode(root, pageTexts, roots) {
  const parts = [];
  const files = new Set();
  for (const text of pageTexts) {
    const lines = text.split("\n");
    const kinds = lineKinds(lines);
    parts.push(lines.filter((line, index) => kinds[index] === "fence").join("\n"));
    for (const line of lines) {
      const include = INCLUDE_MARKER.exec(line);
      if (include && roots.some((prefix) => include[1].startsWith(prefix))) files.add(include[1]);
    }
  }
  for (const file of [...files].sort(byCodeUnit)) {
    const absolute = path.join(root, file);
    if (existsSync(absolute)) parts.push(readFileSync(absolute, "utf8"));
  }
  return parts.join("\n");
}

/**
 * Seed symbols in a fixed order: explicit, surfaces, symbol files, then page-scanned names. A page
 * scan takes every function or class of its module that a site page names in code, or, with
 * `"match": "imports"`, only those that code the pages show imports from the module (fences, and
 * the files included from `includeRoots`): a module whose export names are common words
 * (`recall`, `compile`, `prune`) would otherwise seed every API those words happen to name.
 */
function seedSymbols(ctx, seeds, pageTexts) {
  const list = [];
  for (const symbol of seeds.symbols ?? []) list.push({ module: symbol.module, name: symbol.name, reason: `${symbol.name}()` });
  for (const surface of seeds.surfaces ?? []) {
    for (const name of surfaceNames(ctx.root, surface)) list.push({ module: surface.module, name, reason: `${name}() (${surface.constant})` });
  }
  for (const spec of seeds.symbolFiles ?? []) for (const item of symbolFileNames(ctx.root, spec)) list.push({ ...item, reason: `${item.name}() (${spec.file})` });
  let used = null;
  for (const scan of seeds.pageScan ?? []) {
    let names;
    if (scan.match === "imports") names = importedNames(shownCode(ctx.root, pageTexts, scan.includeRoots ?? []), scan.module);
    else {
      used ??= new Set(pageTexts.flatMap((text) => [...codeIdentifiers(text)]));
      names = used;
    }
    const how = scan.match === "imports" ? "imported by a docs example" : "used on a docs page";
    for (const name of [...valueExportsOf(ctx, scan.module)].sort()) {
      if (names.has(name)) list.push({ module: scan.module, name, reason: `${name}() (${scan.module} API ${how})` });
    }
  }
  return list;
}

/** The own members a caller invokes on a type: methods and function-valued properties, not private ones. */
function callableMembers(ctx, type) {
  const { ts, checker } = ctx;
  const members = [];
  for (const member of checker.getPropertiesOfType(type)) {
    const decl = member.declarations?.[0];
    if (!decl || !isOwnFile(ctx, decl.getSourceFile().fileName) || member.name.startsWith("#") || member.name.startsWith("__")) continue;
    if (ts.getCombinedModifierFlags(decl) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) continue;
    const signatures = checker.getTypeOfSymbol(member).getCallSignatures();
    if (signatures.length > 0) members.push({ name: member.name, signatures });
  }
  return members;
}

/** The object a call returns, unwrapped from a Promise, when it is an own interface or class instance. */
function returnedApi(ctx, signature) {
  const { ts, checker } = ctx;
  let type = checker.getReturnTypeOfSignature(signature);
  const awaited = checker.getAwaitedType?.(type);
  if (awaited) type = awaited;
  const symbol = type.symbol;
  if (!symbol || !(symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class))) return undefined;
  const decl = symbol.declarations?.find((candidate) => ts.isInterfaceDeclaration(candidate) || ts.isClassDeclaration(candidate));
  return decl && isOwnFile(ctx, decl.getSourceFile().fileName) ? type : undefined;
}

/**
 * Every signature a seed symbol puts in a reader's hands, with the call it is written as:
 *   f(…) / new C(…)               the symbol's own call and construct signatures
 *   C.open(…)                     a class's public static methods (stores opened with `await C.open(options)`)
 *   new C().put(…)                a class's public instance methods
 *   f().recall(…)                 the methods of the object a function returns (one level)
 */
function entrySignatures(ctx, symbol, name) {
  const { ts, checker } = ctx;
  const type = checker.getTypeOfSymbol(symbol);
  const entries = [];
  for (const signature of type.getCallSignatures()) entries.push({ call: name, signature });
  for (const signature of type.getConstructSignatures()) entries.push({ call: name, signature });
  if (symbol.flags & ts.SymbolFlags.Class) {
    for (const member of callableMembers(ctx, type)) if (member.name !== "prototype") for (const signature of member.signatures) entries.push({ call: `${name}.${member.name}`, signature });
    for (const member of callableMembers(ctx, checker.getDeclaredTypeOfSymbol(symbol))) for (const signature of member.signatures) entries.push({ call: `new ${name}().${member.name}`, signature });
  } else {
    const seen = new Set();
    for (const signature of type.getCallSignatures()) {
      const api = returnedApi(ctx, signature);
      if (!api || seen.has(api)) continue;
      seen.add(api);
      for (const member of callableMembers(ctx, api)) for (const signature of member.signatures) entries.push({ call: `${name}().${member.name}`, signature });
    }
  }
  return entries;
}

function fieldSymbols(ctx, symbol) {
  return ctx.checker.getPropertiesOfType(ctx.checker.getDeclaredTypeOfSymbol(symbol));
}

/**
 * A field's name as a reader writes it: `[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]` for a member keyed by
 * a unique symbol (the checker's own name, `__@OMEGA_MODEL_PROVIDER_PHYSICAL_MAP@7920`, carries a
 * symbol id that changes whenever the program does), else the property name.
 */
export function memberName(ctx, field) {
  const decl = field.declarations?.find((candidate) => candidate.name && ctx.ts.isComputedPropertyName(candidate.name));
  return decl ? `[${decl.name.expression.getText().replace(/\s+/g, " ")}]` : field.name;
}

/** The type a Promise resolves to, else the type itself. */
function awaitedType(ctx, type) {
  return ctx.checker.getAwaitedType?.(type) ?? type;
}

/**
 * Every own named type a value of `type` hands its user, with the path to it: through unions,
 * intersections, arrays, tuples and library generics (`Readonly<>`, `Map<>`, `Promise<>`), into the
 * parameters and results of anything callable, and into the members of an anonymous object type.
 * It stops at a named type; the walk that calls it visits that type's members itself.
 */
function reachableNamed(ctx, type, path, out = [], depth = 0, seen = new Set()) {
  const { ts, checker } = ctx;
  if (!type || depth > 8 || seen.has(type)) return out;
  seen.add(type);
  if ((type.isUnion() || type.isIntersection()) && !namedOwnType(ctx, type)) {
    for (const member of type.types) reachableNamed(ctx, member, path, out, depth + 1, seen);
    if (type.isUnion()) return out;
  }
  if (checker.isArrayType(type) || checker.isTupleType(type)) {
    for (const argument of checker.getTypeArguments(type)) reachableNamed(ctx, argument, path, out, depth + 1, seen);
    return out;
  }
  const named = namedOwnType(ctx, type);
  if (named) {
    out.push({ named, path });
    return out;
  }
  if (type.aliasSymbol && type.aliasTypeArguments) for (const argument of type.aliasTypeArguments) reachableNamed(ctx, argument, path, out, depth + 1, seen);
  if (type.flags & ts.TypeFlags.Object && type.objectFlags & ts.ObjectFlags.Reference && !isOwnFile(ctx, type.target?.symbol?.declarations?.[0]?.getSourceFile().fileName ?? "")) {
    for (const argument of checker.getTypeArguments(type)) reachableNamed(ctx, argument, path, out, depth + 1, seen);
  }
  for (const signature of type.getCallSignatures()) {
    for (const parameter of signature.getParameters()) reachableNamed(ctx, checker.getTypeOfSymbol(parameter), `${path}(${parameterLabel(parameter)})`, out, depth + 1, seen);
    reachableNamed(ctx, awaitedType(ctx, checker.getReturnTypeOfSignature(signature)), `${path}()`, out, depth + 1, seen);
  }
  if (type.symbol && type.symbol.flags & ts.SymbolFlags.TypeLiteral) {
    for (const member of checker.getPropertiesOfType(type)) reachableNamed(ctx, checker.getTypeOfSymbol(member), `${path}.${memberName(ctx, member)}`, out, depth + 1, seen);
  }
  return out;
}

const parameterLabel = (parameter) => (/^__\d+$/.test(parameter.name) ? "{…}" : parameter.name);

/** Declarations of the types that site pages give a fields region, when the ref names one type. */
function documentedTypes(ctx, pageTexts) {
  const decls = new Set();
  for (const text of pageTexts) {
    for (const region of findRegions(text).regions) {
      const resolved = resolveRegionRef(ctx, region.ref, []);
      const decl = resolved.symbol && typeDeclaration(ctx, resolved.symbol);
      if (decl) decls.add(decl);
    }
  }
  return decls;
}

/**
 * Compute the listed types. Returns { types, problems }; each type carries its symbol for rendering.
 *
 * Three passes. (1) Seeds: seed types, and the option-named types in the parameters of every
 * signature a seed symbol puts in a reader's hands (entrySignatures). (2) Breadth first through the
 * fields of listed types, option-named types only. (3) A type a site page gives a fields region is
 * listed whatever its name when public API reaches it: through fields, the parameters and results
 * of callbacks and methods (a tool's `execute(input, context)`, a provider's `generate(request)`),
 * from a listed type or a seed signature. Pass 2 then continues from those. A region type that no
 * public API reaches stays out, and the options-coverage gate reports its region (options-unlisted).
 */
export function computeOptionTypes(ctx, seeds, pageTexts = []) {
  const { checker } = ctx;
  const found = new Map();
  let level = [];
  const problems = [];
  const add = (named, reason) => {
    // A function type is never listed (see isFunctionType); pass 3 still walks its signature.
    if (found.has(named.decl) || isFunctionType(ctx, named.decl)) return;
    const entry = { ...named, name: named.symbol.name, reachedFrom: reason };
    found.set(named.decl, entry);
    level.push(entry);
  };
  for (const seed of seeds.types ?? []) {
    const symbol = resolveExport(ctx, seed.module, seed.name);
    const decl = typeDeclaration(ctx, symbol);
    if (decl && isFunctionType(ctx, decl)) problems.push(`seed type ${seed.module}#${seed.name} is a function type with no fields; document it in prose, not with a fields table`);
    else if (decl) add({ symbol, decl }, "seed type");
    else problems.push(`seed type ${seed.module}#${seed.name} is not an exported interface or type alias`);
  }
  const entries = [];
  for (const seed of seedSymbols(ctx, seeds, pageTexts)) {
    const symbol = resolveExport(ctx, seed.module, seed.name);
    if (!symbol) {
      problems.push(`seed symbol ${seed.module}#${seed.name} is not exported`);
      continue;
    }
    for (const { call, signature } of entrySignatures(ctx, symbol, seed.name)) {
      const at = (label) => seed.reason.replace(`${seed.name}()`, `${call}(${label})`);
      entries.push({ signature, at });
      for (const parameter of signature.getParameters()) {
        for (const named of namedTypesIn(ctx, checker.getTypeOfSymbol(parameter))) {
          if (OPTION_NAME.test(named.symbol.name)) add(named, at(parameterLabel(parameter)));
        }
      }
    }
  }
  // Breadth first, one level at a time. A type first reached at a level keeps the smallest reason
  // (code-unit order) among that level's paths to it, so `reachedFrom` never depends on the order
  // the checker happens to list union members in (type ids shift when unrelated code changes).
  const expand = () => {
    while (level.length > 0) {
      const next = new Map();
      for (const entry of level) {
        for (const field of fieldSymbols(ctx, entry.symbol)) {
          const reason = `${entry.name}.${memberName(ctx, field)}`;
          for (const named of namedTypesIn(ctx, checker.getTypeOfSymbol(field))) {
            if (!OPTION_NAME.test(named.symbol.name) || found.has(named.decl)) continue;
            const seen = next.get(named.decl);
            if (!seen || byCodeUnit(reason, seen.reason) < 0) next.set(named.decl, { named, reason });
          }
        }
      }
      level = [];
      for (const { named, reason } of next.values()) add(named, reason);
    }
  };
  expand();

  const documented = documentedTypes(ctx, pageTexts);
  if ([...documented].some((decl) => !found.has(decl))) {
    // The same breadth-first order over every named type public API hands a reader.
    const reached = new Map();
    let wave = new Map();
    const offer = (target, into) => {
      const key = target.named.decl;
      if (reached.has(key)) return;
      const seen = into.get(key);
      if (!seen || byCodeUnit(target.path, seen.path) < 0) into.set(key, target);
    };
    for (const entry of found.values()) wave.set(entry.decl, { named: entry, path: entry.name });
    for (const { signature, at } of entries) {
      for (const parameter of signature.getParameters()) for (const target of reachableNamed(ctx, checker.getTypeOfSymbol(parameter), at(parameterLabel(parameter)))) offer(target, wave);
      for (const target of reachableNamed(ctx, awaitedType(ctx, checker.getReturnTypeOfSignature(signature)), `${at("")} result`)) offer(target, wave);
    }
    while (wave.size > 0) {
      for (const [key, target] of wave) reached.set(key, target);
      const next = new Map();
      for (const target of wave.values()) {
        const name = target.named.symbol.name;
        const declared = checker.getDeclaredTypeOfSymbol(target.named.symbol);
        for (const field of fieldSymbols(ctx, target.named.symbol)) {
          for (const hit of reachableNamed(ctx, checker.getTypeOfSymbol(field), `${name}.${memberName(ctx, field)}`)) offer(hit, next);
        }
        // A named function type (`type ToolApprovalHandler = (request) => …`) hands over its parameters and result.
        for (const signature of declared.getCallSignatures()) {
          for (const parameter of signature.getParameters()) for (const hit of reachableNamed(ctx, checker.getTypeOfSymbol(parameter), `${name}(${parameterLabel(parameter)})`)) offer(hit, next);
          for (const hit of reachableNamed(ctx, awaitedType(ctx, checker.getReturnTypeOfSignature(signature)), `${name}()`)) offer(hit, next);
        }
      }
      wave = next;
    }
    const regionTypes = [...reached.values()].filter((target) => documented.has(target.named.decl) && !found.has(target.named.decl));
    regionTypes.sort((left, right) => byCodeUnit(left.path, right.path));
    for (const target of regionTypes) add(target.named, `${target.path} (documented by a fields region)`);
    expand();
  }

  const types = [...found.values()].map((entry) => ({ ...entry, module: publicModule(ctx, entry.decl), declaredIn: relative(ctx, entry.decl.getSourceFile().fileName) }));
  const counts = new Map();
  for (const type of types) counts.set(type.name, (counts.get(type.name) ?? 0) + 1);
  for (const type of types) type.id = counts.get(type.name) > 1 ? `${type.module ?? type.declaredIn}#${type.name}` : type.name;
  types.sort((left, right) => byCodeUnit(left.id, right.id));
  return { types, problems };
}

function declaringType(ctx, field) {
  let node = field.declarations?.[0];
  while (node && !ctx.ts.isInterfaceDeclaration(node) && !ctx.ts.isTypeAliasDeclaration(node)) node = node.parent;
  return node;
}

/** The JSON form of the list: seeds as written, then one entry per type with its field names. */
export function serializeOptionTypes(ctx, seeds, types) {
  return stableJson({
    generator: `scripts/docs/${SCRIPT}`,
    about:
      "Public option types the options-coverage gate requires a fields table for. `seeds` is hand-written; " +
      "`types` is computed from it (run the generator, never edit by hand). A field listed as an object was " +
      "declared on another type (`from`, in `in`).",
    seeds,
    counts: { types: types.length, fields: types.reduce((sum, type) => sum + fieldSymbols(ctx, type.symbol).length, 0) },
    types: types.map((type) => ({
      id: type.id,
      name: type.name,
      module: type.module,
      declaredIn: type.declaredIn,
      reachedFrom: type.reachedFrom,
      fields: fieldSymbols(ctx, type.symbol).map((field) => {
        const owner = declaringType(ctx, field);
        const name = memberName(ctx, field);
        if (!owner || owner === type.decl || !isOwnFile(ctx, owner.getSourceFile().fileName)) return name;
        return { name, from: owner.name.text, in: relative(ctx, owner.getSourceFile().fileName) };
      })
    }))
  });
}

// ── One field's cells ─────────────────────────────────────────────────────────────────────────────

function documentation(ctx, field) {
  // A property the checker merged from the members of a union (`A & ({ key } | { token })`) has no
  // comment of its own: read the first of its declarations that has one.
  let parts = field.getDocumentationComment(ctx.checker);
  let tagSource = field;
  if (parts.length === 0) {
    for (const decl of field.declarations ?? []) {
      const own = decl.name && ctx.checker.getSymbolAtLocation(decl.name);
      const candidate = own && own !== field ? own.getDocumentationComment(ctx.checker) : [];
      if (candidate.length > 0) {
        parts = candidate;
        tagSource = own;
        break;
      }
    }
  }
  // `{@link X}` arrives as link("{@link ") / linkName|linkText / link("}") parts: render `X`, or its label.
  let text = "";
  let link = null;
  for (const part of parts) {
    if (part.kind === "link" && part.text.startsWith("{@link")) link = { name: "", label: "" };
    else if (part.kind === "link" && link) {
      text += link.label.trim() || `\`${link.name.trim()}\``;
      link = null;
    } else if (link) link[part.kind === "linkName" || !link.name ? "name" : "label"] += part.text;
    else text += part.text;
  }
  const tags = tagSource.getJsDocTags(ctx.checker).map((tag) => ({ name: tag.name, text: ctx.ts.displayPartsToString(tag.text ?? []).trim() }));
  return { text: text.trim(), tags };
}

export function summaryOf(doc) {
  const summary = doc.text.split(/\n\s*\n/)[0].replace(/\s+/g, " ").trim();
  const deprecated = doc.tags.find((tag) => tag.name === "deprecated");
  if (deprecated) return `Deprecated${deprecated.text ? `: ${deprecated.text.replace(/\s+/g, " ")}` : "."} ${summary}`.trim();
  return summary;
}

/**
 * A default stated in TSDoc: the tag, else an unconditional "Default `x`" / "Defaults to `x`" /
 * "default is `x`" / "default: `x`". The bare form after an article names a thing, not a value:
 * "Options for the default `psql` bridge", "the default `MemoryGraphSpecificityPolicy` applies".
 * Without the article it states a value, units and all: "timeout, default `30000` milliseconds".
 */
export function documentedDefault(doc) {
  const tag = doc.tags.find((candidate) => candidate.name === "default" || candidate.name === "defaultValue");
  if (tag && tag.text) return tag.text.replace(/^`+|`+$/g, "").trim();
  const prose = /(^|[\s(])[Dd]efault(s)?(\s+to|\s+is|:)?\s+`([^`\n]+)`([^.;\n]{0,40})/.exec(doc.text);
  if (!prose) return undefined;
  const after = prose[5].trim();
  if (/^(?:when|unless|if|for|on|in|except|only|while|until|per|or)\b/i.test(after)) return undefined;
  const before = doc.text.slice(0, prose.index + prose[1].length);
  if (!prose[2] && !prose[3] && /\b(?:the|a|an)\s+$/i.test(before)) return undefined;
  return prose[4];
}

function literalText(ctx, expression, hops = 0) {
  const { ts } = ctx;
  let node = expression;
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression?.(node)) node = node.expression;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return JSON.stringify(node.text);
  if (ts.isNumericLiteral(node)) return node.text;
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) return `-${node.operand.text}`;
  if ([ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind)) return node.getText();
  if (ts.isArrayLiteralExpression(node) && node.elements.length === 0) return "[]";
  if (ts.isObjectLiteralExpression(node) && node.properties.length === 0) return "{}";
  if (ts.isIdentifier(node) && hops === 0) {
    const decl = resolveAlias(ctx, ctx.checker.getSymbolAtLocation(node))?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer && ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) return literalText(ctx, decl.initializer, 1);
  }
  return NON_LITERAL;
}

/** A function-like node that is part of the public API: an exported function, or a non-private member of an exported class. */
function isPublicFunction(ctx, node) {
  const { ts } = ctx;
  const { byDecl } = exportsIndex(ctx);
  if (ts.isFunctionDeclaration(node)) return byDecl.has(node);
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && ts.isVariableDeclaration(node.parent)) return byDecl.has(node.parent);
  if ((ts.isConstructorDeclaration(node) || ts.isMethodDeclaration(node)) && ts.isClassDeclaration(node.parent)) {
    const hidden = ts.getCombinedModifierFlags(node) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected);
    return byDecl.has(node.parent) && !hidden;
  }
  return false;
}

/**
 * decl → field → Set of default texts. Only public entry points count (isPublicFunction), and only
 * these forms, each of which states "the value this field takes when it is omitted":
 *   f({ field = x }: T)   const { field = x } = param   const field = param.field ?? x   { field: param.field ?? x }
 * `param.field` there may be an own-field read of the same field, `ownField(param, "field")` or
 * `declaredField(param, "field")` (OWN_FIELD_READS, with a string-literal key), which states the same default.
 * A `??` anywhere else (`(param.tools ?? []).map(...)`) is a local fallback, not the field's default.
 */
function implementationDefaults(ctx, names) {
  if (ctx.defaults) return ctx.defaults;
  const { ts, checker } = ctx;
  const index = new Map();
  const record = (targets, field, expression) => {
    for (const target of targets) {
      if (!index.has(target)) index.set(target, new Map());
      const fields = index.get(target);
      if (!fields.has(field)) fields.set(field, new Set());
      fields.get(field).add(literalText(ctx, expression));
    }
  };
  const targetsOf = (typeNode, out = []) => {
    if (ts.isUnionTypeNode(typeNode)) for (const member of typeNode.types) targetsOf(member, out);
    else if (ts.isParenthesizedTypeNode(typeNode)) targetsOf(typeNode.type, out);
    else if (ts.isTypeReferenceNode(typeNode)) {
      const name = ts.isIdentifier(typeNode.typeName) ? typeNode.typeName.text : typeNode.typeName.right.text;
      if (["Readonly", "Partial"].includes(name) && typeNode.typeArguments?.length === 1) return targetsOf(typeNode.typeArguments[0], out);
      if (!names.has(name)) return out;
      const decl = typeDeclaration(ctx, resolveAlias(ctx, checker.getSymbolAtLocation(typeNode.typeName)));
      if (decl) out.push(decl);
    }
    return out;
  };
  const bindingDefaults = (pattern, targets) => {
    for (const element of pattern.elements) {
      const key = element.propertyName ?? element.name;
      if (element.initializer && !element.dotDotDotToken && (ts.isIdentifier(key) || ts.isStringLiteral(key))) record(targets, key.text, element.initializer);
    }
  };
  const scanBody = (body, parameter, targets) => {
    const isParameter = (node) => ts.isIdentifier(node) && checker.getSymbolAtLocation(node) === parameter;
    // The field an expression reads off the parameter: `param.field`, or `ownField(param, "field")` / `declaredField(param, "field")`.
    const fieldRead = (expression) => {
      if (ts.isPropertyAccessExpression(expression)) return isParameter(expression.expression) ? expression.name.text : undefined;
      if (!ts.isCallExpression(expression) || !ts.isIdentifier(expression.expression) || !OWN_FIELD_READS.has(expression.expression.text)) return undefined;
      const [value, key, ...rest] = expression.arguments;
      return rest.length === 0 && value && key && isParameter(value) && ts.isStringLiteralLike(key) ? key.text : undefined;
    };
    const coalesced = (expression) =>
      expression && ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        ? fieldRead(expression.left)
        : undefined;
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && isParameter(node.initializer)) bindingDefaults(node.name, targets);
      const field = (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) && ts.isIdentifier(node.name) ? coalesced(node.initializer) : undefined;
      if (field !== undefined && field === node.name.text) record(targets, field, node.initializer.right);
      if (!ts.isFunctionLike(node) || node === body) ts.forEachChild(node, visit);
    };
    visit(body);
  };
  const visit = (node) => {
    if (ts.isFunctionLike(node) && node.parameters && isPublicFunction(ctx, node)) {
      for (const parameter of node.parameters) {
        const targets = parameter.type ? targetsOf(parameter.type) : [];
        if (targets.length === 0) continue;
        if (ts.isObjectBindingPattern(parameter.name)) bindingDefaults(parameter.name, targets);
        else if (ts.isIdentifier(parameter.name) && node.body) scanBody(node.body, checker.getSymbolAtLocation(parameter.name), targets);
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const source of ctx.program.getSourceFiles()) if (isOwnFile(ctx, source.fileName)) visit(source);
  ctx.defaults = index;
  return index;
}

/** A documented default that names a constant reads as the constant's literal value, when it has one. */
function constantValue(ctx, text) {
  if (!/^[A-Za-z_$][\w$]*$/.test(text)) return text;
  for (const candidate of exportsIndex(ctx).byName.get(text) ?? []) {
    const decl = candidate.symbol.valueDeclaration;
    if (decl && ctx.ts.isVariableDeclaration(decl) && decl.initializer) {
      const value = literalText(ctx, decl.initializer, 1);
      if (value !== NON_LITERAL) return value;
    }
  }
  return text;
}

function fieldDefault(ctx, owner, field, doc, names) {
  if (!(field.flags & ctx.ts.SymbolFlags.Optional)) return undefined;
  const documented = documentedDefault(doc);
  if (documented !== undefined) return constantValue(ctx, documented);
  const index = implementationDefaults(ctx, names);
  const values = new Set();
  for (const decl of new Set([owner, declaringType(ctx, field)])) for (const value of index.get(decl)?.get(field.name) ?? []) values.add(value);
  return values.size === 1 && !values.has(NON_LITERAL) ? [...values][0] : undefined;
}

// ── Type cells ────────────────────────────────────────────────────────────────────────────────────

const flat = (text) => text.replace(/\s+/g, " ").replace(/\breadonly\s+/g, "").trim();

/** Literal texts of a type node that is (an alias of) a union of literals, in source order; else undefined. */
function literalMembers(ctx, typeNode, depth = 0) {
  const { ts } = ctx;
  if (depth > 6) return undefined;
  if (ts.isParenthesizedTypeNode(typeNode)) return literalMembers(ctx, typeNode.type, depth + 1);
  if (ts.isLiteralTypeNode(typeNode)) return [flat(typeNode.getText())];
  if (ts.isUnionTypeNode(typeNode)) {
    const all = typeNode.types.map((member) => literalMembers(ctx, member, depth + 1));
    return all.every(Boolean) ? all.flat() : undefined;
  }
  const alias = referencedAlias(ctx, typeNode);
  if (alias) return literalMembers(ctx, alias.type, depth + 1);
  if (ts.isIndexedAccessTypeNode(typeNode) && ts.isLiteralTypeNode(typeNode.indexType) && ts.isStringLiteral(typeNode.indexType.literal)) {
    // `SandboxPolicy["mode"]`: read the property's own type node, so the literals keep source order.
    const property = ctx.checker.getPropertyOfType(ctx.checker.getTypeFromTypeNode(typeNode.objectType), typeNode.indexType.literal.text);
    const decl = property?.declarations?.[0];
    if (decl && (ts.isPropertySignature(decl) || ts.isPropertyDeclaration(decl)) && decl.type) return literalMembers(ctx, decl.type, depth + 1);
  }
  if (ts.isIndexedAccessTypeNode(typeNode) || ts.isTypeQueryNode(typeNode) || ts.isTypeOperatorNode(typeNode) || (ts.isTypeReferenceNode(typeNode) && typeNode.typeArguments)) {
    // `keyof typeof X`, `Extract<Role, "system" | "user">` and the like: no literal syntax to read, so
    // ask the checker. Its union order follows type ids, which depend on what was checked first, so
    // sort to keep the output stable.
    const type = ctx.checker.getTypeFromTypeNode(typeNode);
    const members = type.isUnion() ? type.types : [type];
    if (members.every((member) => member.isLiteral() || member.flags & ts.TypeFlags.BooleanLiteral)) return members.map((member) => ctx.checker.typeToString(member)).sort(byCodeUnit);
  }
  return undefined;
}

/** `string`, `number` or `boolean` when a type reference names an alias of one (`AgentId = string`). */
function primitiveAlias(ctx, typeNode, depth = 0) {
  const alias = referencedAlias(ctx, typeNode);
  if (!alias || depth > 6) return undefined;
  const { ts } = ctx;
  if ([ts.SyntaxKind.StringKeyword, ts.SyntaxKind.NumberKeyword, ts.SyntaxKind.BooleanKeyword].includes(alias.type.kind)) return alias.type.getText();
  return primitiveAlias(ctx, alias.type, depth + 1);
}

function signatureSummary(parameters) {
  const short = `(${parameters.map((parameter) => parameter.name.getText()).join(", ")}) => …`;
  return short.length <= LONG_TYPE ? short : "(…) => …";
}

function summarise(ctx, typeNode) {
  const { ts } = ctx;
  if (ts.isFunctionTypeNode(typeNode)) return signatureSummary(typeNode.parameters);
  if (ts.isTypeLiteralNode(typeNode)) {
    const keys = typeNode.members.map((member) => member.name?.getText()).filter(Boolean);
    for (let count = keys.length; count > 0; count -= 1) {
      const text = `{ ${keys.slice(0, count).join(", ")}${count < keys.length ? ", …" : ""} }`;
      if (text.length <= LONG_TYPE) return text;
    }
    return "{ … }";
  }
  if (ts.isTypeReferenceNode(typeNode)) return `${typeNode.typeName.getText()}<…>`;
  return `${flat(typeNode.getText()).slice(0, LONG_TYPE - 3)}…`;
}

/** An alias (no type parameters) that a type reference names, when it is one. */
function referencedAlias(ctx, typeNode) {
  if (!ctx.ts.isTypeReferenceNode(typeNode) || typeNode.typeArguments) return undefined;
  const decl = typeDeclaration(ctx, resolveAlias(ctx, ctx.checker.getSymbolAtLocation(typeNode.typeName)));
  return decl && ctx.ts.isTypeAliasDeclaration(decl) && !decl.typeParameters ? decl : undefined;
}

/**
 * The members of a rendered union, split at each ` | ` outside a code span. A member that is itself
 * an alias of a union renders as one joined string (`string | JsonValue` gives `string`, then
 * JsonValue's own `string` | `number` | …); splitting it lets the caller drop the repeats.
 */
export function unionMembers(rendered) {
  const parts = [];
  let start = 0;
  let fence = 0;
  for (let index = 0; index < rendered.length; index += 1) {
    if (rendered[index] === "`") {
      let run = 1;
      while (rendered[index + run] === "`") run += 1;
      if (fence === 0) fence = run;
      else if (fence === run) fence = 0;
      index += run - 1;
    } else if (fence === 0 && rendered.startsWith(" | ", index)) {
      parts.push(rendered.slice(start, index));
      start = index + 3;
      index += 2;
    }
  }
  parts.push(rendered.slice(start));
  return parts;
}

function renderUnion(ctx, members, links, optional, depth) {
  const { ts } = ctx;
  const parts = [];
  for (const member of members) {
    if (member.kind === ts.SyntaxKind.UndefinedKeyword && optional) continue;
    const literals = literalMembers(ctx, member);
    if (literals) parts.push(...literals.map((literal) => inlineCode(literal)));
    else parts.push(...unionMembers(renderTypeNode(ctx, member, links, false, depth + 1)));
  }
  const yes = inlineCode("true");
  const no = inlineCode("false");
  if (parts.includes(yes) && parts.includes(no)) {
    parts[Math.min(parts.indexOf(yes), parts.indexOf(no))] = inlineCode("boolean");
    parts.splice(parts.lastIndexOf(parts.includes(yes) ? yes : no), 1);
  }
  return [...new Set(parts)].join(" | ");
}

/** Markdown for one field's type, from its declared type node. */
function renderTypeNode(ctx, typeNode, links, optional = false, depth = 0) {
  const { ts } = ctx;
  if (!typeNode) return inlineCode("unknown");
  if (ts.isParenthesizedTypeNode(typeNode)) return renderTypeNode(ctx, typeNode.type, links, optional, depth);
  if (ts.isTypeOperatorNode(typeNode) && typeNode.operator === ts.SyntaxKind.ReadonlyKeyword) return renderTypeNode(ctx, typeNode.type, links, optional, depth);
  if (ts.isUnionTypeNode(typeNode)) return renderUnion(ctx, typeNode.types, links, optional, depth);
  const literals = literalMembers(ctx, typeNode);
  if (literals) return literals.map((literal) => inlineCode(literal)).join(" | ");
  if (ts.isArrayTypeNode(typeNode)) {
    const elementLiterals = literalMembers(ctx, typeNode.elementType);
    if (elementLiterals) return inlineCode(`(${elementLiterals.join(" | ")})[]`);
    const element = namedReference(ctx, typeNode.elementType);
    if (element) return links.type(element, `${flat(typeNode.elementType.getText())}[]`);
    const primitiveElement = primitiveAlias(ctx, typeNode.elementType);
    if (primitiveElement) return inlineCode(`${primitiveElement}[]`);
  }
  const named = namedReference(ctx, typeNode);
  if (named) return links.type(named, flat(typeNode.getText()));
  const primitive = primitiveAlias(ctx, typeNode);
  if (primitive) return inlineCode(primitive);
  const alias = referencedAlias(ctx, typeNode);
  // An alias of a union reads as its members, so the choices are on the page (one level per alias).
  if (alias && ts.isUnionTypeNode(alias.type) && depth < 3) return renderUnion(ctx, alias.type.types, links, optional, depth);
  const text = flat(typeNode.getText());
  return inlineCode(text.length <= LONG_TYPE ? text : summarise(ctx, typeNode));
}

/** The own interface or object alias a type reference resolves to (through aliases), if any. */
function namedReference(ctx, typeNode) {
  return ctx.ts.isTypeReferenceNode(typeNode) ? namedOwnType(ctx, ctx.checker.getTypeFromTypeNode(typeNode)) : undefined;
}

// ── Tables ────────────────────────────────────────────────────────────────────────────────────────

/** The rows of a type's table, as plain data (the renderer and the tests read these). */
export function fieldRows(ctx, symbol, { links, names }) {
  const { ts, checker } = ctx;
  const owner = typeDeclaration(ctx, symbol);
  const rows = [];
  const type = checker.getDeclaredTypeOfSymbol(symbol);
  for (const field of checker.getPropertiesOfType(type)) {
    const decl = field.declarations?.[0];
    const doc = documentation(ctx, field);
    const typeNode = decl && (ts.isPropertySignature(decl) || ts.isPropertyDeclaration(decl)) ? decl.type : undefined;
    const optional = Boolean(field.flags & ts.SymbolFlags.Optional);
    let rendered;
    if (typeNode) rendered = renderTypeNode(ctx, typeNode, links, optional);
    else if (decl && (ts.isMethodSignature(decl) || ts.isMethodDeclaration(decl))) {
      const text = flat(`(${decl.parameters.map((parameter) => parameter.getText()).join(", ")}) => ${decl.type?.getText() ?? "unknown"}`);
      rendered = inlineCode(text.length <= LONG_TYPE ? text : signatureSummary(decl.parameters));
    } else rendered = inlineCode(flat(checker.typeToString(checker.getTypeOfSymbol(field))));
    rows.push({
      name: memberName(ctx, field),
      type: rendered,
      required: !optional,
      default: fieldDefault(ctx, owner, field, doc, names),
      description: summaryOf(doc),
      declaredAt: decl ? `${relative(ctx, decl.getSourceFile().fileName)}:${decl.getSourceFile().getLineAndCharacterOfPosition(decl.getStart()).line + 1}` : undefined
    });
  }
  for (const info of checker.getIndexInfosOfType(type)) {
    rows.push({ name: `[key: ${checker.typeToString(info.keyType)}]`, type: inlineCode(flat(checker.typeToString(info.type))), required: false, default: undefined, description: "" });
  }
  return rows;
}

export function renderTable(rows) {
  if (rows.length === 0) return "_This type has no fields._";
  const lines = ["| Name | Type | Required | Default | Description |", "| --- | --- | --- | --- | --- |"];
  for (const row of rows) {
    const cells = [inlineCode(row.name), row.type, row.required ? "Yes" : "No", row.default === undefined ? NO_VALUE : inlineCode(row.default), row.description || NO_VALUE];
    lines.push(`| ${cells.map(tableCell).join(" | ")} |`);
  }
  return lines.join("\n");
}

/** Resolve a region's ref to a type symbol: `module#Name`, a list id, or a unique exported name. */
export function resolveRegionRef(ctx, ref, listed) {
  const entry = listed.find((type) => type.id === ref);
  if (entry) return { symbol: entry.symbol };
  const hash = ref.lastIndexOf("#");
  if (hash > 0) {
    const symbol = resolveExport(ctx, ref.slice(0, hash), ref.slice(hash + 1));
    return typeDeclaration(ctx, symbol) ? { symbol } : { error: `${ref} is not an exported interface or type alias` };
  }
  const decls = new Map();
  for (const candidate of exportsIndex(ctx).byName.get(ref) ?? []) {
    const decl = typeDeclaration(ctx, candidate.symbol);
    if (decl && !decls.has(decl)) decls.set(decl, candidate);
  }
  if (decls.size === 1) return { symbol: [...decls.values()][0].symbol };
  if (decls.size > 1) return { error: `${ref} names ${decls.size} exported types; write <module>#${ref} (${[...decls.values()].map((candidate) => candidate.importPath).join(", ")})` };
  return { error: `${ref} is not an exported interface or type alias` };
}

// ── The run ───────────────────────────────────────────────────────────────────────────────────────

/** Regenerate (or, with `check`, verify) the list and the regions. Returns outputs, problems and counts. */
export async function runGenerator({ root = REPO_ROOT, check = false, paths, includes, report = false } = {}) {
  const typesPath = path.join(root, TYPES_FILE);
  if (!existsSync(typesPath)) throw new Error(`${TYPES_FILE} is missing; it holds the hand-written seeds`);
  const seeds = JSON.parse(readFileSync(typesPath, "utf8")).seeds ?? {};
  const pages = await sitePages(root, { includes });
  const texts = new Map(pages.map((page) => [page, readFileSync(path.join(root, page), "utf8")]));
  const ctx = createOptionsProgram(root);
  const { types, problems } = computeOptionTypes(ctx, seeds, [...texts.values()]);
  const outputs = paths ? [] : [writeOutput(typesPath, serializeOptionTypes(ctx, seeds, types), { check })];

  const regions = [];
  const malformed = new Set();
  for (const [page, text] of texts) {
    const found = findRegions(text);
    for (const problem of found.problems) problems.push(`${page}:${problem.line}: ${problem.message}`);
    if (found.problems.length > 0) malformed.add(page);
    const anchors = await headingAnchors(text);
    for (const region of found.regions) {
      const resolved = resolveRegionRef(ctx, region.ref, types);
      if (resolved.error) problems.push(`${page}:${region.start + 1}: ${resolved.error}`);
      else regions.push({ page, region, decl: typeDeclaration(ctx, resolved.symbol), symbol: resolved.symbol, anchor: anchors.filter((anchor) => anchor.line < region.start).at(-1)?.id });
    }
  }
  // A type's link target: its region on the linking page when that page has one, else its first region.
  const home = new Map();
  const homes = new Map();
  for (const entry of regions) {
    if (!home.has(entry.decl)) home.set(entry.decl, entry);
    homes.set(entry.decl, [...(homes.get(entry.decl) ?? []), entry]);
  }
  const names = new Set([...types.map((type) => type.name), ...regions.map((entry) => entry.symbol.name)]);
  const selected = paths ? new Set(paths) : null;
  for (const wanted of selected ?? []) if (!texts.has(wanted)) problems.push(`--paths ${wanted} is not a site page`);

  for (const [page, text] of texts) {
    if ((selected && !selected.has(page)) || malformed.has(page)) continue;
    const mine = new Map(regions.filter((entry) => entry.page === page).map((entry) => [entry.region.start, entry]));
    if (mine.size === 0) continue;
    const links = {
      type: (named, label) => {
        const target = homes.get(named.decl)?.find((entry) => entry.page === page) ?? home.get(named.decl);
        if (!target) return inlineCode(label);
        const file = target.page === page ? "" : path.posix.relative(path.posix.dirname(page), target.page);
        const href = `${file}${target.anchor ? `#${target.anchor}` : ""}`;
        return href ? `[${inlineCode(label)}](${href})` : inlineCode(label);
      }
    };
    // A region whose ref did not resolve keeps its body; its problem is already reported.
    const next = fillRegions(text, (region) => (mine.has(region.start) ? renderTable(fieldRows(ctx, mine.get(region.start).symbol, { links, names })) : null));
    outputs.push(writeOutput(path.join(root, page), next, { check }));
  }

  const gaps = [];
  const seen = new Set();
  for (const type of types) {
    for (const row of fieldRows(ctx, type.symbol, { links: { type: (named, label) => label }, names })) {
      if (row.description || !row.declaredAt || seen.has(row.declaredAt)) continue;
      seen.add(row.declaredAt);
      gaps.push(`${row.declaredAt}  ${type.name}.${row.name}`);
    }
  }
  const fields = new Set(types.flatMap((type) => fieldSymbols(ctx, type.symbol).map((field) => field.declarations?.[0]))).size;
  return { outputs, problems, types, regions, gaps: report ? gaps : undefined, summary: `${types.length} listed types, ${fields} distinct field declarations, ${gaps.length} without a TSDoc summary; ${regions.length} fields regions` };
}

function parseArgs(argv) {
  const value = (flag) => {
    const at = argv.indexOf(flag);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const paths = value("--paths");
  return { check: argv.includes("--check"), quiet: argv.includes("--quiet"), report: argv.includes("--report"), paths: paths ? paths.split(",").filter(Boolean) : undefined, root: value("--root") };
}

async function main(argv) {
  const args = parseArgs(argv);
  const result = await runGenerator({ ...args, root: args.root ? path.resolve(args.root) : REPO_ROOT });
  for (const gap of result.gaps ?? []) process.stdout.write(`tsdoc-gap ${gap}\n`);
  finishOutputs(SCRIPT, result.outputs, args, result.summary);
  if (result.problems.length > 0) {
    for (const problem of result.problems) process.stderr.write(`${SCRIPT}: ${problem}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${SCRIPT}: ${error.stack ?? error}\n`);
    process.exitCode = 2;
  });
}
