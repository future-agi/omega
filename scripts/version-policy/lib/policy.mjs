/**
 * Where the version policy's files live, and how to read them.
 *
 *   release/version-policy.json    the rules (semver, deprecation window, security window, the
 *                                  version group) and the release history the dry-run reads
 *   release/export-stability.json  the tier of every entry point of every shipped library
 *   release/support-matrix.json    Node versions and operating systems, with the CI jobs behind each
 *   api-reports/<package>/<entry>.api.md   API Extractor's report of each entry point
 *   .changeset/*.md                one file per change (lib/changesets.mjs)
 *
 * `release/distribution.json` (the published coordinates) is owned by the release packaging; when it
 * is present its `ship` list must name the same libraries as the stability file.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TIERS } from "./stability.mjs";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const VERSION_POLICY_FILE = "release/version-policy.json";
export const STABILITY_FILE = "release/export-stability.json";
export const SUPPORT_MATRIX_FILE = "release/support-matrix.json";
export const DISTRIBUTION_FILE = "release/distribution.json";
export const REPORTS_DIRECTORY = "api-reports";

export function readJson(root, file) {
  const full = path.join(root, file);
  try {
    return JSON.parse(readFileSync(full, "utf8"));
  } catch (error) {
    throw new Error(`${file}: ${error.code === "ENOENT" ? "missing" : error.message}`);
  }
}

export function readJsonIfPresent(root, file) {
  return existsSync(path.join(root, file)) ? readJson(root, file) : null;
}

/** `@omega/core` + `.` -> `api-reports/core/index.api.md`; `./harness-os-sdk` -> `.../harness-os-sdk.api.md`. */
export function reportPath(packageName, entry) {
  const directory = packageName.split("/").pop();
  const file = entry === "." ? "index" : entry.slice(2).split("/").join(".");
  return `${REPORTS_DIRECTORY}/${directory}/${file}.api.md`;
}

/** The import specifier of an entry point: `@omega/core` + `./testing` -> `@omega/core/testing`. */
export const specifierOf = (packageName, entry) => (entry === "." ? packageName : `${packageName}/${entry.slice(2)}`);

/** The workspace directory of a shipped library (`@omega/core` -> `packages/core`). */
export function packageDirectory(packageName) {
  return `packages/${packageName.split("/").pop()}`;
}

/**
 * The entry points of a package that have type declarations, from its `package.json` `exports`:
 * Array of { entry, types } with `types` relative to the package directory.
 */
export function typedEntries(root, packageName) {
  const manifest = readJson(root, `${packageDirectory(packageName)}/package.json`);
  const exports = manifest.exports ?? {};
  const entries = [];
  for (const [entry, target] of Object.entries(exports)) {
    const types = typeof target === "object" && target !== null ? target.types : null;
    if (typeof types === "string" && types.endsWith(".d.ts")) entries.push({ entry, types });
  }
  return entries;
}

/** Validate the stability file's shape; returns a list of problems (empty when valid). */
export function validateStabilityShape(config) {
  const problems = [];
  if (config?.schemaVersion !== 1) problems.push(`${STABILITY_FILE}: schemaVersion must be 1`);
  const packages = config?.packages;
  if (!packages || typeof packages !== "object" || Object.keys(packages).length === 0) {
    problems.push(`${STABILITY_FILE}: "packages" must name at least one shipped library`);
    return problems;
  }
  for (const [name, definition] of Object.entries(packages)) {
    if (!/^@omega\/[a-z0-9-]+$/.test(name)) problems.push(`${STABILITY_FILE}: ${name} is not a workspace package name`);
    const entries = definition?.entries;
    if (!entries || typeof entries !== "object") {
      problems.push(`${STABILITY_FILE}: ${name} has no "entries"`);
      continue;
    }
    for (const [entry, record] of Object.entries(entries)) {
      if (!TIERS.includes(record?.tier)) problems.push(`${STABILITY_FILE}: ${name} ${entry} has tier ${JSON.stringify(record?.tier)}; use ${TIERS.join(", ")}`);
    }
  }
  return problems;
}

/** Map reportKey -> { package, entry, tier, types } for every entry the stability file lists. */
export function stabilityEntries(config) {
  const entries = new Map();
  for (const [packageName, definition] of Object.entries(config.packages ?? {})) {
    for (const [entry, record] of Object.entries(definition.entries ?? {})) {
      entries.set(`${packageName}|${entry}`, { package: packageName, entry, tier: record.tier, basis: record.basis ?? {} });
    }
  }
  return entries;
}

/** Map reportKey -> { package, entry, tier, basis, file } (`file`: its report); empty for null. */
export function entryIndex(config) {
  const index = new Map();
  if (!config) return index;
  for (const [key, record] of stabilityEntries(config)) index.set(key, { ...record, file: reportPath(record.package, record.entry) });
  return index;
}

/**
 * The entry points of two stability files: every entry `current` lists, as it lists it, plus every
 * entry only `earlier` listed, at its earlier tier. The gates compare over this union: indexed by
 * today's file alone, an entry point removed or renamed since `earlier` would have its old report
 * dropped unread, and its removal would need no changeset at all.
 */
export function entriesAcross(current, earlier) {
  const entries = entryIndex(current);
  for (const [key, record] of entryIndex(earlier)) if (!entries.has(key)) entries.set(key, record);
  return entries;
}

/** The packages a changeset may name: the shipped libraries plus the CLI, when it is configured. */
export function releasablePackages(config) {
  const names = new Set(Object.keys(config?.packages ?? {}));
  if (config?.cli?.package) names.add(config.cli.package);
  return names;
}

/** Packages either stability file ships: a change that drops a package must be able to name it. */
export function releasablePackagesAcross(current, earlier) {
  return new Set([...releasablePackages(current), ...releasablePackages(earlier)]);
}
