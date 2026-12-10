#!/usr/bin/env node
// The merge gate over a scan's findings (READINESS L26: findings at high or critical block merge).
//
//   node scripts/ci/security/gate.mjs --findings <scan.json> [--baseline scripts/ci/security/baseline.json] [--today YYYY-MM-DD]
//
// Which findings block, per tool: every gitleaks finding (a secret has no harmless severity), Semgrep
// findings of high impact (a rule at severity ERROR or metadata.impact HIGH), and OSV advisories at
// high or critical (CVSS 7.0 or more, or no score at all); the rest are reported in the receipt.
// A blocking finding passes only when baseline.json lists its exact fingerprint (for an advisory, or one
// of its aliases: candidateKeys) with a reason; an entry with an `expires` date in the past blocks again, so an
// accepted risk cannot quietly outlive its review. An advisory is accepted for the lockfile its entry
// names and no other (fix round 3: the bench certifi acceptance silently covered the same certifi pinned
// in Semgrep's own lock, a different install with a different reason), so an OSV entry without a file
// matches nothing.
// Entries that match nothing are reported as stale (the baseline only shrinks by a reviewed edit).
// The floor (fix round 2): a complete scan in which a tool reported no finding at all while that
// tool's baseline entries went stale blocks too: that is a scan that read nothing, not a clean tree
// (when every finding really is fixed, the reviewed edit that removes the stale entries passes).
// An entry names its identity `fingerprint`: the value adapters.mjs computes for each finding, a bare
// sha256 digest (fingerprint.mjs). The field was `key`, and the value was the identity string itself
// (`<rule>:<path>:<sha256>`), both of which gitleaks' generic-api-key rule read as a key followed by a
// token. An entry that still carries `key`, has no fingerprint, or a fingerprint that is not 64
// lowercase hex refuses the whole baseline: it is never skipped, since a skipped acceptance turns a
// reviewed finding into a block and a skipped check into a silent pass. baseline-migrate.mjs renames
// the field and replaces each value with its sha256, in place.
// Exit 0 pass; 1 blocked; 2 usage, unreadable input or a baseline entry in the old form.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fingerprintOf, isFingerprint } from "./fingerprint.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BLOCKING_LEVELS = { gitleaks: null, semgrep: new Set(["high", "critical"]), "osv-scanner": new Set(["high", "critical"]) };

export function blocks(finding) {
  if (!(finding.tool in BLOCKING_LEVELS)) return true; // an unknown tool fails closed
  const levels = BLOCKING_LEVELS[finding.tool];
  return levels === null || levels.has(finding.severity);
}

/** What to run on a baseline whose entries still carry `key` or an identity string as their fingerprint. */
export const MIGRATION = "node scripts/ci/security/baseline-migrate.mjs";

/**
 * Refuse a baseline the gate cannot read entry for entry: every entry names its identity `fingerprint`,
 * a sha256 digest, and none still carries `key`. The message names the entry by position and tool,
 * never by its value.
 */
export function checkEntries(entries) {
  entries.forEach((entry, i) => {
    const what = `baseline entry ${i} (${entry?.tool ?? "no tool"})`;
    if (Object.hasOwn(entry ?? {}, "key")) throw new Error(`${what} still carries key: run ${MIGRATION}, which renames it to fingerprint and replaces the value with its sha256`);
    if (typeof entry?.fingerprint !== "string" || !entry.fingerprint) throw new Error(`${what} has no fingerprint, so it would match nothing`);
    if (!isFingerprint(entry.fingerprint)) throw new Error(`${what} has a fingerprint that is not a sha256 digest (64 lowercase hex): run ${MIGRATION}, which replaces an identity string with its sha256`);
  });
}

/**
 * The baseline fingerprints a finding answers to. Its own fingerprint, and for an OSV advisory the same package under
 * each of the advisory's aliases (each the sha256 of package:alias, as the adapter digests package:id): osv.dev adds aliases over time (a PYSEC record beside a GHSA one) and
 * OSV-Scanner may then name the group by another of them, which must not turn a reviewed acceptance
 * into a new blocking finding. The aliases are the ones OSV groups as the same vulnerability.
 */
export function candidateKeys(finding) {
  if (finding.tool !== "osv-scanner") return [`${finding.tool}|${finding.fingerprint}`];
  const keys = [entryId({ tool: finding.tool, file: finding.file, fingerprint: finding.fingerprint })];
  if (finding.package) {
    for (const id of finding.ids ?? []) keys.push(entryId({ tool: finding.tool, file: finding.file, fingerprint: fingerprintOf(`${finding.package}:${id}`) }));
  }
  return [...new Set(keys)];
}

