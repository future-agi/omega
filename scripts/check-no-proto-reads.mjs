// Fails when an Omega package reads a tenancy, option, connection, credential or gate field in a way a polluted
// Object.prototype can answer, or keys / hashes through a plain object a polluted Object.prototype can bend.
//
// What is scanned and which names count are in scripts/no-proto-reads.config.json; how a site is found is in
// scripts/lib/proto-reads.mjs. Since P-POLL B2.5 the scan covers every source file under each
// package's src/, and since the B2 verify repair every JavaScript or TypeScript file a package ships outside src/ and
// dist/ (its package.json `files` and `bin`): a file is either scanned or named by one of the config's `exclusions`,
// each with a one-line reason, and the check fails on a source file that is neither (a new file cannot fall outside the
// scan). Sites that exist are
// recorded in scripts/no-proto-reads-baseline.json, each with its P-POLL inventory id or a one-line reason; an entry in a
// file the config lists under `securityGateFiles` must carry a reason. The check fails on a site that is not recorded
// there, and on a recorded site that no longer exists, so the baseline only shrinks as the sites are fixed (run with
// --update-baseline after a fix, and review the diff).
//
// Each package's program maps the workspace's own packages (`@omega/*`) to their sources, so no package needs a build.
//
//   node scripts/check-no-proto-reads.mjs                    # summary; exit 1 on an unrecorded or stale site, or a gap
//   node scripts/check-no-proto-reads.mjs --json             # every finding, with baseline status
//   node scripts/check-no-proto-reads.mjs --no-baseline      # every finding counts (what is left to fix)
//   node scripts/check-no-proto-reads.mjs --update-baseline  # rewrite the baseline from the current findings

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createProjectProgram, findingKey, projectFileNames, scannerOptions, scanSourceFile } from "./lib/proto-reads.mjs";

export const CONFIG_PATH = "scripts/no-proto-reads.config.json";
export const BASELINE_PATH = "scripts/no-proto-reads-baseline.json";
export const BASELINE_PROTOCOL = "omega-no-proto-reads-baseline/v1";

/** The scanner options for one project: its own `fields` replace the top-level list when it names them. */
export function projectScannerOptions(config, project) {
  return scannerOptions(project.fields === undefined ? config : { ...config, fields: project.fields });
}

/**
 * The scanner options for one file of a project: the project's, plus the fields of every `gateFileFields` entry whose
 * pattern names the file (PPOLL-SANDBOX-b, lead ruling 209: a sandbox gate file also counts a command request's fields,
 * such as `stdin`, `env` and `args`, which no other file does), each read off a receiver whose type is one of the
 * entry's `receiverTypes` (a command request), so a field of the same name on another object is not one of them.
 * Options are shared between files that match the same entries.
 */
export function fileScannerOptions(config, project, file, cache = new Map()) {
  const matching = patterns(config.gateFileFields ?? []).filter((entry) => entry.regex.test(file));
  const key = `${project.name}\u0000${matching.map((entry) => entry.pattern).join("\u0000")}`;
  if (!cache.has(key)) {
    const options = projectScannerOptions(config, project);
    // A field an entry adds counts off a receiver of one of the entry's request types (its `receiverTypes`).
    const typedFields = new Map();
    const typedRequiredFields = new Map();
    for (const entry of matching) {
      for (const field of entry.fields) {
        if (!options.fields.has(field)) {
          const types = typedFields.get(field) ?? new Set();
          for (const type of entry.receiverTypes ?? []) types.add(type);
          typedFields.set(field, types);
        }
        // Ruling 367: these gate results/options can omit required fields at runtime, including callback results.
        // Keep this override bound to the entry's file, field and receiver types, not every required property.
        if (entry.requiredFields?.includes(field)) {
          const types = typedRequiredFields.get(field) ?? new Set();
          for (const type of entry.receiverTypes ?? []) types.add(type);
          typedRequiredFields.set(field, types);
        }
      }
    }
    cache.set(key, { ...options, typedFields, typedRequiredFields });
  }
  return cache.get(key);
}

/** Any JavaScript or TypeScript source kind. */
export const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|jsx)$/u;

