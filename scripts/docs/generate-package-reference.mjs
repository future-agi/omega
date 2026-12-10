#!/usr/bin/env node
/**
 * Generate docs/public-docs/reference/packages/<name>.md: one export reference page for each workspace
 * package that has no reference page of its own (every package but core, memory, sdk and cli).
 *
 *   node scripts/docs/generate-package-reference.mjs            # write the pages
 *   node scripts/docs/generate-package-reference.mjs --check    # exit 1 if a page is out of date
 *
 * Where the facts come from.
 *   - The entry points are the package's "exports" map; each `./dist/x.js` maps to `src/x.ts`, and its
 *     summary is that file's leading comment.
 *   - The value exports of each entry point come from importing the built module in a child process
 *     (run `pnpm build` first). Each name is followed through `export … from` hops to its declaration,
 *     and its summary is the first sentence of the doc comment above it.
 *   - "Documented in" lists the docs pages that link to the package's reference page.
 *   - Availability comes from release/distribution.json and optional release/npm-publish-receipts.json.
 *     An absent receipts file means { "version": 1, "receipts": [] }; coordinates alone are not receipts.
 *     Receipt schema: { "version": 1, "receipts": [{ "package": "<published npm name>",
 *       "version": "<exact semver>", "registry": "<http(s) registry URL>",
 *       "publishedAt": "<UTC ISO timestamp, e.g. YYYY-MM-DDTHH:mm:ssZ>" }] }.
 *     Keep at most one receipt per published name (replace it for a new release). Names must match
 *     publishedNpmName, not workspace names; old/unshipped names do not authorize an install.
 *     Registry URLs must be credential-free, shell-safe and carry no query or fragment. Timestamps
 *     may include three-digit milliseconds. Malformed or ambiguous inputs fail rather than imply
 *     availability. This generator reads receipts only; it never queries or publishes to a registry.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  REPO_ROOT,
  fence,
  finishOutputs,
  generatedBanner,
  inlineCode,
  parseGeneratorArgs,
  readDataFile,
  repoRelative,
  tableCell,
  writeOutput
} from "./lib.mjs";
import { findDeclaration, firstSentence, jsdocAbove, leadingModuleComment } from "./generate-sdk-reference.mjs";
import { INTERNAL_PACKAGE_DIRS } from "../lib/internal-packages.mjs";
import { installSteps, loadDistribution, publishedNpmName } from "../release/coordinates.mjs";

const SCRIPT = "generate-package-reference.mjs";
const DOCS = path.join(REPO_ROOT, "docs", "public-docs");
const OUT_DIR = path.join(DOCS, "reference", "packages");
/**
 * Packages with no page here: those documented by their own reference pages (sdk-api.md, memory-api.md,
 * cli.md), and the internal, unpublished ones (scripts/lib/internal-packages.mjs), which no public page
 * documents.
 */
export const EXCLUDED_PACKAGES = new Set(["core", "memory", "sdk", "cli", ...INTERNAL_PACKAGE_DIRS]);

export function referencedPackages() {
  const root = path.join(REPO_ROOT, "packages");
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !EXCLUDED_PACKAGES.has(entry.name))
    .map((entry) => ({ dir: path.join(root, entry.name), slug: entry.name }))
    .filter((pkg) => existsSync(path.join(pkg.dir, "package.json")))
    .map((pkg) => ({ ...pkg, manifest: JSON.parse(readFileSync(path.join(pkg.dir, "package.json"), "utf8")) }))
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

function exportTarget(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") return value.import ?? value.node ?? value.default;
  return undefined;
}

