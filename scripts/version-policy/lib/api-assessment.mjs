/**
 * One rule for "what bump does this API change need", shared by the pull-request gate
 * (check-api-changes.mjs) and the release dry-run (release-plan.mjs), so the two never disagree.
 *
 * Input: `entries`, the authoritative Map reportKey -> { package, entry, tier, file } over the
 * entry points of BOTH commits (lib/policy.mjs `entriesAcross`), with tiers already held to the
 * stricter of the two (`applyTierHistory`); the reports before and after (Map reportKey ->
 * { report }); and the `api-compatible` annotations that apply. A finding's tier always comes from
 * `entries`, never from the record a report was read with, so the order the reports were read in
 * cannot change a verdict. Output: every finding with its tier and needed bump, the strongest bump
 * per package, and the annotations that matched nothing.
 *
 * An entry point whose report exists on one side only is itself a finding (`removed` or `added`,
 * item `entry point <specifier>`), on top of its items: removing a subpath breaks every
 * `import "<specifier>"` even when its report exports nothing, and a rename is a removal plus an
 * addition. That item is not a name, so no `api-compatible` note can waive it.
 *
 * Floors (lib/stability.mjs) are computed on both sides and merged, so an item a stable entry
 * stopped reaching in this change is still judged stable. An `api-compatible` note waives only a
 * `changed` or `added-required` finding: a removal never keeps an existing caller working.
 */

import { diffReports, isBreaking } from "./api-diff.mjs";
import { declarationDeprecated, memberDeprecated } from "./api-members.mjs";
import { specifierOf } from "./policy.mjs";
import { maxBump } from "./semver.mjs";
import { computeFloors, itemTier, mergeFloors, reportKey, requiredBumpFor, resolveSpecifier, tierRank } from "./stability.mjs";

/**
 * Compare each entry's tier with its tier at an earlier commit (`baseTiers`: Map reportKey -> tier).
 * A lowered tier is a finding (a stable entry lowered needs a major, any other change a minor), and
 * the entry is judged at the stricter of the two tiers, so lowering a tier in the same change as a
 * break cannot lower what the break needs. Mutates `entries`' tiers; returns the findings.
 */
export function applyTierHistory(entries, baseTiers) {
  const findings = [];
  for (const record of entries.values()) {
    const before = baseTiers.get(reportKey(record.package, record.entry));
    if (!before || before === record.tier) continue;
    const lowered = tierRank(record.tier) < tierRank(before);
    findings.push({ package: record.package, entry: record.entry, file: "release/export-stability.json", item: `tier of ${record.entry}`, change: lowered ? "tier-lowered" : "tier-raised", detail: `${before} -> ${record.tier}`, tier: lowered ? before : record.tier, bump: lowered && before === "stable" ? "major" : "minor" });
    if (lowered) record.tier = before;
  }
  return findings;
}

/**
 * Whether `item` (`Name` or `Name.member`) carried `@deprecated` in the report `reports.get(key)`.
 * A re-export is deprecated where it is declared: `export { createOmega }` in `@omega/sdk` follows
 * `createOmega` into `@omega/core`'s report. A name of several statements (overloads, an interface
 * and a namespace) is deprecated when every statement is; a member, when it is in every statement
 * group that declares it, whatever form the declaration has (lib/api-members.mjs).
 */
export function wasDeprecated(reports, key, item, seen = new Set()) {
  const report = reports.get(key)?.report;
  if (!report || seen.has(`${key}#${item}`)) return false;
  seen.add(`${key}#${item}`);
  const [name, ...rest] = item.split(".");
  const declaration = report.declarations.get(name);
  if (declaration) {
    if (declarationDeprecated(declaration)) return true;
    return rest.length > 0 && memberDeprecated(declaration, rest.join("."));
  }
  const forwarded = report.reexports.get(name);
  if (!forwarded) return false;
  const target = forwarded.from ? resolveSpecifier(forwarded.from, new Set(reports.keys())) : { package: reports.get(key).package, entry: reports.get(key).entry };
  return target ? wasDeprecated(reports, reportKey(target.package, target.entry), [forwarded.local, ...rest].join("."), seen) : false;
}

