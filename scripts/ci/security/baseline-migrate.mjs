#!/usr/bin/env node
// Make each baseline entry's fingerprint a bare sha256 digest, in place.
//
//   node scripts/ci/security/baseline-migrate.mjs [--baseline scripts/ci/security/baseline.json]
//
// An entry's fingerprint used to be the finding's identity string itself (`<rule>:<path>:<sha256>` for
// gitleaks and Semgrep, `<package>:<advisory>` for OSV), in a field once called `key`; gitleaks' generic
// rule read the rule id or a path naming a key, a token or a secret before a digest as a credential. The
// adapters now keep the sha256 of that string (fingerprint.mjs), so the migration replaces each value
// with its sha256 and renames a remaining `key` to `fingerprint` at the same position. It recomputes no
// finding and rescans nothing: the old value is the identity string, so its sha256 is the fingerprint
// the adapter computes for the same finding today. A value that is already a digest is left as it is (a
// second run changes nothing; a digest under `key` is refused, as the kit never wrote one); a value in neither form (fingerprint.mjs IDENTITY_FORMS: the entry's own
// rule and file, or package, before the rest) is refused. No entry is added, dropped or reordered, each
// keeps its own field order, and nothing outside `entries` is touched. The file must be in the form the
// kit writes (2-space JSON, one final newline), so the rewrite changes one line per migrated entry and
// nothing else; the result is read back and each new value checked against the sha256 of the old one.
// It prints counts only, never a value. gate.mjs refuses an entry in the old form and names this script.
// Exit 0 migrated or already migrated; 2 usage, unreadable input or an entry it cannot migrate.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fingerprintOf, IDENTITY_FORMS, isFingerprint } from "./fingerprint.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const format = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** The entry with its identity under `fingerprint` (at the position `key` held, if it had one) set to `value`. */
function rewritten(entry, value) {
  return Object.fromEntries(Object.entries(entry).map(([name, old]) => (name === "key" || name === "fingerprint" ? ["fingerprint", value] : [name, old])));
}

/**
 * The migrated text of a baseline, with counts. Pure. Throws on a file not in the kit's format, on an
 * entry with both fields or with neither, on a value that is neither a digest nor the entry's identity
 * string, and if the result is anything but that rewrite (checked by reading it back, entry by entry).
 * Error messages name an entry by position and tool, never by its value.
 */
export function migrateBaseline(text) {
  let before;
  try {
    before = JSON.parse(text);
  } catch {
    throw new Error("the baseline is not valid JSON"); // JSON.parse's own message quotes the text
  }
  if (!Array.isArray(before?.entries)) throw new Error("the baseline's entries are not a list");
  if (format(before) !== text) throw new Error("the baseline is not in the kit's 2-space JSON form with one final newline; a rewrite would reformat it");
  let rewrittenCount = 0;
  let alreadyMigrated = 0;
  const old = [];
  const entries = before.entries.map((entry, i) => {
    const what = `entry ${i} (${entry?.tool ?? "no tool"})`;
    const hasKey = Object.hasOwn(entry ?? {}, "key");
    const hasFingerprint = Object.hasOwn(entry ?? {}, "fingerprint");
    if (hasKey && hasFingerprint) throw new Error(`${what} has both key and fingerprint; keep the reviewed one by hand`);
    if (!hasKey && !hasFingerprint) throw new Error(`${what} has no key or fingerprint`);
    const value = hasKey ? entry.key : entry.fingerprint;
    if (isFingerprint(value)) {
      // The kit never wrote a digest under `key`: such an entry was edited by hand, so it is not guessed at.
      if (hasKey) throw new Error(`${what} carries key with a bare digest, a form the kit never wrote; rename it to fingerprint by hand after checking it`);
      old.push(null);
      alreadyMigrated += 1;
      return entry;
    }
    const form = Object.hasOwn(IDENTITY_FORMS, entry?.tool ?? "") ? IDENTITY_FORMS[entry.tool] : undefined;
    if (!form) throw new Error(`${what} has no fingerprint recipe for its tool, so its value cannot be digested`);
    if (!form(entry, value)) throw new Error(`${what} has a fingerprint that is neither a sha256 digest nor the identity string its rule, file or package give; fix it by hand`);
    old.push(value);
    rewrittenCount += 1;
    return rewritten(entry, fingerprintOf(value));
  });
  const out = format({ ...before, entries });
  // Read the result back: the same entries in the same order, each digest the sha256 of the old value
  // (computed again here), every other field equal, nothing else changed.
  const after = JSON.parse(out);
  let verified = 0;
  if (after.entries.length !== before.entries.length) throw new Error("the entry count changed");
  before.entries.forEach((entry, i) => {
    const now = after.entries[i];
    const names = Object.keys(entry).map((name) => (name === "key" ? "fingerprint" : name));
    if (JSON.stringify(Object.keys(now)) !== JSON.stringify(names)) throw new Error(`entry ${i}: its fields changed`);
    for (const name of Object.keys(entry)) if (name !== "key" && name !== "fingerprint" && JSON.stringify(now[name]) !== JSON.stringify(entry[name])) throw new Error(`entry ${i}: ${name} changed`);
    if (!isFingerprint(now.fingerprint)) throw new Error(`entry ${i}: the fingerprint is not a sha256 digest`);
    if (old[i] === null) {
      if (now.fingerprint !== entry.fingerprint) throw new Error(`entry ${i}: a digest changed`);
    } else {
      if (now.fingerprint !== fingerprintOf(old[i])) throw new Error(`entry ${i}: the fingerprint is not the sha256 of the old value`);
      verified += 1;
    }
  });
  for (const name of Object.keys(before)) if (name !== "entries" && JSON.stringify(after[name]) !== JSON.stringify(before[name])) throw new Error(`${name} changed`);
  return { text: out, entries: entries.length, rewritten: rewrittenCount, verified, alreadyMigrated };
}

function main() {
  const argv = process.argv.slice(2);
  let file = join(HERE, "baseline.json");
  if (argv.length) {
    if (argv.length !== 2 || argv[0] !== "--baseline") {
      console.error("baseline-migrate: usage: baseline-migrate.mjs [--baseline <file>]");
      process.exit(2);
    }
    file = resolve(argv[1]);
  }
  try {
    const text = readFileSync(file, "utf8");
    const result = migrateBaseline(text);
    if (result.text !== text) writeFileSync(file, result.text);
    console.log(`baseline-migrate: ${file}: ${result.entries} entries: ${result.rewritten} rewritten to the sha256 of the old value (${result.verified} verified), ${result.alreadyMigrated} already a digest`);
  } catch (error) {
    console.error(`baseline-migrate: ${error.message}`);
    process.exit(2);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