/** The package's entry points: import path, built file and source file. */
export function entryPoints(pkg) {
  const exportsMap = pkg.manifest.exports ?? { ".": pkg.manifest.main ?? "./dist/index.js" };
  const entries = [];
  for (const [key, value] of Object.entries(exportsMap)) {
    const target = exportTarget(value);
    if (typeof target !== "string" || !/\.m?js$/.test(target) || key.includes("*")) continue;
    const relative = target.replace(/^\.\//, "");
    // A plain-ESM package with no build step (`./src/x.mjs`) is its own source.
    const source = relative.endsWith(".mjs") && existsSync(path.join(pkg.dir, relative))
      ? path.join(pkg.dir, relative)
      : ["ts", "tsx"]
          .map((extension) => path.join(pkg.dir, relative.replace(/^dist\//, "src/").replace(/\.js$/, `.${extension}`)))
          .find((candidate) => existsSync(candidate));
    entries.push({
      importPath: key === "." ? pkg.manifest.name : `${pkg.manifest.name}/${key.replace(/^\.\//, "")}`,
      built: path.join(pkg.dir, relative),
      source
    });
  }
  return entries;
}

/** Import every built entry point in one child process; returns { [file]: { names } | { error } }. */
function runtimeExports(files) {
  const script = `
const out = {};
for (const file of ${JSON.stringify(files)}) {
  try { const m = await import(file); out[file] = { names: Object.keys(m).sort(), kinds: Object.fromEntries(Object.keys(m).map((k) => [k, typeof m[k]])) }; }
  catch (error) { out[file] = { error: String(error && error.message || error).split("\\n")[0] }; }
}
process.stdout.write(JSON.stringify(out), () => process.exit(0));
`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 1 << 28,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", OMEGA_NO_UPDATE_CHECK: "1", OMEGA_OFFLINE: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" }
  });
  if (result.status !== 0) throw new Error(`importing built modules failed (status ${result.status}): ${(result.stderr ?? "").slice(0, 400)}`);
  return JSON.parse(result.stdout);
}

/** First sentence of a doc comment, with `file.ts:12`-style line references reduced to the file name. */
function summaryOf(text) {
  return text === undefined ? undefined : firstSentence(text).replace(/`([^`\s]+\.[a-z]+):\d+(?:-\d+)?`/g, "`$1`");
}

/** Every docs page (other than the package pages) that links to this package's reference page. */
export function pagesLinkingTo(slug, docsRoot = DOCS) {
  const target = path.join(docsRoot, "reference", "packages", `${slug}.md`);
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "site" && full !== path.join(docsRoot, "reference", "packages")) walk(full);
        continue;
      }
      if (!entry.name.endsWith(".md")) continue;
      const text = readFileSync(full, "utf8");
      const linked = [...text.matchAll(/\]\(([^)#\s]+\.md)(?:#[^)]*)?\)/g)].some((match) => path.resolve(path.dirname(full), match[1]) === target);
      if (!linked) continue;
      const title = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? path.basename(full, ".md");
      found.push({ title, href: path.relative(path.dirname(target), full).split(path.sep).join("/") });
    }
  };
  walk(docsRoot);
  return found.sort((a, b) => a.href.localeCompare(b.href));
}

const VERSION_NUMBER = "(?:0|[1-9]\\d*)";
const PRERELEASE_ID = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
const EXACT_VERSION = new RegExp(`^${VERSION_NUMBER}\\.${VERSION_NUMBER}\\.${VERSION_NUMBER}(?:-${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`);

/** Read availability inputs once per generation. Only a missing receipts file means no receipts. */
export function loadPackagePublication(root = REPO_ROOT) {
  const distribution = loadDistribution(path.join(root, "release", "distribution.json"));
  const file = path.join(root, "release", "npm-publish-receipts.json");
  const fail = (reason) => { throw new Error(`${file}: ${reason}`); };
  let document = { version: 1, receipts: [] };
  try {
    document = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") fail(`cannot read receipts: ${error.message}`);
  }
  if (document?.version !== 1 || !Array.isArray(document.receipts)) fail("expected { version: 1, receipts: [...] }");
  const seen = new Set();
  for (const [index, receipt] of document.receipts.entries()) {
    const invalid = (field) => fail(`receipts[${index}]: invalid ${field}`);
    if (typeof receipt?.package !== "string" || !/^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(receipt.package)) invalid("package");
    if (typeof receipt.version !== "string" || !EXACT_VERSION.test(receipt.version)) invalid("version (must be exact semver)");
    let registry;
    try { registry = new URL(receipt.registry); } catch { invalid("registry"); }
    // These URLs are emitted verbatim by installSteps; exclude shell syntax as well as credentials.
    if (typeof receipt.registry !== "string" || !/^https?:\/\/[a-zA-Z0-9:/._~%-]+$/.test(receipt.registry) ||
        !["https:", "http:"].includes(registry.protocol) || registry.username || registry.password || registry.search || registry.hash) invalid("registry");
    if (typeof receipt.publishedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(receipt.publishedAt) ||
        !Number.isFinite(Date.parse(receipt.publishedAt)) ||
        new Date(receipt.publishedAt).toISOString().replace(/\.000Z$/, "Z") !== receipt.publishedAt.replace(/\.000Z$/, "Z")) invalid("publishedAt");
    if (seen.has(receipt.package)) fail(`receipts[${index}]: duplicate package receipt`);
    seen.add(receipt.package);
  }
  return { distribution, receipts: document.receipts };
}

/** Unshipped workspace packages that reach users inside the CLI bundle, and the command that runs them. */
const BUNDLED_IN_CLI = new Map([
  ["@omega/agent-server", "omega serve"],
  ["@omega/studio", "omega dev"],
  ["@omega/hub", "omega hub"]
]);

function packageAvailability(pkg, { distribution, receipts }) {
  const name = pkg.manifest.name;
  const summaries = "Summaries are quoted from the source; a dash means the declaration has no doc comment yet.";
  const isCli = name === distribution.ship.cli;
  if (!isCli && !distribution.ship.libraries.includes(name)) {
    const workspacePath = repoRelative(pkg.dir);
    const bundledCommand = BUNDLED_IN_CLI.get(name);
    if (bundledCommand !== undefined) {
      return `${inlineCode(workspacePath)} is not published as a package of its own: it ships inside the Omega CLI, which runs it as ${inlineCode(bundledCommand)}. ${summaries}`;
    }
    return `${inlineCode(workspacePath)} is ${pkg.manifest.private === true ? "`private: true` and not published to npm" : "a workspace package"}: ${pkg.manifest.scripts?.build ? `build it from source with ${inlineCode(`pnpm --filter ./${workspacePath} build`)}` : "it is plain JavaScript with no build step, used from a checkout"}. ${summaries}`;
  }
  const published = publishedNpmName(distribution, name);
  const receipt = receipts.find((entry) => entry.package === published);
  if (!receipt) return `The npm coordinate is ${inlineCode(published)}. This checkout has no publication receipt for it; see [Installation](../../get-started/installation.md) for installation instructions. ${summaries}`;
  // Reuse the shared registry setup, but not its unpinned CLI install or CLI-only help command.
  const steps = installSteps(distribution, { registry: receipt.registry }).steps.filter((step) => step.startsWith("npm config set "));
  steps.push(`npm install ${isCli ? "-g " : ""}${published}@${receipt.version}`);
  return `Publication receipt: ${inlineCode(`${published}@${receipt.version}`)} at ${inlineCode(receipt.registry)} (${receipt.publishedAt}). ${summaries}\n\n${fence("sh", steps.join("\n"))}`;
}

export function renderPackagePage(pkg, entries, runtime, documentedIn, notes = [], publication = loadPackagePublication()) {
  const isShipped = pkg.manifest.name === publication.distribution.ship.cli || publication.distribution.ship.libraries.includes(pkg.manifest.name);
  const name = isShipped ? pkg.manifest.name : repoRelative(pkg.dir);
  const entryLabel = (entry) => isShipped ? entry.importPath : repoRelative(entry.built);
  const out = [`# ${name}`, `<!-- page: type=reference status=ready package=${isShipped ? name : pkg.slug} -->`, ""];
  out.push(generatedBanner(SCRIPT, "Regenerate it with `node scripts/docs/generate-package-reference.mjs` after `pnpm build`."), "");
  if (typeof pkg.manifest.description === "string" && pkg.manifest.description.trim().length > 0) {
    out.push(pkg.manifest.description.trim(), "");
  }
  out.push(packageAvailability(pkg, publication), "");
  out.push("## Entry points", "", "| Import path | Summary | Source | Built file | Values |", "| --- | --- | --- | --- | --- |");
  for (const entry of entries) {
    const text = entry.source !== undefined ? readFileSync(entry.source, "utf8") : undefined;
    const summary = (text !== undefined ? summaryOf(leadingModuleComment(text)) : undefined) ?? "No module comment.";
    const loaded = runtime[entry.built];
    const values = loaded?.names !== undefined ? String(loaded.names.length) : "not built";
    const source = entry.source !== undefined ? inlineCode(repoRelative(entry.source)) : "—";
    out.push(`| ${inlineCode(entryLabel(entry))} | ${tableCell(summary)} | ${source} | ${inlineCode(repoRelative(entry.built))} | ${values} |`);
  }
  out.push("");
  const bins = Object.entries(pkg.manifest.bin ?? {});
  if (bins.length > 0) {
    out.push("## Commands", "", "Installing the package puts these commands on the `PATH`:", "", "| Command | Entry file |", "| --- | --- |");
    for (const [command, file] of bins) out.push(`| ${inlineCode(command)} | ${inlineCode(repoRelative(path.join(pkg.dir, String(file))))} |`);
    out.push("");
  }
  for (const entry of entries) {
    const loaded = runtime[entry.built];
    out.push(`## ${inlineCode(entryLabel(entry))} value exports`, "");
    if (loaded?.names === undefined) {
      out.push(`The built module could not be imported${loaded?.error !== undefined ? `: ${inlineCode(loaded.error)}` : ""}. Run \`pnpm build\`, then regenerate this page.`, "");
      continue;
    }
    if (loaded.names.length === 0) {
      out.push("This entry point exports types only.", "");
      continue;
    }
    out.push("| Export | Kind | Summary | Declared in |", "| --- | --- | --- | --- |");
    for (const exported of loaded.names) {
      const declaration = entry.source !== undefined ? findDeclaration(exported, entry.source) : undefined;
      const kind = declaration?.kind ?? loaded.kinds?.[exported] ?? "value";
      let summary;
      if (declaration !== undefined) {
        summary = summaryOf(jsdocAbove(readFileSync(path.join(REPO_ROOT, declaration.file), "utf8"), declaration.line));
      }
      out.push(`| ${inlineCode(exported)} | ${kind} | ${tableCell(summary ?? "—")} | ${declaration !== undefined ? inlineCode(declaration.file) : "—"} |`);
    }
    out.push("");
  }
  out.push("## Documented in", "");
  if (documentedIn.length === 0) {
    out.push("No guide page links here yet.", "");
  } else {
    for (const page of documentedIn) out.push(`- [${page.title}](${page.href})`);
    out.push("");
  }
  for (const note of notes) out.push(note, "");
  return `${out.join("\n").replace(/\n+$/, "")}\n`;
}

function main() {
  const options = parseGeneratorArgs(process.argv.slice(2));
  const publication = loadPackagePublication();
  const packages = referencedPackages().map((pkg) => ({ pkg, entries: entryPoints(pkg) }));
  const runtime = runtimeExports(packages.flatMap(({ entries }) => entries.map((entry) => entry.built)));
  const notes = readDataFile("package-reference-notes.json");
  const outputs = packages.map(({ pkg, entries }) =>
    writeOutput(
      path.join(OUT_DIR, `${pkg.slug}.md`),
      renderPackagePage(pkg, entries, runtime, pagesLinkingTo(pkg.slug), notes[pkg.slug] ?? [], publication),
      options
    )
  );
  const unbuilt = Object.values(runtime).filter((value) => value.names === undefined).length;
  finishOutputs(SCRIPT, outputs, options, `${packages.length} package pages, ${unbuilt} entry point(s) not importable`);
}

if (process.argv[1]?.endsWith(SCRIPT)) main();
