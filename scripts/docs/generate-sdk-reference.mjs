#!/usr/bin/env node
/**
 * Generate docs/public-docs/reference/sdk-api.md: the public value exports of @omega/sdk and the
 * subpath exports of @omega/core, each with a one-line summary taken from the source.
 *
 *   node scripts/docs/generate-sdk-reference.mjs            # write the page and the exports JSON
 *   node scripts/docs/generate-sdk-reference.mjs --check    # exit 1 if either is out of date
 *
 * Where the facts come from.
 *   - The SDK list is `PUBLIC_SDK_VALUE_EXPORTS` in packages/sdk/src/surface.ts (surface.test.ts asserts
 *     the facade exports exactly those names). Each name is followed from packages/sdk/src/index.ts
 *     through `export … from` and `export *` hops to the file that declares it; the summary is the
 *     first sentence of the JSDoc block directly above that declaration.
 *   - The core list is the "exports" map of packages/core/package.json. Each entry's `./dist/x.js` maps
 *     to `packages/core/src/x.ts`; the summary is that file's leading comment, or, for a file that
 *     only re-exports, the module it re-exports. The value-export count comes from importing the
 *     built module in a child process (packages/core/dist must exist).
 *   - SDK names that need a hosted Omega server are listed in scripts/docs/sdk-ee-exports.json.
 *
 * Also writes scripts/docs/sdk-reference.exports.json: resolution chains, the value names of every core
 * subpath, and any drift between the SDK manifest and the built facade.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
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

const SCRIPT = "generate-sdk-reference.mjs";
const PAGE = path.join(REPO_ROOT, "docs", "public-docs", "reference", "sdk-api.md");
const EXPORTS_JSON = path.join(REPO_ROOT, "scripts", "docs", "sdk-reference.exports.json");
const SDK_SRC = path.join(REPO_ROOT, "packages", "sdk", "src");
const CORE_DIR = path.join(REPO_ROOT, "packages", "core");
const EE_DATA_FILE = "sdk-ee-exports.json";
const MAX_HOPS = 12;

// ── Workspace package resolution ──────────────────────────────────────────────────────────────────

function workspacePackages() {
  const byName = new Map();
  const root = path.join(REPO_ROOT, "packages");
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(root, entry.name, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (manifest.name) byName.set(manifest.name, { dir: path.join(root, entry.name), manifest });
  }
  return byName;
}

const PACKAGES = workspacePackages();

function exportTarget(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") return value.import ?? value.node ?? value.default ?? value.types;
  return undefined;
}

/** `./dist/a/b.js` → `<pkg>/src/a/b.ts` (or `.tsx`, or `/index.ts`), when that file exists. */
function distToSource(pkgDir, target) {
  if (typeof target !== "string") return undefined;
  const relative = target.replace(/^\.\//, "").replace(/^dist\//, "src/").replace(/\.d\.ts$/, ".ts").replace(/\.js$/, ".ts");
  const candidates = [relative, relative.replace(/\.ts$/, ".tsx"), relative.replace(/\.ts$/, "/index.ts")];
  for (const candidate of candidates) {
    const absolute = path.join(pkgDir, candidate);
    if (existsSync(absolute)) return absolute;
  }
  return undefined;
}

/** Resolve an import specifier written in `fromFile` to a source file in this repository. */
export function resolveSpecifier(fromFile, specifier) {
  if (specifier.startsWith(".")) {
    const base = path.resolve(path.dirname(fromFile), specifier).replace(/\.js$/, "");
    for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
      if (existsSync(candidate)) return candidate;
    }
    return undefined;
  }
  const match = /^(@[^/]+\/[^/]+|[^@/][^/]*)(?:\/(.+))?$/.exec(specifier);
  if (!match) return undefined;
  const pkg = PACKAGES.get(match[1]);
  if (!pkg) return undefined;
  const key = match[2] ? `./${match[2]}` : ".";
  const target = exportTarget(pkg.manifest.exports?.[key]) ?? (key === "." ? pkg.manifest.main : undefined);
  return distToSource(pkg.dir, target);
}