/** `@omega/<name>[/<subpath>]` -> [the package's source file], from each package.json's `exports` types entries. */
export function workspacePaths(root) {
  const paths = {};
  for (const dir of readdirSync(resolve(root, "packages")).sort()) {
    const manifest = resolve(root, "packages", dir, "package.json");
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
      const types = typeof target === "string" ? target : target?.types;
      if (typeof types !== "string") continue;
      const source = resolve(root, "packages", dir, types.replace(/^\.\/dist\//u, "./src/").replace(/\.d\.ts$/u, ".ts"));
      paths[`${pkg.name}${subpath === "." ? "" : subpath.slice(1)}`] = [existsSync(source) ? source : resolve(root, "packages", dir, types)];
    }
  }
  return paths;
}

/**
 * Every source file a package holds or ships: everything under packages/<name>/src, and every JavaScript or TypeScript
 * file outside src/ and dist/ that its package.json `files` or `bin` ships (P-POLL B2 verify repair, H6(d)), each
 * repository-relative, once, sorted.
 */
export function workspaceSourceFiles(root) {
  const files = new Set();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && SOURCE_FILE.test(entry.name)) files.add(relative(root, path));
    }
  };
  for (const dir of readdirSync(resolve(root, "packages")).sort()) {
    const src = resolve(root, "packages", dir, "src");
    if (existsSync(src)) walk(src);
    for (const file of shippedFilesOutsideSource(root, dir)) files.add(file);
  }
  return [...files].sort();
}

/** The JavaScript and TypeScript files outside src/ and dist/ that packages/<dir>'s package.json `files` or `bin` ships. */
export function shippedFilesOutsideSource(root, dir) {
  const base = resolve(root, "packages", dir);
  const manifest = join(base, "package.json");
  if (!existsSync(manifest)) return [];
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  const bins = typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin ?? {});
  const out = [];
  const add = (path) => {
    const file = relative(root, path);
    const inside = relative(base, path);
    if (!SOURCE_FILE.test(file) || /\.d\.(?:ts|mts|cts)$/u.test(file)) return;
    if (inside.startsWith("src/") || inside.startsWith("dist/") || inside.startsWith("node_modules/")) return;
    out.push(file);
  };
  const visit = (path) => {
    if (!existsSync(path)) return;
    if (statSync(path).isDirectory()) {
      for (const entry of readdirSync(path, { withFileTypes: true })) if (entry.name !== "node_modules") visit(join(path, entry.name));
    } else add(path);
  };
  for (const entry of [...(Array.isArray(pkg.files) ? pkg.files : []), ...bins]) {
    if (typeof entry !== "string") continue;
    // A `!` entry excludes shipped paths (npm pack reads it so); it names no file to scan.
    if (entry.startsWith("!")) continue;
    // A glob is not expanded here (no package's `files` holds one): it is reported as it is, so it shows as a gap.
    if (/[*?[]/u.test(entry)) out.push(relative(root, resolve(base, entry)));
    else visit(resolve(base, entry));
  }
  return out;
}

const compiled = new WeakMap();
function patterns(list) {
  if (!compiled.has(list)) compiled.set(list, list.map((entry) => ({ ...entry, regex: new RegExp(entry.pattern, "u") })));
  return compiled.get(list);
}

/** The config's reasoned exclusion that names `file`, if any. */
export function exclusionFor(config, file) {
  return patterns(config.exclusions ?? []).find((entry) => entry.regex.test(file));
}

/** The security gate a file holds (config `securityGateFiles`), if any: its entries must carry a reason in the baseline. */
export function securityGateOf(config, file) {
  return patterns(config.securityGateFiles ?? []).find((entry) => entry.regex.test(file));
}

/** Per project, the files its tsconfig names that the project includes and no exclusion names. */
export function scanPlan(root, config) {
  return config.projects.map((project) => {
    // A project names its files by `include` (a pattern), or, as before B2.5, by a `files` list.
    const listed = project.files === undefined ? undefined : new Set(project.files);
    const include = project.include === undefined ? undefined : new RegExp(project.include, "u");
    const files = (listed !== undefined ? [...listed] : projectFileNames(resolve(root, project.tsconfig)).fileNames.map((file) => relative(root, file)))
      .filter((file) => (listed?.has(file) ?? include?.test(file) ?? false) && exclusionFor(config, file) === undefined);
    return { project, files };
  });
}

/** Source files under packages/ that no project scans and no reasoned exclusion names. */
export function coverageGaps(root, config, sourceFiles = workspaceSourceFiles(root)) {
  const planned = new Set(scanPlan(root, config).flatMap(({ files }) => files));
  return sourceFiles.filter((file) => !planned.has(file) && exclusionFor(config, file) === undefined);
}

