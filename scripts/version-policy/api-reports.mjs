#!/usr/bin/env node
/**
 * API Extractor reports for every entry point of every shipped library (UP-03).
 *
 *   node scripts/version-policy/api-reports.mjs --check     fail when a committed report differs
 *   node scripts/version-policy/api-reports.mjs --update    rewrite the committed reports
 *          [--package @omega/sdk ...] [--temp <dir>] [--json <file>]
 *
 * Needs the libraries built (`.d.ts` in each `dist/`) and API Extractor installed in its own
 * lockfile: `npm ci --ignore-scripts --prefix tools/api-extractor`.
 *
 * One report per `package.json` `exports` subpath that has types, at
 * `api-reports/<package>/<entry>.api.md`. Each run of API Extractor reads the built declarations,
 * with `includeForgottenExports` on, so a type that an exported signature reaches is in the report
 * even when the entry point does not export it: a change to its shape is then visible. One
 * TypeScript program per package is shared across its entry points (`CompilerState`).
 *
 * API Extractor writes only to a scratch directory (`--temp`, default a new directory under the OS
 * temp dir, removed afterwards); this script compares and copies, so `--check` never edits a file.
 */

import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { REPO_ROOT, REPORTS_DIRECTORY, STABILITY_FILE, packageDirectory, readJson, reportPath, stabilityEntries, typedEntries, validateStabilityShape } from "./lib/policy.mjs";
import { checkVersioningSummary, updateVersioningSummary } from "./versioning-page.mjs";

export const TOOL_DIRECTORY = "tools/api-extractor";

function loadApiExtractor(root) {
  const manifest = path.join(root, TOOL_DIRECTORY, "package.json");
  const require = createRequire(manifest);
  try {
    return require("@microsoft/api-extractor");
  } catch {
    throw new Error(`API Extractor is not installed; run: npm ci --ignore-scripts --prefix ${TOOL_DIRECTORY}`);
  }
}

/** The repository's own compiler options, with Node's types found from the package and the root. */
function compilerOptions(root, packageDir) {
  const base = readJson(root, "tsconfig.base.json").compilerOptions ?? {};
  const { declaration, declarationMap, sourceMap, ...rest } = base;
  return {
    ...rest,
    types: ["node"],
    typeRoots: [path.join(root, packageDir, "node_modules", "@types"), path.join(root, "node_modules", "@types")]
  };
}

/** Generate every report of one package into `outDir`; returns Map entry -> report text. */
export function generatePackageReports(root, packageName, entries, outDir, apiExtractor) {
  const { Extractor, ExtractorConfig, CompilerState } = apiExtractor;
  const packageDir = packageDirectory(packageName);
  const projectFolder = path.join(root, packageDir);
  const missing = entries.filter(({ types }) => !existsSync(path.join(projectFolder, types)));
  if (missing.length) {
    throw new Error(`${packageName}: ${missing.map(({ types }) => types).join(", ")} not built; run: pnpm --filter ${packageName}... build`);
  }
  const options = compilerOptions(root, packageDir);
  const reports = new Map();
  let compilerState;
  for (const { entry, types } of entries) {
    const reportFileName = path.basename(reportPath(packageName, entry), ".api.md");
    const reportFolder = path.join(outDir, packageName.split("/").pop());
    const config = ExtractorConfig.prepare({
      configObject: {
        projectFolder,
        mainEntryPointFilePath: path.join(projectFolder, types),
        compiler: { overrideTsconfig: { compilerOptions: options, files: entries.map(({ types: file }) => path.join(projectFolder, file)) } },
        apiReport: { enabled: true, reportFolder, reportTempFolder: path.join(reportFolder, ".tmp"), reportFileName, includeForgottenExports: true },
        docModel: { enabled: false },
        dtsRollup: { enabled: false },
        tsdocMetadata: { enabled: false },
        newlineKind: "lf",
        messages: {
          compilerMessageReporting: { default: { logLevel: "error" } },
          extractorMessageReporting: { default: { logLevel: "none", addToApiReportFile: false } },
          tsdocMessageReporting: { default: { logLevel: "none" } }
        }
      },
      configObjectFullPath: path.join(projectFolder, "api-extractor.json"),
      packageJsonFullPath: path.join(projectFolder, "package.json")
    });
    compilerState ??= CompilerState.create(config, { additionalEntryPoints: entries.map(({ types: file }) => path.join(projectFolder, file)) });
    const errors = [];
    const result = Extractor.invoke(config, {
      localBuild: true,
      compilerState,
      showVerboseMessages: false,
      messageCallback(message) {
        if (message.logLevel === "error") errors.push(`${message.sourceFilePath ?? ""}:${message.sourceFileLine ?? ""} ${message.text}`);
        message.handled = true;
      }
    });
    if (!result.succeeded || errors.length) {
      throw new Error(`${packageName} ${entry}: API Extractor failed (${result.errorCount} errors)\n  ${errors.slice(0, 10).join("\n  ")}`);
    }
    const file = path.join(reportFolder, `${reportFileName}.api.md`);
    reports.set(entry, readFileSync(file, "utf8").replace(/\r\n/g, "\n"));
  }
  return reports;
}

/** Committed report files under api-reports/, repo-relative. */
function committedReports(root) {
  const directory = path.join(root, REPORTS_DIRECTORY);
  if (!existsSync(directory)) return [];
  const files = [];
  for (const packageDir of readdirSync(directory, { withFileTypes: true })) {
    if (!packageDir.isDirectory()) continue;
    for (const name of readdirSync(path.join(directory, packageDir.name))) {
      if (name.endsWith(".api.md")) files.push(`${REPORTS_DIRECTORY}/${packageDir.name}/${name}`);
    }
  }
  return files.sort();
}