/** A baseline entry's identity: tool and fingerprint, and for an advisory the lockfile it is accepted in. Pure. */
export function entryId(entry) {
  return entry.tool === "osv-scanner" ? `${entry.tool}|${entry.file ?? "(no file: matches nothing)"}|${entry.fingerprint}` : `${entry.tool}|${entry.fingerprint}`;
}

/** Compare findings with the baseline. Pure; throws on an entry checkEntries refuses. */
export function gate(findings, baseline, today) {
  checkEntries(baseline.entries ?? []);
  const entries = new Map();
  for (const entry of baseline.entries ?? []) entries.set(entryId(entry), entry);
  const matched = new Set();
  const result = { blocking: [], expired: [], accepted: [], reported: [], stale: [], empty: [] };
  for (const finding of findings) {
    const id = candidateKeys(finding).find((key) => entries.has(key));
    const entry = id ? entries.get(id) : undefined;
    if (entry) matched.add(id);
    if (!blocks(finding)) result.reported.push(finding);
    else if (!entry) result.blocking.push(finding);
    else if (entry.expires && entry.expires < today) result.expired.push({ ...finding, expires: entry.expires, reason: entry.reason });
    else result.accepted.push({ ...finding, reason: entry.reason });
  }
  // Staleness is judged only for the tools a complete scan covered (never from a commit-range scan).
  const tools = new Set(baseline.scannedTools ?? []);
  for (const [id, entry] of entries) if (!matched.has(id) && tools.has(entry.tool)) result.stale.push(entry);
  for (const tool of tools) {
    const stale = result.stale.filter((entry) => entry.tool === tool).length;
    if (stale > 0 && !findings.some((finding) => finding.tool === tool)) result.empty.push({ tool, stale });
  }
  result.ok = result.blocking.length === 0 && result.expired.length === 0 && result.empty.length === 0;
  return result;
}

function describe(item) {
  const where = item.commit ? `${item.file}@${item.commit.slice(0, 12)}` : `${item.file}${item.line ? `:${item.line}` : ""}`;
  return `${item.tool} ${item.rule}${item.package ? ` ${item.package}` : ""} (${item.severity}) at ${where}`;
}

function main() {
  const argv = process.argv.slice(2);
  const flags = { baseline: join(HERE, "baseline.json"), today: new Date().toISOString().slice(0, 10) };
  for (let i = 0; i < argv.length; i += 2) {
    const name = /^--(findings|baseline|today|out)$/.exec(argv[i])?.[1];
    if (!name || argv[i + 1] === undefined) {
      console.error(`gate: unknown or incomplete argument ${argv[i]}`);
      process.exit(2);
    }
    flags[name] = argv[i + 1];
  }
  let scan;
  let baseline;
  try {
    scan = JSON.parse(readFileSync(resolve(flags.findings), "utf8"));
    baseline = JSON.parse(readFileSync(resolve(flags.baseline), "utf8"));
    if (!Array.isArray(scan.findings) || !Array.isArray(baseline.entries)) throw new Error("findings or baseline entries are not lists");
    checkEntries(baseline.entries);
  } catch (error) {
    console.error(`gate: ${error.message}`);
    process.exit(2);
  }
  const result = gate(scan.findings, { ...baseline, scannedTools: scan.complete === false ? [] : (scan.tools ?? []) }, flags.today);
  for (const item of result.blocking) console.log(`BLOCK  ${describe(item)}: not in the baseline`);
  for (const item of result.expired) console.log(`BLOCK  ${describe(item)}: its baseline entry expired on ${item.expires} (${item.reason})`);
  for (const item of result.stale) console.log(`stale  ${item.tool} ${item.fingerprint}: the baseline entry matches nothing now; remove it`);
  for (const item of result.empty) console.log(`BLOCK  ${item.tool}: a complete scan reported no finding while ${item.stale} reviewed baseline entr${item.stale === 1 ? "y" : "ies"} went stale; a scan that read nothing is not a pass`);
  const summary = `gate: ${scan.findings.length} finding(s): ${result.blocking.length + result.expired.length + result.empty.length} blocking, ${result.accepted.length} accepted by the baseline, ${result.reported.length} below the merge threshold, ${result.stale.length} stale baseline entr${result.stale.length === 1 ? "y" : "ies"}`;
  console.log(summary);
  if (flags.out) mkdirSync(dirname(resolve(flags.out)), { recursive: true });
  if (flags.out) writeFileSync(resolve(flags.out), `${JSON.stringify({ today: flags.today, ...result }, null, 2)}\n`);
  // exitCode, not process.exit(): exit() can cut off stdout still queued for a pipe (a long list of
  // stale entries was truncated mid-line, losing the BLOCK lines and the summary after it).
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