// ── Following an export to its declaration ───────────────────────────────────────────────────────

const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

/** Parse `export { a, b as c, type d } from "x"` / `import { … } from "x"` clauses in a file. */
function namedClauses(text, keyword) {
  const pattern = new RegExp(`(?:^|\\n)\\s*${keyword}\\s+(?:type\\s+)?\\{([^}]*)\\}\\s*(?:from\\s*["']([^"']+)["'])?`, "g");
  const clauses = [];
  for (const match of text.matchAll(pattern)) {
    const specs = match[1]
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0 && !part.startsWith("//"))
      .map((part) => {
        const cleaned = part.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "").trim();
        const typeOnly = /^type\s+/.test(cleaned);
        const [local, exported] = cleaned.replace(/^type\s+/, "").split(/\s+as\s+/).map((value) => value.trim());
        return { local, exported: exported ?? local, typeOnly };
      });
    clauses.push({ specs, from: match[2], index: match.index });
  }
  return clauses;
}

const DECLARATION = (name) =>
  new RegExp(
    `^[ \\t]*export[ \\t]+(?:declare[ \\t]+)?(?:abstract[ \\t]+)?(?:async[ \\t]+)?(function\\*?|class|const|let|var|enum)[ \\t]+${escapeRe(name)}\\b`,
    "m"
  );
const LOCAL_DECLARATION = (name) =>
  new RegExp(`^[ \\t]*(?:declare[ \\t]+)?(?:abstract[ \\t]+)?(?:async[ \\t]+)?(function\\*?|class|const|let|var|enum)[ \\t]+${escapeRe(name)}\\b`, "m");

/**
 * Follow `name` from `file` to its declaration. Returns { file, line, kind, chain } or undefined.
 * `chain` lists every file visited, so a reader can check the hop sequence.
 */
export function findDeclaration(name, file, chain = [], seen = new Set()) {
  const key = `${file}#${name}`;
  if (seen.has(key) || chain.length > MAX_HOPS || !existsSync(file)) return undefined;
  seen.add(key);
  const text = readFileSync(file, "utf8");
  const here = [...chain, repoRelative(file)];

  const direct = DECLARATION(name).exec(text);
  if (direct) return { file: repoRelative(file), line: lineOf(text, direct.index), kind: direct[1].replace("*", ""), chain: here };

  for (const clause of namedClauses(text, "export")) {
    const spec = clause.specs.find((candidate) => candidate.exported === name && !candidate.typeOnly);
    if (!spec) continue;
    if (clause.from) {
      const next = resolveSpecifier(file, clause.from);
      if (next) return findDeclaration(spec.local, next, here, seen);
      return undefined;
    }
    // `export { local as name }` of something declared or imported in this file.
    const local = LOCAL_DECLARATION(spec.local).exec(text);
    if (local) return { file: repoRelative(file), line: lineOf(text, local.index), kind: local[1].replace("*", ""), chain: here };
    for (const imported of namedClauses(text, "import")) {
      const source = imported.specs.find((candidate) => candidate.exported === spec.local);
      if (source && imported.from) {
        const next = resolveSpecifier(file, imported.from);
        if (next) return findDeclaration(source.local, next, here, seen);
      }
    }
  }

  for (const match of text.matchAll(/(?:^|\n)\s*export\s+\*\s+from\s+["']([^"']+)["']/g)) {
    const next = resolveSpecifier(file, match[1]);
    if (!next) continue;
    const found = findDeclaration(name, next, here, seen);
    if (found) return found;
  }
  return undefined;
}

// ── Doc comments ──────────────────────────────────────────────────────────────────────────────────