/**
 * Generate all reports and compare them with the committed ones. Returns
 * { expected: Map file -> text, stale: [file], missing: [file], extra: [file] }.
 */
export function compareReports(root, { packages, temp, apiExtractor = loadApiExtractor(root) } = {}) {
  const config = readJson(root, STABILITY_FILE);
  const problems = validateStabilityShape(config);
  if (problems.length) throw new Error(problems.join("\n"));
  const tiers = stabilityEntries(config);
  const selected = Object.keys(config.packages).filter((name) => !packages?.length || packages.includes(name));
  const scratch = temp ? path.resolve(temp) : mkdtempSync(path.join(os.tmpdir(), "omega-api-reports-"));
  mkdirSync(scratch, { recursive: true });
  const expected = new Map();
  try {
    for (const packageName of selected) {
      const entries = typedEntries(root, packageName);
      const untiered = entries.filter(({ entry }) => !tiers.has(`${packageName}|${entry}`));
      if (untiered.length) throw new Error(`${packageName}: ${untiered.map(({ entry }) => entry).join(", ")} have no tier in ${STABILITY_FILE}; run node scripts/version-policy/check-export-stability.mjs`);
      const reports = generatePackageReports(root, packageName, entries, scratch, apiExtractor);
      for (const [entry, text] of reports) expected.set(reportPath(packageName, entry), text);
    }
  } finally {
    if (!temp) rmSync(scratch, { recursive: true, force: true });
  }
  const selectedDirs = new Set(selected.map((name) => `${REPORTS_DIRECTORY}/${name.split("/").pop()}/`));
  const committed = committedReports(root).filter((file) => [...selectedDirs].some((prefix) => file.startsWith(prefix)) || !packages?.length);
  const stale = [];
  const missing = [];
  for (const [file, text] of expected) {
    const full = path.join(root, file);
    if (!existsSync(full)) missing.push(file);
    else if (readFileSync(full, "utf8").replace(/\r\n/g, "\n") !== text) stale.push(file);
  }
  const extra = committed.filter((file) => !expected.has(file));
  return { expected, stale, missing, extra };
}

export function applyReports(root, { expected, stale, missing, extra }) {
  for (const file of [...stale, ...missing]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), expected.get(file));
  }
  for (const file of extra) rmSync(path.join(root, file));
}

/**
 * The update step: write the reports, then rewrite the stability summary that the versioning page
 * shows from them (versioning-page.mjs), so a change of exports updates the page in the same commit.
 * `--check` fails when that summary disagrees with the committed reports.
 */
export async function updateReports(root, result) {
  applyReports(root, result);
  return updateVersioningSummary(root);
}

async function main() {
  const { values } = parseArgs({
    options: {
      check: { type: "boolean", default: false },
      update: { type: "boolean", default: false },
      package: { type: "string", multiple: true },
      temp: { type: "string" },
      json: { type: "string" },
      root: { type: "string" }
    }
  });
  if (values.check === values.update) {
    process.stderr.write("usage: api-reports.mjs --check | --update [--package <name>] [--temp <dir>] [--json <file>]\n");
    process.exit(2);
  }
  const root = values.root ? path.resolve(values.root) : REPO_ROOT;
  const started = Date.now();
  const result = compareReports(root, { packages: values.package, temp: values.temp });
  const summary = {
    reports: result.expected.size,
    stale: result.stale,
    missing: result.missing,
    extra: result.extra,
    seconds: Math.round((Date.now() - started) / 100) / 10
  };
  const changed = result.stale.length + result.missing.length + result.extra.length;
  if (values.update) {
    const page = await updateReports(root, result);
    if (values.json) writeFileSync(values.json, `${JSON.stringify({ ...summary, versioningSummary: page.rewritten ? "rewritten" : "current" }, null, 2)}\n`);
    process.stdout.write(`api-reports: ${result.expected.size} reports; wrote ${result.stale.length + result.missing.length}, removed ${result.extra.length} (${summary.seconds}s)\n`);
    process.stdout.write(`api-reports: ${page.rewritten ? "rewrote" : "kept"} the stability summary at ${page.file}:${page.line}\n`);
    return;
  }
  const pageProblem = await checkVersioningSummary(root);
  if (values.json) writeFileSync(values.json, `${JSON.stringify({ ...summary, versioningSummary: pageProblem ? "stale" : "current" }, null, 2)}\n`);
  if (changed === 0 && !pageProblem) {
    process.stdout.write(`api-reports: ${result.expected.size} reports match the built declarations (${summary.seconds}s)\n`);
    return;
  }
  for (const file of result.stale) process.stdout.write(`stale    ${file}\n`);
  for (const file of result.missing) process.stdout.write(`missing  ${file}\n`);
  for (const file of result.extra) process.stdout.write(`extra    ${file}\n`);
  if (changed > 0) process.stdout.write(`api-reports: ${changed} of ${result.expected.size} reports differ from the built declarations. Run node scripts/version-policy/api-reports.mjs --update, review the diff, and add a changeset (.changeset/README.md).\n`);
  else process.stdout.write(`api-reports: ${result.expected.size} reports match the built declarations (${summary.seconds}s)\n`);
  if (pageProblem) process.stdout.write(`api-reports: ${pageProblem}\n`);
  process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`api-reports: ${error.message}\n`);
    process.exit(2);
  });
}
