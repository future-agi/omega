/**
 * @module gates/_runner
 *
 * The docs gates added for Docs v2 (spec 4.4, packet G1), and how `scripts/check-public-docs.mjs`
 * runs them. The file you are reading is the registry; the gates are the other modules here.
 *
 * DISCOVERED, NOT REGISTERED. Every `*.mjs` file directly in `scripts/docs/gates/` is a gate, except
 * names starting with `_` (helpers and data tools, like this one), `index.mjs` and `*.test.mjs`.
 * A gate module must export
 *
 *   export const gate = {
 *     name: "<the file name without .mjs>",   // the check name in reports and in --only
 *     description: "<one line>",
 *     async check(context, report) { ... }    // may be sync
 *   };
 *
 * A module without that export, or whose `name` differs from its file name, stops the run (exit 2):
 * a typo must not silently drop a gate. So a later check (B5's `diagram-ids.mjs`) is added by
 * dropping in a file; nothing here or in check-public-docs.mjs changes. Tests live beside the gate
 * as `<name>.test.mjs`; scripts/check-public-docs.test.mjs imports every one of them.
 *
 * `report(file, index, code, message, detail?)`: `file` is repo-relative, `index` the 0-based line,
 * `code` a kebab-case violation code. `detail.key` names what the violation is about (a tracker id,
 * a citation, an include target); the baseline matches on it, so give one that does not change
 * when unrelated lines move. `detail.severity: "warning"` reports without failing (stub pages,
 * pages not written yet); `--release` turns warnings into violations.
 *
 * The context a gate gets (built once per run):
 *   root, release, full (no --paths), lib (the checker's scanMarkdown, extractCitations, ...),
 *   pages       the pages to check: the selected files, or on a full run every scanned doc plus
 *               every site page, INCLUDE sources included (spec CR5.9: CONTRIBUTING, the ADRs and
 *               docs/memory render on the site, so the new gates read them),
 *   allPages, pageBySlug, pageByFile   every page, for lookups across pages,
 *   site        { includes, sources: [{ sourcePath, slug }], error? } from the site builder,
 *   exists(rel), isFile(rel), readText(rel), note(text), coverage() (see _coverage.mjs).
 * A page is `{ file, slug, text, lines, scan, meta, generated, stub }` (see _page.mjs).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyBaseline, DEFAULT_BASELINE, mergeTallies, readBaseline, recordedGates, shrinkBaseline, STALE_FAILS, tally, writeBaseline } from "./_baseline.mjs";
import { ciCoverage } from "./_coverage.mjs";
import { isGenerated, parseMeta } from "./_page.mjs";

const GATES_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = path.resolve(GATES_DIR, "../../..");
const SITE_PAGES = path.join(TOOL_ROOT, "docs/public-docs/site/pages.mjs");
const SITE_BUILD = "docs/public-docs/site/build.mjs";

/** Gate names, from file names alone (no import), so --only can be validated synchronously. */
export function gateFiles(directory = GATES_DIR) {
  let names = [];
  try {
    names = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".mjs"))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  return names.filter((name) => name !== "index.mjs" && !name.startsWith("_") && !name.endsWith(".test.mjs")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export const GATE_NAMES = gateFiles().map((name) => name.replace(/\.mjs$/, ""));

/** Import every gate module and check its contract. Throws on a module that breaks it. */
export async function loadGates(names = GATE_NAMES, directory = GATES_DIR) {
  const gates = [];
  for (const name of names) {
    const file = `scripts/docs/gates/${name}.mjs`;
    const module = await import(pathToFileURL(path.join(directory, `${name}.mjs`)).href);
    const gate = module.gate;
    if (gate === null || typeof gate !== "object") throw new Error(`${file} must export \`gate\` (every module in scripts/docs/gates/ is a gate; name a helper _${name}.mjs)`);
    if (gate.name !== name) throw new Error(`${file}: gate.name is ${JSON.stringify(gate.name)}; it must be the file name, ${JSON.stringify(name)}`);
    if (typeof gate.check !== "function") throw new Error(`${file}: gate.check must be a function (context, report)`);
    gates.push(gate);
  }
  return gates;
}

/**
 * The array literal after `export const <name> =` in a module's source, evaluated on its own.
 * INCLUDES is plain data; reading it this way does not load the builder's whole module graph, so
 * a builder module another packet is editing cannot stop the docs gates.
 */
export function readArrayExport(source, name) {
  const start = source.search(new RegExp(`export\\s+const\\s+${name}\\s*=\\s*\\[`));
  if (start === -1) return null;
  const open = source.indexOf("[", start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const character = source[index];
    if (character === '"' || character === "'" || character === "`") {
      for (index += 1; index < source.length && source[index] !== character; index += source[index] === "\\" ? 2 : 1);
    } else if (character === "/" && source[index + 1] === "/") {
      index = source.indexOf("\n", index);
      if (index === -1) return null;
    } else if (character === "/" && source[index + 1] === "*") {
      index = source.indexOf("*/", index) + 1;
      if (index === 0) return null;
    } else if (character === "[") depth += 1;
    else if (character === "]" && (depth -= 1) === 0) return new Function(`"use strict"; return (${source.slice(open, index + 1)});`)();
  }
  return null;
}

/**
 * INCLUDES of the checked tree's site builder (`site/includes.mjs` if present, else build.mjs),
 * keeping entries whose source exists. A builder whose INCLUDES cannot be read is a problem, not a
 * silent skip: the INCLUDE-rendered pages would drop out of every gate.
 */
async function siteIncludes(root, notes, problems) {
  const split = path.join(root, "docs/public-docs/site/includes.mjs");
  const builder = path.join(root, SITE_BUILD);
  if (!existsSync(split) && !existsSync(builder)) {
    notes.push(`${SITE_BUILD} does not exist: pages rendered through INCLUDES are not scanned`);
    return [];
  }
  let includes = null;
  try {
    includes = existsSync(split) ? (await import(pathToFileURL(split).href)).INCLUDES : readArrayExport(readFileSync(builder, "utf8"), "INCLUDES");
  } catch (error) {
    problems.push(`INCLUDES could not be read (${error.message})`);
    return [];
  }
  if (!Array.isArray(includes)) {
    problems.push(`no \`export const INCLUDES = [...]\` array literal in ${existsSync(split) ? "site/includes.mjs" : SITE_BUILD}`);
    return [];
  }
  return includes.filter((include) => existsSync(path.join(root, include.from)));
}

/** Site sources `{ sourcePath, slug }`, from the builder's own discovery rule. */
async function siteSources(root, includes) {
  if (!existsSync(path.join(root, "docs/public-docs"))) return { sources: [] };
  try {
    const { discoverSources } = await import(pathToFileURL(SITE_PAGES).href);
    return { sources: await discoverSources({ repoRoot: root, docsDir: path.join(root, "docs/public-docs"), includes }) };
  } catch (error) {
    return { sources: [], error: error.message };
  }
}

function makePage(root, file, slug, lib) {
  const text = readFileSync(path.join(root, file), "utf8");
  const scan = lib.scanMarkdown(text);
  const meta = parseMeta(scan.lines);
  return { file, slug, text, lines: scan.lines, scan, meta, generated: isGenerated(scan.lines), stub: meta?.values.status === "stub" };
}

/** The shared context every gate receives. */
export async function buildContext(options, lib, selected) {
  const root = path.resolve(options.root);
  const notes = [];
  const problems = [];
  const includes = await siteIncludes(root, notes, problems);
  const site = { includes, ...(await siteSources(root, includes)) };
  if (site.error) problems.push(`site pages could not be listed (${site.error}); no page has a slug`);
  const slugOf = new Map(site.sources.map((source) => [source.sourcePath, source.slug]));
  const files = new Set([...lib.defaultDocFiles(root), ...slugOf.keys()]);
  const full = !options.paths || options.paths.length === 0;
  const allPages = [...files].sort().map((file) => makePage(root, file, slugOf.get(file) ?? null, lib));
  const pageByFile = new Map(allPages.map((page) => [page.file, page]));
  const pageBySlug = new Map(allPages.filter((page) => page.slug !== null).map((page) => [page.slug, page]));
  const chosen = full ? allPages : selected.map((file) => pageByFile.get(file) ?? makePage(root, file, slugOf.get(file) ?? null, lib));
  let coverage = null;
  const context = {
    root,
    release: Boolean(options.release),
    full,
    lib,
    site,
    pages: chosen,
    allPages,
    pageByFile,
    pageBySlug,
    notes,
    problems,
    note: (text) => notes.push(text),
    exists: (relative) => existsSync(path.join(root, relative)),
    isFile: (relative) => {
      try {
        return statSync(path.join(root, relative)).isFile();
      } catch {
        return false;
      }
    },
    readText: (relative) => {
      try {
        return readFileSync(path.join(root, relative), "utf8");
      } catch {
        return null;
      }
    },
    coverage: () => (coverage ??= ciCoverage(root))
  };
  return context;
}

/**
 * Run the gates and fold their results into the checker's report object. Returns nothing; it
 * mutates `result` (violations, summary, ok, checks) and adds `gates`, `warnings`, `baseline`.
 */
export async function runGates(result, options, lib) {
  const only = options.only ? new Set(options.only) : null;
  const names = GATE_NAMES.filter((name) => (only ? only.has(name) : true));
  if (names.length === 0) return;
  const gates = await loadGates(names);
  const context = await buildContext(options, lib, result.checkedFiles);
  const found = context.problems.map((message) => ({ file: SITE_BUILD, line: 1, check: "gates", code: "site-unreadable", message, severity: "error", detail: { key: "site-unreadable" } }));
  for (const gate of gates) {
    const report = (file, index, code, message, detail = {}) => {
      const { severity, ...rest } = detail;
      found.push({ file, line: index + 1, check: gate.name, code, message, severity: severity === "warning" && !context.release ? "warning" : "error", detail: rest });
    };
    await gate.check(context, report);
  }
  const pageInScope = context.full ? () => true : (file) => result.checkedFiles.includes(file);
  const inScope = (file, code) => pageInScope(file) && (code === undefined || names.includes(code.split("/")[0]));
  const scoped = found.filter((entry) => entry.check === "gates" || pageInScope(entry.file));
  const warnings = scoped.filter((entry) => entry.severity === "warning").map(({ severity, ...rest }) => rest);
  const errors = scoped.filter((entry) => entry.severity !== "warning").map(({ severity, ...rest }) => rest);

  const baselineFile = options.baseline ?? DEFAULT_BASELINE;
  const baseline = readBaseline(context.root, baselineFile);
  const summary = { file: baselineFile, exists: baseline.exists, baselined: 0, stale: 0 };
  let failing = errors;
  if (baseline.error) {
    failing = [...errors, { file: baselineFile, line: 1, check: "baseline", code: "baseline-unreadable", message: `${baselineFile} ${baseline.error}`, detail: {} }];
  } else if (options.writeBaseline) {
    if (baseline.exists) {
      // A gate is recorded once: when it is new, `--write-baseline --only <gate>` on a full run adds
      // its violations. A gate that already has entries may only shrink.
      const recorded = recordedGates(baseline.files, baseline.recorded);
      const already = names.filter((name) => recorded.has(name));
      if (!only || !context.full || already.length > 0) {
        const why = already.length > 0 ? `${already.join(", ")} already ha${already.length === 1 ? "s" : "ve"} entries` : "it records every gate";
        throw new lib.UsageError(`${baselineFile} exists and ${why}; the baseline may only shrink (use --update-baseline). A new gate is recorded once, with --write-baseline --only <gate> and no --paths`);
      }
      const recordable = errors.filter((entry) => names.includes(entry.check));
      // A file written before `recorded` existed: every gate there is now counts as recorded.
      const listed = baseline.recorded === null ? [...GATE_NAMES, ...names] : [...recorded, ...names];
      writeBaseline(context.root, baselineFile, mergeTallies(baseline.files, tally(recordable)), listed);
      failing = errors.filter((entry) => !names.includes(entry.check));
      Object.assign(summary, { exists: true, written: true, baselined: recordable.length });
    } else {
      writeBaseline(context.root, baselineFile, tally(errors), names);
      Object.assign(summary, { exists: true, written: true, baselined: errors.length });
      failing = [];
    }
  } else if (context.release) {
    summary.ignored = "--release: the baseline does not apply";
  } else {
    const applied = applyBaseline(baseline.files, errors, inScope);
    failing = applied.failing;
    Object.assign(summary, { baselined: applied.baselined.length, stale: applied.stale });
    if (options.updateBaseline && baseline.exists) {
      const shrunk = shrinkBaseline(baseline.files, applied.baselined, inScope);
      writeBaseline(context.root, baselineFile, shrunk.files, baseline.recorded);
      Object.assign(summary, { updated: true, removed: shrunk.removed, stale: 0 });
    } else {
      for (const entry of applied.staleEntries.filter((stale) => STALE_FAILS.has(stale.code.split("/")[0]))) {
        failing.push({
          file: baselineFile,
          line: 1,
          check: "baseline",
          code: `${entry.code.split("/")[0]}-stale`,
          message:
            `${entry.page}: ${entry.code} entry ${JSON.stringify(entry.key)} matches no block now, so a new untested block that starts ` +
            `with that line would pass; remove it with \`pnpm docs:baseline:shrink\``,
          detail: { key: entry.key, page: entry.page, count: entry.count }
        });
      }
    }
  }

  const order = (left, right) => left.file.localeCompare(right.file) || left.line - right.line || left.code.localeCompare(right.code);
  warnings.sort(order);
  result.violations.push(...failing);
  result.violations.sort(order);
  const byFile = {};
  const byCheck = {};
  const byCode = {};
  for (const violation of result.violations) {
    byFile[violation.file] = (byFile[violation.file] ?? 0) + 1;
    byCheck[violation.check] = (byCheck[violation.check] ?? 0) + 1;
    byCode[violation.code] = (byCode[violation.code] ?? 0) + 1;
  }
  Object.assign(result, {
    ok: result.violations.length === 0,
    violationCount: result.violations.length,
    summary: { byFile, byCheck, byCode },
    checks: [...result.checks, ...names],
    gates: { ran: names, scanned: context.pages.length, notes: context.notes, baseline: summary },
    warnings
  });
}

/** Human-readable lines for the gate part of a report (notes, baseline, warnings by code). */
export function formatGateSummary(result) {
  if (!result.gates) return [];
  const out = [];
  for (const note of result.gates.notes) out.push(`note: ${note}`);
  const baseline = result.gates.baseline;
  if (baseline.written) out.push(`--write-baseline: recorded ${baseline.baselined} violation(s) in ${baseline.file}`);
  else if (baseline.ignored) out.push(`note: ${baseline.ignored}`);
  else if (!baseline.exists) out.push(`note: ${baseline.file} does not exist; every docs-gate violation fails`);
  else {
    out.push(`note: ${baseline.baselined} docs-gate violation(s) are in ${baseline.file} (v1 pages; the baseline may only shrink)`);
    if (baseline.updated) out.push(`--update-baseline: removed ${baseline.removed} entr${baseline.removed === 1 ? "y" : "ies"} that no longer match`);
    else if (baseline.stale > 0) out.push(`note: ${baseline.stale} baseline entr${baseline.stale === 1 ? "y matches" : "ies match"} nothing now; --update-baseline drops them`);
  }
  if (result.warnings.length > 0) {
    const byCode = {};
    for (const warning of result.warnings) byCode[`${warning.check}/${warning.code}`] = (byCode[`${warning.check}/${warning.code}`] ?? 0) + 1;
    out.push(`warnings (not failing; --release fails on them): ${Object.entries(byCode).map(([code, count]) => `${count} ${code}`).join(", ")}`);
  }
  return out;
}
