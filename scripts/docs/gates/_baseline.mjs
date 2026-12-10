/**
 * @module gates/_baseline
 *
 * The G1 baseline: the violations of the docs gates in this directory that the tree had when the
 * gates were added, so v1 pages do not block while v2 pages replace them. Spec rule 7.10: the
 * baseline may only shrink, and no packet adds entries to it, except a new gate's first recording
 * (below).
 *
 * File (`scripts/docs/gates/baseline.json` unless `--baseline <file>`):
 *
 *   { "version": 1, "about": "...", "recorded": ["<gate>", ...],
 *     "files": { "<repo-relative page>": { "<gate>/<code>": { "<key>": <count> } } } }
 *
 * A violation is matched by page, gate, code and key, never by line number, so edits elsewhere on
 * a page do not un-baseline it. The key is what the violation is about (the tracker id, the
 * citation, the include target, the missing section), so a new violation of the same kind on a
 * baselined page still fails unless it names the very same thing. Each entry absorbs at most
 * `count` matching violations.
 *
 * Keys are page paths. When a page moves (`git mv`), rename its key here in the same change:
 * `node scripts/docs/gates/_rekey.mjs <old>=<new> ...` does that for this file and the citation lock.
 *
 * How the file changes:
 *   --write-baseline   record every current violation; refused while the file exists, so recording
 *                      from scratch means deleting the file first, which shows in the diff.
 *                      The one exception is a NEW gate: `--write-baseline --only <gate>` on a full
 *                      run (no --paths) adds the violations of gates that have no entry yet, once.
 *                      A gate in `recorded`, or with entries, is refused, so its part may still
 *                      only shrink. `recorded` lists the gates recorded so far, so a gate that had
 *                      no violation when it was recorded cannot be recorded again later.
 *   --update-baseline  shrink: each entry drops to the number of violations that still match it,
 *                      and entries that match nothing are removed. It never adds or raises one.
 *                      An untested-code entry that matches nothing fails the run until it is removed
 *                      (STALE_FAILS); other gates' stale entries are reported as a note.
 *   --release          ignore the baseline: release builds must have no violations at all.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const DEFAULT_BASELINE = "scripts/docs/gates/baseline.json";
export const BASELINE_VERSION = 1;

const ABOUT =
  "Docs-gate violations present when the gates in scripts/docs/gates/ were added (spec 6.2 G1), so v1 pages do not block while v2 replaces them. " +
  "Per page, per gate/code, per key (what the violation is about): how many matching violations are allowed. It may only shrink: " +
  "`node scripts/check-public-docs.mjs --update-baseline` lowers entries to what still matches and never adds one. Rename a page's key when the page moves.";

/** The baseline file, `{ exists: false }`, or `{ error }`. */
export function readBaseline(root, file = DEFAULT_BASELINE) {
  const absolute = path.resolve(root, file);
  if (!existsSync(absolute)) return { exists: false, file, files: {} };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(absolute, "utf8"));
  } catch (error) {
    return { exists: true, file, error: `is not JSON (${error.message})`, files: {} };
  }
  if (parsed?.version !== BASELINE_VERSION || typeof parsed.files !== "object" || parsed.files === null || Array.isArray(parsed.files)) {
    return { exists: true, file, error: `is not a version ${BASELINE_VERSION} gate baseline ({"version": 1, "files": {...}})`, files: {} };
  }
  for (const [page, codes] of Object.entries(parsed.files)) {
    for (const [code, keys] of Object.entries(codes ?? {})) {
      for (const [key, count] of Object.entries(keys ?? {})) {
        if (!Number.isInteger(count) || count < 1) {
          return { exists: true, file, error: `has a bad count for ${page} ${code} ${JSON.stringify(key)} (${JSON.stringify(count)})`, files: {} };
        }
      }
    }
  }
  const recorded = parsed.recorded ?? null;
  if (recorded !== null && (!Array.isArray(recorded) || !recorded.every((name) => typeof name === "string"))) {
    return { exists: true, file, error: "has a `recorded` that is not a list of gate names", files: {} };
  }
  return { exists: true, file, files: parsed.files, recorded };
}

/**
 * Deterministic text: pages, codes and keys sorted; empty maps dropped; trailing newline. `recorded`
 * (the gates whose violations have been recorded, sorted) is written when given.
 */