/** Problems with the config itself: an exclusion or gate entry without a one-line reason, a project without include. */
export function validateConfig(config) {
  const problems = [];
  for (const [index, entry] of (config.exclusions ?? []).entries()) {
    if (typeof entry.pattern !== "string") problems.push(`exclusions[${index}].pattern must be a string`);
    if (typeof entry.reason !== "string" || entry.reason.trim() === "" || entry.reason.includes("\n")) problems.push(`exclusions[${index}].reason must be one line`);
  }
  for (const [index, entry] of (config.securityGateFiles ?? []).entries()) {
    if (typeof entry.pattern !== "string") problems.push(`securityGateFiles[${index}].pattern must be a string`);
    if (typeof entry.gate !== "string" || entry.gate.trim() === "") problems.push(`securityGateFiles[${index}].gate must name the gate`);
  }
  for (const [index, project] of config.projects.entries()) {
    if (typeof project.include !== "string" && !Array.isArray(project.files)) problems.push(`projects[${index}] must name an include pattern or a files list`);
  }
  for (const [index, entry] of (config.gateFileFields ?? []).entries()) {
    if (typeof entry.pattern !== "string") problems.push(`gateFileFields[${index}].pattern must be a string`);
    if (!Array.isArray(entry.fields) || entry.fields.length === 0 || entry.fields.some((field) => typeof field !== "string")) {
      problems.push(`gateFileFields[${index}].fields must name the fields`);
    }
    if (!Array.isArray(entry.receiverTypes) || entry.receiverTypes.length === 0) problems.push(`gateFileFields[${index}].receiverTypes must name the request types`);
    if (entry.requiredFields !== undefined && (!Array.isArray(entry.requiredFields)
      || entry.requiredFields.some((field) => typeof field !== "string" || !entry.fields?.includes(field)))) {
      problems.push(`gateFileFields[${index}].requiredFields must name a subset of fields`);
    }
    if (typeof entry.why !== "string" || entry.why.trim() === "" || entry.why.includes("\n")) problems.push(`gateFileFields[${index}].why must be one line`);
  }
  return problems;
}

