// Fails when a tracked source file builds an identifier from the wall clock or Math.random alone.
//
// Every tracked JavaScript or TypeScript source file is parsed (tests, fixtures and type declarations
// excepted); there is no hand-picked list of files. A site that is not an identifier (a temp-file name
// with the process id, a quarantine path, a log line, a deterministic id the caller's contract asks for)
// is recorded in scripts/weak-identifier-exemptions.json with its category and the reason it is safe.
// A directory outside this check is recorded there too, with the reason, and its sites are listed, not
// hidden. The check fails on a site that is neither fixed nor recorded, and on a recorded exemption whose
// site no longer exists, so the file cannot drift into a blanket allowance.
//
//   node scripts/check-weak-identifiers.mjs          # summary; exit 1 on an unrecorded site
//   node scripts/check-weak-identifiers.mjs --json   # the full report (findings, exemptions, out of scope)

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scanSource } from "./lib/weak-identifiers.mjs";

export const EXEMPTIONS_PATH = "scripts/weak-identifier-exemptions.json";
export const EXEMPTION_CATEGORIES = new Set([
  "temp-file", "quarantine-path", "lock-token", "time-value", "log-line", "deterministic-contract", "test-isolation"
]);
const SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]s|tsx|jsx)$/u;
const SKIPPED_FILES = /(?:^|\/)(?:__tests__|__fixtures__|fixtures|test-fixtures)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/u;

/** Tracked source files, minus tests, fixtures and type declarations. */
export function trackedSourceFiles(root) {
  const listed = spawnSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return listed.stdout.split("\0").filter((file) => SOURCE_EXTENSIONS.test(file) && !SKIPPED_FILES.test(file));
}

/** Validate the exemptions document's shape; returns a list of problems (empty when valid). */
export function validateExemptions(document) {
  const problems = [];
  if (document?.protocol !== "omega-weak-identifier-exemptions/v1") problems.push("protocol must be omega-weak-identifier-exemptions/v1");
  for (const [index, scope] of (document?.outOfScope ?? []).entries()) {
    if (typeof scope.path !== "string" || !scope.path.endsWith("/")) problems.push(`outOfScope[${index}].path must be a directory ending in /`);
    if (typeof scope.reason !== "string" || scope.reason.length < 20) problems.push(`outOfScope[${index}].reason must say why`);
  }
  const seen = new Set();
  for (const [index, site] of (document?.sites ?? []).entries()) {
    if (typeof site.file !== "string" || typeof site.site !== "string") problems.push(`sites[${index}] needs file and site`);
    if (!EXEMPTION_CATEGORIES.has(site.category)) problems.push(`sites[${index}].category ${JSON.stringify(site.category)} is not one of ${[...EXEMPTION_CATEGORIES].join(", ")}`);
    if (typeof site.reason !== "string" || site.reason.length < 20) problems.push(`sites[${index}].reason must say why the site is safe`);
    const key = `${site.file}\0${site.site}`;
    if (seen.has(key)) problems.push(`sites[${index}] duplicates an earlier exemption`);
    seen.add(key);
  }
  return problems;
}

/** Split findings into unrecorded, exempt and out-of-scope, and find exemptions that match nothing. */
export function evaluate(findings, document, files) {
  const scopes = document.outOfScope ?? [];
  const scopeOf = (file) => scopes.find((scope) => file.startsWith(scope.path));
  const exemptions = new Map((document.sites ?? []).map((site) => [`${site.file}\0${site.site}`, { ...site, matched: 0 }]));
  const unrecorded = [];
  const exempt = [];
  const outOfScope = [];
  for (const finding of findings) {
    const scope = scopeOf(finding.file);
    if (scope !== undefined) {
      outOfScope.push({ ...finding, scope: scope.path });
      continue;
    }
    const exemption = exemptions.get(`${finding.file}\0${finding.site}`);
    if (exemption === undefined) unrecorded.push(finding);
    else {
      exemption.matched += 1;
      exempt.push({ ...finding, category: exemption.category });
    }
  }
  const staleSites = [...exemptions.values()].filter((site) => site.matched === 0);
  const staleScopes = scopes.filter((scope) => !files.some((file) => file.startsWith(scope.path)));
  return { unrecorded, exempt, outOfScope, staleSites, staleScopes };
}

export function runCheck(root) {
  const files = trackedSourceFiles(root);
  const document = JSON.parse(readFileSync(resolve(root, EXEMPTIONS_PATH), "utf8"));
  const problems = validateExemptions(document);
  const findings = files.flatMap((file) => scanSource(file, readFileSync(resolve(root, file), "utf8")));
  const result = evaluate(findings, document, files);
  const ok = problems.length === 0 && result.unrecorded.length === 0 && result.staleSites.length === 0
    && result.staleScopes.length === 0;
  return { ok, filesScanned: files.length, findings: findings.length, problems, ...result };
}

function printSummary(report) {
  const where = (f) => `${f.file}:${f.line}  [${f.sources.join(", ")}]  ${f.site}`;
  for (const problem of report.problems) console.error(`invalid ${EXEMPTIONS_PATH}: ${problem}`);
  for (const finding of report.unrecorded) console.error(`weak identifier: ${where(finding)}`);
  for (const site of report.staleSites) console.error(`stale exemption (site no longer exists): ${site.file}  ${site.site}`);
  for (const scope of report.staleScopes) console.error(`stale out-of-scope directory (no tracked files): ${scope.path}`);
  const byScope = new Map();
  for (const finding of report.outOfScope) byScope.set(finding.scope, (byScope.get(finding.scope) ?? 0) + 1);
  const listed = [...byScope].map(([path, count]) => `${path} ${count}`).join(", ") || "none";
  console.log(`weak identifiers: ${report.filesScanned} files scanned, ${report.findings} clock- or random-built strings; `
    + `${report.unrecorded.length} unrecorded, ${report.exempt.length} exempt, out of scope (listed, not checked): ${listed}`);
  if (report.unrecorded.length > 0) {
    console.error("Build the identifier with createId / randomUUID / getRandomValues, or record why the site is safe in "
      + `${EXEMPTIONS_PATH}.`);
  }
}

const directRun = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (directRun) {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const report = runCheck(root);
  if (process.argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
  else printSummary(report);
  process.exitCode = report.ok ? 0 : 1;
}
