/**
 * Stability tiers, and the tier of each item in an API report.
 *
 * Every entry point (`package.json` `exports` subpath) of a shipped library has a tier in
 * `release/export-stability.json`:
 *
 *   stable        semver: a breaking change only in a major release, after a deprecation that
 *                 shipped in at least one minor release
 *   evolving      may break in a minor release, never a patch; every break says how to upgrade
 *   experimental  may change or go away in any minor release, without a deprecation period
 *
 * An item can be promised by more than its own entry point. `@omega/sdk` (stable) re-exports
 * `createOmega` from `@omega/core` (evolving), and its signatures use `AgentSpec`: both are declared
 * in core's report, so a change to them shows only there, yet it breaks the stable SDK. So every
 * name an entry imports from another shipped entry (its report's `import` lines name exactly what
 * its surface references), and everything an `export * from` forwards, gets that entry's tier as a
 * floor in the source report; and within a report, a floored declaration passes its floor on to the
 * declarations its text names. The tier of an item is the highest of its entry's tier and its floor.
 */

import { referencedDeclarations } from "./api-report-model.mjs";

export const TIERS = Object.freeze(["experimental", "evolving", "stable"]);

export function tierRank(tier) {
  const rank = TIERS.indexOf(tier);
  if (rank === -1) throw new TypeError(`unknown stability tier ${JSON.stringify(tier)}; use one of ${TIERS.join(", ")}`);
  return rank;
}

export function higherTier(a, b) {
  return tierRank(a) >= tierRank(b) ? a : b;
}

/** `{ package, entry }` for a module specifier that names a shipped entry point, else null. */
export function resolveSpecifier(specifier, shippedEntries) {
  const parts = specifier.split("/");
  if (!specifier.startsWith("@") || parts.length < 2) return null;
  const name = parts.slice(0, 2).join("/");
  const entry = parts.length === 2 ? "." : `./${parts.slice(2).join("/")}`;
  return shippedEntries.has(`${name}|${entry}`) ? { package: name, entry } : null;
}

/** The report key used throughout: `<package>|<entry>`. */
export const reportKey = (packageName, entry) => `${packageName}|${entry}`;

/**
 * Floors for every report. `reports` is a Map reportKey -> { package, entry, tier, report } where
 * `report` is a parsed report (or null). Returns Map reportKey -> { all: tier|null, names: Map }.
 */
export function computeFloors(reports) {
  const shipped = new Set(reports.keys());
  const floors = new Map([...reports.keys()].map((key) => [key, { all: null, names: new Map() }]));
  const queue = [];

  const raise = (key, name, tier) => {
    const floor = floors.get(key);
    if (!floor) return;
    if (name === "*") {
      if (floor.all && tierRank(floor.all) >= tierRank(tier)) return;
      floor.all = tier;
      const report = reports.get(key).report;
      if (report) for (const declaration of report.declarations.keys()) raise(key, declaration, tier);
      if (report) for (const forwarded of report.reexports.keys()) raise(key, forwarded, tier);
      if (report) for (const from of report.starExports) {
        const target = resolveSpecifier(from, shipped);
        if (target) raise(reportKey(target.package, target.entry), "*", tier);
      }
      return;
    }
    const current = floor.names.get(name);
    if (current && tierRank(current) >= tierRank(tier)) return;
    floor.names.set(name, tier);
    queue.push([key, name, tier]);
  };

  // Seeds: what each evolving or stable entry takes from other shipped entries.
  for (const [key, { tier, report }] of reports) {
    if (!report || tierRank(tier) === 0) continue;
    for (const { name, from } of report.imports.values()) {
      const target = resolveSpecifier(from, shipped);
      if (target) raise(reportKey(target.package, target.entry), name === "*" || name === "default" ? "*" : name, tier);
    }
    for (const from of report.starExports) {
      const target = resolveSpecifier(from, shipped);
      if (target) raise(reportKey(target.package, target.entry), "*", tier);
    }
  }

  // Propagate inside each report, and across reports through imports and re-exports.
  while (queue.length) {
    const [key, name, tier] = queue.shift();
    const report = reports.get(key).report;
    if (!report) continue;
    const forwarded = report.reexports.get(name);
    if (forwarded?.from) {
      const target = resolveSpecifier(forwarded.from, shipped);
      if (target) raise(reportKey(target.package, target.entry), forwarded.local, tier);
    } else if (forwarded) raise(key, forwarded.local, tier); // `export { createThing_2 as createThing }`
    const declaration = report.declarations.get(name);
    if (!declaration) continue;
    for (const referenced of referencedDeclarations(declaration.code, report.declarations)) raise(key, referenced, tier);
    for (const token of declaration.code.match(/[A-Za-z_$][\w$]*/g) ?? []) {
      const imported = report.imports.get(token);
      if (!imported) continue;
      const target = resolveSpecifier(imported.from, shipped);
      if (target) raise(reportKey(target.package, target.entry), imported.name === "*" ? "*" : imported.name, tier);
    }
  }
  return floors;
}

/**
 * Floors of two commits merged, each name at the higher of its two floors. An item that a stable
 * entry reached at the base and no longer reaches (a re-export dropped, a declaration moved) is
 * still judged stable: its change or removal broke what the stable entry promised.
 */
export function mergeFloors(a, b) {
  const merged = new Map();
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const left = a.get(key) ?? { all: null, names: new Map() };
    const right = b.get(key) ?? { all: null, names: new Map() };
    const names = new Map(left.names);
    for (const [name, tier] of right.names) names.set(name, names.has(name) ? higherTier(names.get(name), tier) : tier);
    const all = left.all && right.all ? higherTier(left.all, right.all) : left.all ?? right.all;
    merged.set(key, { all, names });
  }
  return merged;
}

/** The tier of a declaration name in a report: its entry's tier, raised by any floor. */
export function itemTier(entryTier, floor, declarationName) {
  let tier = entryTier;
  if (floor?.all) tier = higherTier(tier, floor.all);
  const named = floor?.names.get(declarationName);
  if (named) tier = higherTier(tier, named);
  return tier;
}

/**
 * The bump a finding needs, by tier: a break of a stable item needs a major; any other API change
 * (an addition, a deprecation, a break of an evolving or experimental item) needs a minor. A patch
 * release never changes a public API.
 */
export function requiredBumpFor(change, tier, { compatible = false } = {}) {
  if (change === "removed" || change === "changed" || change === "added-required") {
    return tier === "stable" && !compatible ? "major" : "minor";
  }
  return "minor";
}