function cleanDocText(lines) {
  return lines
    .join("\n")
    .replace(/\{@link(?:code|plain)?\s+([^}|\s]+)(?:[\s|][^}]*)?\}/g, "`$1`")
    .split(/\n\s*\n/)[0]
    .split("\n")
    // A JSDoc tag line (`@param x`), not a package name that happens to open a line (`@omega/sdk …`).
    .filter((line) => !/^\s*@[A-Za-z]+(?:\s|$)/.test(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * First sentence of a paragraph, not fooled by `e.g.`, `i.e.`, `vs.` or a dotted identifier. A first
 * sentence too short to say anything ("Compatibility shim.") brings the next one with it.
 */
export function firstSentence(text) {
  const masked = text.replace(/\b(e\.g|i\.e|etc|vs|cf)\./gi, (match) => match.replace(/\./g, "\u0000"));
  const sentence = /^(.+?[.!?])(?=\s+[A-Z(`"'*]|\s*$)/;
  const first = sentence.exec(masked);
  let result = first ? first[1] : masked;
  if (first && result.length < 40) {
    const second = sentence.exec(masked.slice(first[0].length).trimStart());
    if (second) result = `${result} ${second[1]}`;
  }
  return result.replace(/\u0000/g, ".").trim();
}

/** The JSDoc block that ends on the line directly above `line` (1-based), as text. */
export function jsdocAbove(text, line) {
  const lines = text.split("\n");
  let end = line - 2;
  while (end >= 0 && /^\s*@\w+/.test(lines[end]) && !/\*\//.test(lines[end])) end -= 1; // decorators
  if (end < 0 || !/\*\/\s*$/.test(lines[end])) return undefined;
  let start = end;
  while (start >= 0 && !/\/\*\*/.test(lines[start])) start -= 1;
  if (start < 0) return undefined;
  const body = lines
    .slice(start, end + 1)
    .map((value) => value.replace(/^\s*\/\*\*\s?/, "").replace(/\s*\*\/\s*$/, "").replace(/^\s*\*\s?/, ""));
  const cleaned = cleanDocText(body);
  return cleaned.length > 0 ? cleaned : undefined;
}

/** The comment a module opens with (`/** … *\/` or a run of `//` lines), before its first statement. */
export function leadingModuleComment(text) {
  const lines = text.split("\n");
  let index = 0;
  // Blank lines and one-line type imports/re-exports may come before the module's comment.
  while (index < lines.length && (lines[index].trim() === "" || /^\s*(?:import|export)\s+type\b.*;\s*$/.test(lines[index]))) index += 1;
  if (index >= lines.length) return undefined;
  if (/^\s*\/\*\*?/.test(lines[index])) {
    const body = [];
    for (; index < lines.length; index += 1) {
      body.push(lines[index].replace(/^\s*\/\*\*?\s?/, "").replace(/\s*\*\/\s*$/, "").replace(/^\s*\*\s?/, ""));
      if (/\*\//.test(lines[index])) break;
    }
    return cleanDocText(body) || undefined;
  }
  if (/^\s*\/\//.test(lines[index])) {
    const body = [];
    for (; index < lines.length && /^\s*\/\//.test(lines[index]); index += 1) body.push(lines[index].replace(/^\s*\/\/\s?/, ""));
    return cleanDocText(body) || undefined;
  }
  return undefined;
}

/** When a module is nothing but `export * from` lines, the specifiers it re-exports. */
function reexportOnly(text) {
  const statements = text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
  const specifiers = [];
  for (const statement of statements) {
    const match = /^export\s+\*\s+from\s+["']([^"']+)["']$/.exec(statement);
    if (!match) return undefined;
    specifiers.push(match[1]);
  }
  return specifiers.length > 0 ? specifiers : undefined;
}

// ── Collecting the facts ──────────────────────────────────────────────────────────────────────────

export function readSdkManifest() {
  const text = readFileSync(path.join(SDK_SRC, "surface.ts"), "utf8");
  const match = /export const PUBLIC_SDK_VALUE_EXPORTS = \[([\s\S]*?)\] as const;/.exec(text);
  if (!match) throw new Error("packages/sdk/src/surface.ts no longer declares PUBLIC_SDK_VALUE_EXPORTS as a literal list");
  return {
    names: [...match[1].matchAll(/"([^"]+)"/g)].map((item) => item[1]),
    line: lineOf(text, match.index)
  };
}

function importFromFacade(name) {
  const index = path.join(SDK_SRC, "index.ts");
  const text = readFileSync(index, "utf8");
  for (const clause of namedClauses(text, "export")) {
    const spec = clause.specs.find((candidate) => candidate.exported === name && !candidate.typeOnly);
    if (spec) return { from: clause.from ?? "(local)", line: lineOf(text, clause.index + 1) };
  }
  // `export * from "./x.js"`: the name comes from the first such module that names it in its own export clauses.
  for (const star of text.matchAll(/(?:^|\n)\s*export\s+\*\s+from\s*["']([^"']+)["']/g)) {
    const target = resolveSpecifier(index, star[1]);
    const names = target ? namedClauses(readFileSync(target, "utf8"), "export") : [];
    if (names.some((clause) => clause.specs.some((candidate) => candidate.exported === name && !candidate.typeOnly))) {
      return { from: star[1], line: lineOf(text, star.index + 1) };
    }
  }
  return undefined;
}

/** The import paths among `specs` (`[importPath, builtFile]` pairs) whose built file does not exist. */
export function unbuiltEntryPoints(specs) {
  return specs.filter(([, file]) => !existsSync(file)).map(([importPath]) => importPath);
}

/** Import built modules in a child process and report their runtime value export names. */
function runtimeExports(specs) {
  const script = `
const out = {};
for (const [key, file] of ${JSON.stringify(specs)}) {
  try { out[key] = { names: Object.keys(await import(file)).sort() }; }
  catch (error) { out[key] = { error: String(error && error.message || error).split("\\n")[0] }; }
}
// Pipes are asynchronous on macOS: exit only once the write has drained, or the JSON is cut short.
process.stdout.write(JSON.stringify(out), () => process.exit(0));
`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 1 << 28,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", OMEGA_NO_UPDATE_CHECK: "1", OMEGA_OFFLINE: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" }
  });
  if (result.status !== 0) {
    throw new Error(`importing built modules failed (status ${result.status}): ${(result.stderr ?? "").slice(0, 400)}`);
  }
  return JSON.parse(result.stdout);
}

// ── Rendering ─────────────────────────────────────────────────────────────────────────────────────

function renderPage({ sdkRows, sdkSubpaths, manifestLine, coreRows, eeData, drift }) {
  const out = [];
  out.push("# SDK and core exports", "");
  out.push(generatedBanner(SCRIPT, "Regenerate it with `node scripts/docs/generate-sdk-reference.mjs` after `pnpm build`."), "");
  out.push(
    "This page lists what you can import: the runtime (value) exports of `@omega/sdk`, and every subpath that `@omega/core` exports. Summaries are quoted from the source. For an SDK export, the summary is the first sentence of the doc comment above its declaration, and **Declared at** cites that line. A dash means the declaration has no doc comment yet.",
    ""
  );
  out.push(
    sdkPublicationSentence(),
    "",
    "To import `@omega/sdk` by package name from a built checkout in your own project, [link the SDK package](../how-to/deploy/add-dataset-rows-in-bulk.md#install-the-typescript-sdk).",
    ""
  );

  out.push(
    "## Datasets on `RemoteAgentClient`", "",
    "Use `connect(url, { token }).datasets` with an `omega serve` server. `addRows(name, rows, { batchSize, idempotencyKey, signal })` sends JSON Lines to `/studio/v1/datasets/{name}/rows:bulk`. Save the upload ID (`idempotencyKey`, 1 to 200 visible ASCII characters) before sending; if omitted, the SDK generates one for that invocation. The SDK sends an `Idempotency-Key` for each batch and does not retry.", "",
    'The result names `protocol: "studio-datasets/1"` and `dataset`. `added` and `batches` count acknowledged rows and batches, `replayed` counts acknowledged batches that reused an earlier receipt, and `rows` is the total in the last acknowledged reply. `complete: true` has no errors; `complete: false` has one batch error with `batch`, `firstRow`, `rowCount`, `refused`, the upload ID in `idempotencyKey` and a plain `error` with `name`, `message`, `status`, `code` and `outcome`. `outcome` is `"refused"` or `"unknown"`; `status` is `null` when absent. `notSent` counts later rows and rows refused on this attempt, not rows of unknown outcome. Local validation has no batch metadata; a first-batch SDK error throws with batch metadata instead of returning progress.', "",
    "`get(name, { rows, signal })` reads the full dataset and applies the optional row filter on the client. For keyed replay, validation limits and the stored row shape, see [Add dataset rows in bulk](../how-to/deploy/add-dataset-rows-in-bulk.md).", ""
  );

  out.push("## `@omega/sdk` value exports", "");
  out.push(
    `\`@omega/sdk\` is a thin facade: most of its names are re-exports from \`@omega/core\`. The list is \`PUBLIC_SDK_VALUE_EXPORTS\` (\`packages/sdk/src/surface.ts:${manifestLine}\`), and \`packages/sdk/src/surface.test.ts\` checks that the facade exports exactly these ${sdkRows.length} names. The SDK's types are not listed here.`,
    ""
  );
  // The badge explains itself only where a listed name carries it.
  if (sdkRows.some((row) => eeData.exports?.[row.name]) || sdkSubpaths.some((row) => row.ee)) {
    out.push(
      `**Needs a hosted server** marks a name that talks to a hosted Omega server, which this repository does not ship. The list lives in \`scripts/docs/${EE_DATA_FILE}\`.`,
      ""
    );
  }
  if (drift.length > 0) {
    out.push(`> The built facade (\`packages/sdk/dist/index.js\`) and the manifest disagree: ${drift.map((name) => inlineCode(name)).join(", ")}. Rebuild, or see \`scripts/docs/sdk-reference.exports.json\`.`, "");
  }
  out.push("| Export | Kind | Summary | Imported from | Declared at |", "| --- | --- | --- | --- | --- |");
  for (const row of sdkRows) {
    const ee = eeData.exports?.[row.name];
    const summary = `${ee ? "**Needs a hosted server.** " : ""}${row.summary ?? "—"}`;
    out.push(
      `| ${inlineCode(row.name)} | ${tableCell(row.kind ?? "—")} | ${tableCell(summary)} | ${tableCell(row.from ? inlineCode(row.from) : "—")} | ${tableCell(row.declaredAt ? inlineCode(row.declaredAt) : "not found")} |`
    );
  }
  out.push("");

  if (sdkSubpaths.length > 0) {
    out.push("### Other `@omega/sdk` entry points", "");
    out.push("`packages/sdk/package.json` also exports these subpaths. Their names are not part of `PUBLIC_SDK_VALUE_EXPORTS`.", "");
    out.push("| Import path | Summary | Source | Values |", "| --- | --- | --- | --- |");
    for (const row of sdkSubpaths) {
      const summary = `${row.ee ? "**Needs a hosted server.** " : ""}${row.summary ?? row.ee ?? "—"}`;
      out.push(
        `| ${inlineCode(row.importPath)} | ${tableCell(summary)} | ${tableCell(row.source ? inlineCode(row.source) : "not found")} | ${tableCell(row.valueCount ?? "—")} |`
      );
    }
    out.push("");
  }

  out.push("## `@omega/core` subpath exports", "");
  out.push(
    `\`packages/core/package.json\` exports ${coreRows.length} entry points: the package root (\`@omega/core\`) and ${coreRows.length - 1} subpaths (\`@omega/core/<subpath>\`). **Values** is the number of runtime exports the built module has. A summary is the module's opening comment. A module that only re-exports another is summarised by that module's opening comment, or by what it re-exports. A module with no comment is summarised by a few of its value names.`,
    ""
  );
  out.push("| Import path | Summary | Source | Values |", "| --- | --- | --- | --- |");
  for (const row of coreRows) {
    out.push(
      `| ${inlineCode(row.importPath)} | ${tableCell(row.summary ?? "—")} | ${tableCell(row.source ? inlineCode(row.source) : "not found")} | ${tableCell(row.valueCount ?? row.error ?? "—")} |`
    );
  }
  out.push("");
  out.push(
    "Each subpath's value export names are listed in `scripts/docs/sdk-reference.exports.json`.",
    ""
  );
  return `${out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "")}\n`;
}

// ── Main ──────────────────────────────────────────────────────────────────────────────────────────

function main() {
  const options = parseGeneratorArgs(process.argv.slice(2));
  const eeData = readDataFile(EE_DATA_FILE);
  const manifest = readSdkManifest();

  const sdkRows = manifest.names.map((name) => {
    const facade = importFromFacade(name);
    const start = facade && facade.from !== "(local)" ? resolveSpecifier(path.join(SDK_SRC, "index.ts"), facade.from) : path.join(SDK_SRC, "index.ts");
    const found = start ? findDeclaration(name, start) : undefined;
    let summary;
    if (found) {
      const doc = jsdocAbove(readFileSync(path.join(REPO_ROOT, found.file), "utf8"), found.line);
      if (doc) summary = firstSentence(doc);
    }
    return {
      name,
      from: facade?.from,
      kind: found?.kind,
      summary,
      declaredAt: found ? `${found.file}:${found.line}` : undefined,
      chain: found?.chain ?? []
    };
  });

  const sdkDir = path.join(REPO_ROOT, "packages", "sdk");
  const sdkManifest = JSON.parse(readFileSync(path.join(sdkDir, "package.json"), "utf8"));
  const sdkSubpaths = Object.entries(sdkManifest.exports ?? {})
    .filter(([key]) => key !== ".")
    .map(([key, value]) => {
      const importPath = `@omega/sdk/${key.replace(/^\.\//, "")}`;
      const target = exportTarget(value);
      const sourceFile = distToSource(sdkDir, target);
      const doc = sourceFile ? leadingModuleComment(readFileSync(sourceFile, "utf8")) : undefined;
      return {
        importPath,
        source: sourceFile ? repoRelative(sourceFile) : undefined,
        summary: doc ? firstSentence(doc) : undefined,
        distFile: typeof target === "string" ? path.join(sdkDir, target) : undefined,
        ee: eeData.subpaths?.[key] ?? eeData.subpaths?.[importPath]
      };
    });

  const coreManifest = JSON.parse(readFileSync(path.join(CORE_DIR, "package.json"), "utf8"));
  const coreEntries = Object.entries(coreManifest.exports ?? {});
  const coreBase = coreRowsBase(coreEntries);
  const runtimeSpecs = [
    ["@omega/sdk", path.join(REPO_ROOT, "packages", "sdk", "dist", "index.js")],
    ...sdkSubpaths.filter((row) => row.distFile).map((row) => [row.importPath, row.distFile]),
    ...coreBase.filter((row) => row.distFile).map((row) => [row.importPath, row.distFile])
  ];
  const unbuilt = unbuiltEntryPoints(runtimeSpecs);
  if (unbuilt.length > 0) {
    // A page written from a partial build shows a dash or "not built" where a value count belongs.
    process.stderr.write(
      `${SCRIPT}: ${unbuilt.length} entry point(s) are not built: ${unbuilt.join(", ")}. Run pnpm build from the clone root; nothing was written or checked.\n`
    );
    process.exitCode = 1;
    return;
  }
  const runtime = runtimeExports(runtimeSpecs);

  const coreRows = coreBase.map((row) => {
    const result = runtime[row.importPath];
    if (row.summary === undefined && result?.names?.length > 0) {
      // No comment to quote: name a few of the values so the row still says what the module is for.
      const shown = result.names.slice(0, 5).map((name) => inlineCode(name)).join(", ");
      const rest = result.names.length - 5;
      row.summary = row.importPath === "@omega/core"
        ? "The package root."
        : `No module comment. Values include ${shown}${rest > 0 ? ` and ${rest} more` : ""}.`;
      row.summaryKind = "value names";
    }
    return {
      ...row,
      valueCount: result?.names ? String(result.names.length) : undefined,
      error: result?.error ? "import failed" : row.distFile && !existsSync(row.distFile) ? "not built" : undefined,
      names: result?.names ?? [],
      importError: result?.error
    };
  });

  const facadeNames = runtime["@omega/sdk"]?.names?.filter((name) => name !== "PUBLIC_SDK_VALUE_EXPORTS") ?? [];
  const manifestSet = new Set(manifest.names);
  const drift = runtime["@omega/sdk"]?.names
    ? [
        ...facadeNames.filter((name) => !manifestSet.has(name)).map((name) => `+${name}`),
        ...manifest.names.filter((name) => !facadeNames.includes(name)).map((name) => `-${name}`)
      ]
    : [];
  const eeUnknown = Object.keys(eeData.exports ?? {}).filter((name) => !manifestSet.has(name));

  const report = {
    generator: `scripts/docs/${SCRIPT}`,
    counts: {
      sdkValueExports: sdkRows.length,
      sdkWithSummary: sdkRows.filter((row) => row.summary).length,
      sdkDeclarationNotFound: sdkRows.filter((row) => !row.declaredAt).length,
      sdkEeLabelled: sdkRows.filter((row) => eeData.exports?.[row.name]).length,
      coreEntryPoints: coreRows.length,
      coreSubpaths: coreRows.filter((row) => row.importPath !== "@omega/core").length,
      coreWithModuleComment: coreRows.filter((row) => row.summaryKind === "module comment" || row.summaryKind === "re-exported module comment").length,
      coreImportFailures: coreRows.filter((row) => row.importError).length
    },
    sdkFacadeDrift: drift,
    sdkSubpaths: sdkSubpaths.map((row) => ({ importPath: row.importPath, source: row.source ?? null, summary: row.summary ?? null, valueCount: row.valueCount ?? null, ee: row.ee ?? null })),
    eeEntriesNotInManifest: eeUnknown,
    sdk: sdkRows.map((row) => ({ name: row.name, kind: row.kind ?? null, from: row.from ?? null, declaredAt: row.declaredAt ?? null, summary: row.summary ?? null, chain: row.chain })),
    core: coreRows.map((row) => ({
      importPath: row.importPath,
      source: row.source ?? null,
      summary: row.summary ?? null,
      summaryKind: row.summaryKind,
      valueCount: row.names.length,
      ...(row.importError ? { importError: row.importError } : {}),
      values: row.names
    }))
  };

  for (const row of sdkSubpaths) row.valueCount = runtime[row.importPath]?.names?.length;
  const page = renderPage({ sdkRows, sdkSubpaths, manifestLine: manifest.line, coreRows, eeData, drift });
  const outputs = [writeOutput(PAGE, page, options), writeOutput(EXPORTS_JSON, stableJson(report), options)];
  finishOutputs(
    SCRIPT,
    outputs,
    options,
    `${sdkRows.length} SDK value exports (${report.counts.sdkWithSummary} with a summary, ${report.counts.sdkEeLabelled} EE-labelled, ${report.counts.sdkDeclarationNotFound} unresolved), ${coreRows.length} core entry points (${report.counts.coreWithModuleComment} with a module comment, ${report.counts.coreImportFailures} import failures), facade drift: ${drift.length}`
  );
}

function coreRowsBase(entries) {
  return entries.map(([key, value]) => {
    const importPath = key === "." ? "@omega/core" : `@omega/core/${key.replace(/^\.\//, "")}`;
    const target = exportTarget(value);
    const sourceFile = distToSource(CORE_DIR, target);
    const distFile = typeof target === "string" ? path.join(CORE_DIR, target) : undefined;
    let summary;
    let summaryKind = "none";
    if (sourceFile) {
      const text = readFileSync(sourceFile, "utf8");
      const doc = leadingModuleComment(text);
      const reexports = reexportOnly(text);
      if (doc) {
        summary = firstSentence(doc);
        summaryKind = "module comment";
      } else if (reexports) {
        // A shim with no comment of its own: say what it re-exports, and borrow that module's comment.
        const targets = reexports.map((specifier) => resolveSpecifier(sourceFile, specifier));
        const via = targets.map((file, index) => inlineCode(file ? repoRelative(file) : reexports[index])).join(", ");
        const borrowed = targets.length === 1 && targets[0] ? leadingModuleComment(readFileSync(targets[0], "utf8")) : undefined;
        summary = borrowed ? `${firstSentence(borrowed)} (Re-exported from ${via}.)` : `Re-exports ${via}.`;
        summaryKind = borrowed ? "re-exported module comment" : "re-export";
      }
    }
    return { importPath, source: sourceFile ? repoRelative(sourceFile) : undefined, summary, summaryKind, distFile };
  });
}

if (process.argv[1]?.endsWith(SCRIPT)) main();

/**
 * The page's publication sentence, read from release/npm-publish-receipts.json exactly as the package pages read it
 * (`loadPackagePublication`): the SDK and core are called published only when both of their published npm names have a
 * receipt, with the receipt versions. Without both, the page names their npm coordinates and says this checkout has no
 * publication receipt for them. Choosing the first version (release/version-policy.json) is not publishing it.
 * Defined at the end, with its imports, so that no line above it moves.
 */
export function sdkPublicationSentence(publication = loadPackagePublication()) {
  const { distribution, receipts } = publication;
  const sdk = publishedNpmName(distribution, "@omega/sdk");
  const core = publishedNpmName(distribution, "@omega/core");
  const sdkReceipt = receipts.find((receipt) => receipt.package === sdk);
  const coreReceipt = receipts.find((receipt) => receipt.package === core);
  if (sdkReceipt !== undefined && coreReceipt !== undefined) {
    return `The SDK and core libraries are published as \`${sdk}\` (version \`${sdkReceipt.version}\`) and \`${core}\` (version \`${coreReceipt.version}\`). Install them in your project to import them by package name. The checkout-based examples can instead import a built file by path, such as \`packages/sdk/dist/index.js\`.`;
  }
  const only = sdkReceipt !== undefined ? [sdk, sdkReceipt, core] : coreReceipt !== undefined ? [core, coreReceipt, sdk] : undefined;
  if (only !== undefined) {
    return `The npm coordinates of the SDK and core libraries are \`${sdk}\` and \`${core}\`. This checkout has a publication receipt for \`${only[0]}\` (version \`${only[1].version}\`) but not for \`${only[2]}\`. From a built checkout you can also import a file by path, such as \`packages/sdk/dist/index.js\`.`;
  }
  return `The npm coordinates of the SDK and core libraries are \`${sdk}\` and \`${core}\`. This checkout has no publication receipt for either of them. From a built checkout you can also import a file by path, such as \`packages/sdk/dist/index.js\`.`;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { loadPackagePublication } from "./generate-package-reference.mjs";
import { publishedNpmName } from "../release/coordinates.mjs";