/** Scan every configured project. Returns findings with repository-relative file names. */
export function scanProjects(root, config) {
  const findings = [];
  const filesScanned = [];
  const paths = config.workspaceSources === false ? undefined : workspacePaths(root);
  let oldProgram;
  const optionCache = new Map();
  for (const { project, files } of scanPlan(root, config)) {
    // A project may name its own field list, and a gate file may add fields (gateFileFields).
    const program = createProjectProgram(resolve(root, project.tsconfig), undefined, { paths, baseUrl: root, oldProgram });
    oldProgram = program;
    const wanted = new Set(files);
    for (const sourceFile of program.getSourceFiles()) {
      const file = relative(root, sourceFile.fileName);
      if (!wanted.has(file)) continue;
      const pattern = project.functions?.[file];
      const filter = pattern === undefined ? undefined : ((regex) => (names) => names.some((name) => regex.test(name)))(new RegExp(pattern, "u"));
      filesScanned.push(file);
      findings.push(...scanSourceFile(program, sourceFile, fileScannerOptions(config, project, file, optionCache), file, filter));
    }
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
  return { findings, filesScanned };
}

/** Split findings into recorded and unrecorded, and find recorded sites that match nothing (multiset by key). */
export function compareWithBaseline(findings, baseline) {
  const remaining = new Map();
  for (const entry of baseline.entries ?? []) {
    const key = findingKey(entry);
    const list = remaining.get(key) ?? [];
    list.push(entry);
    remaining.set(key, list);
  }
  const recorded = [];
  const unrecorded = [];
  for (const finding of findings) {
    const list = remaining.get(findingKey(finding));
    if (list !== undefined && list.length > 0) recorded.push({ ...finding, inventory: list.shift().inventory ?? null });
    else unrecorded.push(finding);
  }
  const stale = [...remaining.values()].flat();
  return { recorded, unrecorded, stale };
}

export function validateBaseline(document, config = {}) {
  const problems = [];
  if (document?.protocol !== BASELINE_PROTOCOL) problems.push(`protocol must be ${BASELINE_PROTOCOL}`);
  for (const [index, entry] of (document?.entries ?? []).entries()) {
    for (const field of ["file", "fn", "category", "field", "site"]) {
      if (typeof entry[field] !== "string") problems.push(`entries[${index}].${field} must be a string`);
    }
    if (entry.inventory !== null && typeof entry.inventory !== "string") problems.push(`entries[${index}].inventory must be an id or null`);
    if (entry.reason !== undefined && (typeof entry.reason !== "string" || entry.reason.trim() === "" || entry.reason.includes("\n"))) {
      problems.push(`entries[${index}].reason must be one line`);
    }
    if (typeof entry.file === "string" && securityGateOf(config, entry.file) !== undefined && typeof entry.reason !== "string") {
      problems.push(`entries[${index}] (${entry.file} ${entry.fn} ${entry.field}) is in a security-gate file and needs a one-line reason`);
    }
  }
  return problems;
}

export function baselineFrom(findings, previous) {
  const byKey = new Map();
  for (const entry of previous?.entries ?? []) {
    const list = byKey.get(findingKey(entry)) ?? [];
    list.push(entry);
    byKey.set(findingKey(entry), list);
  }
  return {
    protocol: BASELINE_PROTOCOL,
    description: previous?.description ?? "Sites scripts/check-no-proto-reads.mjs found when it was introduced; see that file. Each names the P-POLL inventory entry (work/p-poll/INVENTORY.md) that covers it.",
    entries: findings.map((finding) => {
      const prior = byKey.get(findingKey(finding))?.shift();
      const reason = finding.reason ?? prior?.reason;
      return {
        file: finding.file, fn: finding.fn, category: finding.category, field: finding.field, site: finding.site,
        inventory: finding.inventory ?? prior?.inventory ?? null, ...(reason === undefined ? {} : { reason })
      };
    })
  };
}

export function runCheck(root, { useBaseline = true } = {}) {
  const config = JSON.parse(readFileSync(resolve(root, CONFIG_PATH), "utf8"));
  const configProblems = validateConfig(config);
  const gaps = coverageGaps(root, config);
  const { findings, filesScanned } = scanProjects(root, config);
  let baseline = { protocol: BASELINE_PROTOCOL, entries: [] };
  if (useBaseline) baseline = JSON.parse(readFileSync(resolve(root, BASELINE_PATH), "utf8"));
  const problems = [...configProblems, ...(useBaseline ? validateBaseline(baseline, config) : [])];
  const result = compareWithBaseline(findings, baseline);
  const ok = problems.length === 0 && gaps.length === 0 && result.unrecorded.length === 0 && result.stale.length === 0;
  return { ok, filesScanned: filesScanned.length, findings: findings.length, problems, gaps, ...result };
}

function printSummary(report) {
  const where = (f) => `${f.file}:${f.line}:${f.column}  ${f.category} ${f.field}  in ${f.fn}  ${f.site}`;
  for (const problem of report.problems) console.error(`invalid ${CONFIG_PATH} or ${BASELINE_PATH}: ${problem}`);
  for (const file of report.gaps ?? []) console.error(`not scanned and not excluded with a reason: ${file}`);
  for (const finding of report.unrecorded) console.error(`prototype read: ${where(finding)}`);
  for (const entry of report.stale) console.error(`stale baseline entry (site no longer exists): ${entry.file}  ${entry.fn}  ${entry.site}`);
  const byCategory = new Map();
  for (const finding of [...report.recorded, ...report.unrecorded]) byCategory.set(finding.category, (byCategory.get(finding.category) ?? 0) + 1);
  console.log(`no-proto-reads: ${report.filesScanned} files scanned, ${report.findings} sites `
    + `(${[...byCategory].map(([category, count]) => `${category} ${count}`).join(", ") || "none"}); `
    + `${report.unrecorded.length} unrecorded, ${report.recorded.length} in the baseline, ${report.stale.length} stale`
    + `; ${(report.gaps ?? []).length} source files outside the scan`);
  if (report.unrecorded.length > 0) {
    console.error("Read the field with Object.hasOwn, or from a null-prototype copy (Object.assign(Object.create(null), value)); "
      + "key and hash into Object.create(null) objects and stringify primitives only. See scripts/lib/proto-reads.mjs.");
  }
  if (report.stale.length > 0) console.error(`A fixed site leaves the baseline: run node ${fileURLToPath(import.meta.url).replace(/.*\/scripts\//u, "scripts/")} --update-baseline and review the diff.`);
}

const directRun = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (directRun) {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const args = new Set(process.argv.slice(2));
  if (args.has("--update-baseline")) {
    const config = JSON.parse(readFileSync(resolve(root, CONFIG_PATH), "utf8"));
    let previous;
    try { previous = JSON.parse(readFileSync(resolve(root, BASELINE_PATH), "utf8")); } catch { previous = undefined; }
    const { findings } = scanProjects(root, config);
    writeFileSync(resolve(root, BASELINE_PATH), `${JSON.stringify(baselineFrom(findings, previous), null, 2)}\n`);
    console.log(`no-proto-reads: wrote ${findings.length} entries to ${BASELINE_PATH}`);
  } else {
    const report = runCheck(root, { useBaseline: !args.has("--no-baseline") });
    if (args.has("--json")) console.log(JSON.stringify(report, null, 2));
    else printSummary(report);
    process.exitCode = report.ok ? 0 : 1;
  }
}