export function serializeBaseline(files, recorded = null) {
  const sorted = {};
  for (const page of Object.keys(files).sort()) {
    const codes = {};
    for (const code of Object.keys(files[page] ?? {}).sort()) {
      const keys = {};
      for (const key of Object.keys(files[page][code] ?? {}).sort()) {
        if (files[page][code][key] > 0) keys[key] = files[page][code][key];
      }
      if (Object.keys(keys).length > 0) codes[code] = keys;
    }
    if (Object.keys(codes).length > 0) sorted[page] = codes;
  }
  const head = { version: BASELINE_VERSION, about: ABOUT };
  if (recorded !== null) head.recorded = [...new Set(recorded)].sort();
  return `${JSON.stringify({ ...head, files: sorted }, null, 2)}\n`;
}

export function writeBaseline(root, file, files, recorded = null) {
  const absolute = path.resolve(root, file);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, serializeBaseline(files, recorded));
}

const codeOf = (violation) => `${violation.check}/${violation.code}`;
const keyOf = (violation) => String(violation.detail?.key ?? violation.code);

/** `{ files }` counting each violation under page → gate/code → key. */
export function tally(violations) {
  const files = {};
  for (const violation of violations) {
    const codes = (files[violation.file] ??= {});
    const keys = (codes[codeOf(violation)] ??= {});
    keys[keyOf(violation)] = (keys[keyOf(violation)] ?? 0) + 1;
  }
  return files;
}

/**
 * Split violations into those the baseline absorbs and those that still fail. `inScope(file, code)`
 * says which pages and gate/codes were checked (stale entries are counted for those only).
 */
export function applyBaseline(baselineFiles, violations, inScope) {
  const remaining = JSON.parse(JSON.stringify(baselineFiles));
  const failing = [];
  const baselined = [];
  for (const violation of violations) {
    const left = remaining[violation.file]?.[codeOf(violation)]?.[keyOf(violation)] ?? 0;
    if (left > 0) {
      remaining[violation.file][codeOf(violation)][keyOf(violation)] = left - 1;
      baselined.push(violation);
    } else {
      failing.push(violation);
    }
  }
  let stale = 0;
  const staleEntries = [];
  for (const [page, codes] of Object.entries(remaining)) {
    for (const [code, keys] of Object.entries(codes)) {
      if (!inScope(page, code)) continue;
      for (const [key, count] of Object.entries(keys)) {
        stale += count;
        if (count > 0) staleEntries.push({ page, code, key, count });
      }
    }
  }
  return { failing, baselined, stale, staleEntries };
}

/**
 * Gates whose stale baseline entries fail the run. An untested-code key is a block's first line, so a
 * stale one would let a NEW untested block that starts with the same line pass: those must be removed
 * (`pnpm docs:baseline:shrink`) in the change that fixed the old block.
 */
export const STALE_FAILS = new Set(["untested-code"]);

/**
 * The shrunk baseline: for pages and gates in scope, every entry lowered to the violations that
 * still match it (entries that match nothing disappear); the rest keep their entries (a
 * `--paths` or `--only` run cannot drop what it did not check). Never adds.
 */
export function shrinkBaseline(baselineFiles, violations, inScope) {
  const now = tally(violations);
  const out = {};
  let removed = 0;
  for (const [page, codes] of Object.entries(baselineFiles)) {
    for (const [code, keys] of Object.entries(codes)) {
      for (const [key, count] of Object.entries(keys)) {
        const kept = inScope(page, code) ? Math.min(count, now[page]?.[code]?.[key] ?? 0) : count;
        removed += count - kept;
        if (kept > 0) ((out[page] ??= {})[code] ??= {})[key] = kept;
      }
    }
  }
  return { files: out, removed };
}

/**
 * Gates already recorded: those listed in `recorded` (a gate with no violation when it was recorded
 * has no entry, and must not be recorded again later), plus any gate that has an entry.
 */
export function recordedGates(files, recorded = null) {
  const gates = new Set(recorded ?? []);
  for (const codes of Object.values(files)) for (const code of Object.keys(codes ?? {})) gates.add(code.split("/")[0]);
  return gates;
}

/** `base` with `added` laid over it; the caller makes sure the two share no gate/code. */
export function mergeTallies(base, added) {
  const out = JSON.parse(JSON.stringify(base));
  for (const [page, codes] of Object.entries(added)) {
    for (const [code, keys] of Object.entries(codes)) {
      for (const [key, count] of Object.entries(keys)) ((out[page] ??= {})[code] ??= {})[key] = count;
    }
  }
  return out;
}
