// Annotation-quality quarantine mechanism for the Omega PTY benchmark corpus.
//
// Some corpus tasks ship DEFECTIVE gold: the canonical solution contradicts the
// problem statement, the pinned reference has drifted / is contested, or the
// official grader enforces an unstated-edge convention not derivable from the
// spec. Grading a semantically-correct model answer against a wrong gold is a
// HARNESS defect, not a model failure. Such tasks must be EXCLUDED from the
// runnable/scored pool (marked quarantined:true / runnable:false) and never
// counted as model failures.
//
// This module is the SINGLE, GENERAL mechanism. It carries no task-specific
// knowledge: the quarantine list is a data file keyed by task id, and every
// entry holds only a prose reason + operator-side evidence pointer. No expected
// answer / gold value is ever loaded, stored, or surfaced here.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_ANNOTATION_QUARANTINE_PATH = resolve(
  here,
  "annotation-quarantine.json",
);

// Answer-baking guard: an entry may carry ONLY these keys. Any other key
// (answer, gold, want, expected, value, count, solution, canonical, ...) is a
// hard error, so a defective-gold VALUE can never be smuggled into the list.
const ALLOWED_ENTRY_KEYS = new Set(["reason", "evidence", "source", "category"]);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Load + validate the curated quarantine list. Returns a frozen structure with
 * an `entries` Map (id -> {reason, evidence, source, category?}) and an `ids`
 * Set. A missing file is treated as an empty (no-op) list so callers degrade
 * safely. Throws on a malformed list or a disallowed entry key.
 */
export function loadAnnotationQuarantine(path = DEFAULT_ANNOTATION_QUARANTINE_PATH) {
  if (!existsSync(path)) {
    return Object.freeze({ schemaVersion: 0, entries: new Map(), ids: new Set(), path });
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`annotation-quarantine list is not valid JSON (${path}): ${error.message}`);
  }
  if (!isRecord(parsed) || !isRecord(parsed.entries)) {
    throw new Error(`annotation-quarantine list must be an object with an "entries" object (${path})`);
  }

  const entries = new Map();
  for (const [id, entry] of Object.entries(parsed.entries)) {
    if (!nonEmptyString(id)) {
      throw new Error(`annotation-quarantine entry has an empty task id (${path})`);
    }
    if (!isRecord(entry)) {
      throw new Error(`annotation-quarantine entry "${id}" must be an object (${path})`);
    }
    for (const key of Object.keys(entry)) {
      if (!ALLOWED_ENTRY_KEYS.has(key)) {
        throw new Error(
          `annotation-quarantine entry "${id}" has disallowed key "${key}"; only ${[...ALLOWED_ENTRY_KEYS].join(", ")} are permitted (no answer/gold values)`,
        );
      }
    }
    if (!nonEmptyString(entry.reason)) {
      throw new Error(`annotation-quarantine entry "${id}" must have a non-empty prose "reason" (${path})`);
    }
    if (!nonEmptyString(entry.evidence)) {
      throw new Error(`annotation-quarantine entry "${id}" must have a non-empty "evidence" pointer (${path})`);
    }
    if (!nonEmptyString(entry.source)) {
      throw new Error(`annotation-quarantine entry "${id}" must have a non-empty "source" pointer (${path})`);
    }
    entries.set(id, Object.freeze({
      reason: entry.reason,
      evidence: entry.evidence,
      source: entry.source,
      ...(entry.category !== undefined ? { category: entry.category } : {}),
    }));
  }

  return Object.freeze({
    schemaVersion: Number(parsed.schemaVersion ?? 1),
    entries,
    ids: new Set(entries.keys()),
    path,
  });
}

/**
 * Convenience: the set of quarantined task ids from the default (or given) list.
 */
export function annotationQuarantineIdSet(pathOrQuarantine = DEFAULT_ANNOTATION_QUARANTINE_PATH) {
  const quarantine = typeof pathOrQuarantine === "string" || pathOrQuarantine === undefined
    ? loadAnnotationQuarantine(pathOrQuarantine)
    : pathOrQuarantine;
  return quarantine.ids;
}

/**
 * True when a task is annotation-quarantined — either the record already carries
 * quarantined:true (persisted by the builder) OR its id is on the given list.
 * Callers exclude these from the runnable/scored pool.
 */
export function isTaskAnnotationQuarantined(task, ids) {
  if (task?.quarantined === true) return true;
  const set = ids instanceof Set ? ids : annotationQuarantineIdSet(ids);
  return set.has(String(task?.id ?? ""));
}

/**
 * Mark every corpus record whose id is on the quarantine list. Mutates records
 * in place: sets quarantined:true, runnable:false, and attaches the prose reason
 * (never a gold value). Returns a summary the builder can fold into its report.
 *
 * quarantined:true / runnable:false live OUTSIDE the material-execution
 * projection, so marking does not perturb task fingerprints or corpus identity.
 */
export function markAnnotationQuarantinedRecords(records, pathOrQuarantine = DEFAULT_ANNOTATION_QUARANTINE_PATH) {
  const quarantine = typeof pathOrQuarantine === "string" || pathOrQuarantine === undefined
    ? loadAnnotationQuarantine(pathOrQuarantine)
    : pathOrQuarantine;
  const matchedIds = [];
  const perId = {};
  const seen = new Set();
  for (const record of Array.isArray(records) ? records : []) {
    const id = String(record?.id ?? "");
    const entry = quarantine.entries.get(id);
    if (entry === undefined) continue;
    record.quarantined = true;
    record.runnable = false;
    record.quarantineReason = entry.reason;
    if (entry.category !== undefined) record.quarantineCategory = entry.category;
    if (!seen.has(id)) {
      seen.add(id);
      matchedIds.push(id);
      perId[id] = {
        reason: entry.reason,
        evidence: entry.evidence,
        source: entry.source,
        ...(entry.category !== undefined ? { category: entry.category } : {}),
      };
    }
  }
  const missingIds = [...quarantine.ids].filter((id) => !seen.has(id)).sort();
  return {
    listedCount: quarantine.ids.size,
    quarantinedCount: matchedIds.length,
    quarantinedIds: matchedIds.sort(),
    missingIds,
    entries: perId,
  };
}