/** An entry point counts as deprecated when every item it exported was (vacuously so when none). */
function entryWasDeprecated(reports, key) {
  const report = reports.get(key)?.report;
  if (!report || report.starExports.length) return false;
  const names = [...report.declarations.values()].filter((d) => d.exported).map((d) => d.name).concat([...report.reexports.keys()]);
  return names.every((name) => wasDeprecated(reports, key, name));
}

/** Kinds of finding a reviewed `api-compatible` note can waive: never a removal. */
export const WAIVABLE = Object.freeze(new Set(["changed", "added-required"]));

export function assessApiChanges({ entries, before, after, compatible = [] }) {
  const floorsOn = (side) => computeFloors(new Map([...entries].map(([key, record]) => [key, { ...record, report: side.get(key)?.report ?? null }])));
  const floors = mergeFloors(floorsOn(before), floorsOn(after));
  const annotations = compatible.map((record) => ({ ...record, used: false }));
  const findings = [];
  const needed = new Map();
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(key);
    const next = after.get(key);
    const record = entries.get(key) ?? old ?? next;
    const changes = diffReports(old?.report ?? null, next?.report ?? null, { key, before, after });
    if (!old !== !next) changes.unshift({ declaration: null, item: `entry point ${specifierOf(record.package, record.entry)}`, change: old ? "removed" : "added", entryPoint: true });
    for (const finding of changes) {
      const tier = itemTier(record.tier, floors.get(key), finding.declaration);
      // A reviewed compatible note lowers a stable change to a minor, and spares an evolving one the
      // Upgrade paragraph; experimental items need neither, so a note on one has nothing to do. A
      // note names exactly one item: `#Name` covers that declaration's own text (its signature,
      // header or tags), and each member needs its own `#Name.member` note. A removal is never
      // compatible, so no note matches one. Every note that matches is used, not only the first:
      // two changes in one range may each note the same item. The finding keeps the first one's
      // reason, in changeset file-name order.
      const waivers = WAIVABLE.has(finding.change) && tier !== "experimental" && !finding.entryPoint
        ? annotations.filter((a) => a.package === record.package && a.entry === record.entry && a.item === finding.item)
        : [];
      for (const note of waivers) note.used = true;
      const waiver = waivers[0];
      const bump = requiredBumpFor(finding.change, tier, { compatible: Boolean(waiver) });
      const deprecatedBefore = finding.change !== "removed" ? undefined : finding.entryPoint ? entryWasDeprecated(before, key) : wasDeprecated(before, key, finding.item);
      findings.push({
        package: record.package,
        entry: record.entry,
        file: record.file,
        item: finding.item,
        change: finding.change,
        ...(finding.detail ? { detail: finding.detail } : {}),
        ...(finding.entryPoint ? { entryPoint: true } : {}),
        tier,
        bump,
        deprecatedBefore,
        ...(waiver ? { compatible: waiver.reason } : {})
      });
      needed.set(record.package, maxBump([needed.get(record.package) ?? "none", bump]));
    }
  }
  return { findings, needed, unusedAnnotations: annotations.filter((a) => !a.used) };
}

/**
 * A break of an evolving item ships in a minor release, so users need to know what to change: for
 * each package with such a break (a lowered evolving tier included) and no waiver, the first finding,
 * when no valid changeset that names the package carries an `Upgrade:` paragraph. The pull-request
 * gate asks this of the changesets a change adds; the release dry-run of every pending changeset.
 */
export function unexplainedEvolvingBreaks(findings, changesets) {
  const breaks = new Map();
  for (const finding of findings) {
    if (finding.tier === "evolving" && !finding.compatible && (isBreaking(finding.change) || finding.change === "tier-lowered") && !breaks.has(finding.package)) breaks.set(finding.package, finding);
  }
  return [...breaks].filter(([packageName]) => !changesets.some((c) => c.errors.length === 0 && c.packages[packageName] && c.upgrade)).map(([, finding]) => finding);
}

export { reportKey };
