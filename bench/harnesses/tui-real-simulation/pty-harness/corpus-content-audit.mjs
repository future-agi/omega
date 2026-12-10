import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalJson,
  canonicalMaterialTask,
  materialTaskFingerprint,
} from "./corpus-task-fingerprint.mjs";

const DEFAULT_EXPECTED_RECORDS = 10_000;
const DEFAULT_SAMPLE_LIMIT = 10;
const MISSING_FAMILY = "(missing)";

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sortedCountObject(counts) {
  return Object.fromEntries([...counts.entries()].sort(([left], [right]) => compareText(left, right)));
}

function baseAudit(overrides = {}) {
  return {
    algorithm: "material-execution-v2",
    excludedDiversityFields: ["id", "source ids", "provenance", "taxonomy/display metadata"],
    duplicateGroupLabel: "sha256(canonical material execution projection)",
    totalRecords: 0,
    validTaskRecords: 0,
    invalidTaskRecords: 0,
    validIdRecords: 0,
    missingOrInvalidIdRecords: 0,
    uniqueIds: 0,
    duplicateIdRecords: 0,
    uniqueMaterialFingerprints: 0,
    duplicateMaterialRecords: 0,
    duplicateMaterialGroups: 0,
    recordsInDuplicateMaterialGroups: 0,
    // Compatibility aliases for existing objective/report readers.
    uniquePayloads: 0,
    duplicatePayloadRecords: 0,
    duplicatePayloadGroups: 0,
    recordsInDuplicatePayloadGroups: 0,
    byFamily: {},
    duplicateIdSamples: [],
    largestDuplicateMaterialGroups: [],
    largestDuplicatePayloadGroups: [],
    ...overrides,
  };
}

export function canonicalTaskPayload(task) {
  return canonicalMaterialTask(task);
}

export function auditCorpusRecords(records, options = {}) {
  if (!Array.isArray(records)) {
    return baseAudit({ error: "corpus root must be a JSON array" });
  }

  const sampleLimit = Number.isInteger(options.sampleLimit) && options.sampleLimit >= 0
    ? options.sampleLimit
    : DEFAULT_SAMPLE_LIMIT;
  const idCounts = new Map();
  const fingerprintGroups = new Map();
  const familyStats = new Map();
  let validTaskRecords = 0;
  let validIdRecords = 0;

  records.forEach((task, index) => {
    const validTask = isRecord(task);
    if (validTask) validTaskRecords += 1;
    const id = validTask && typeof task.id === "string" && task.id.trim() !== ""
      ? task.id
      : undefined;
    if (id !== undefined) {
      validIdRecords += 1;
      idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
    }

    const family = validTask && typeof task.family === "string" && task.family !== ""
      ? task.family
      : MISSING_FAMILY;
    const fingerprint = validTask
      ? materialTaskFingerprint(task)
      : `invalid:${canonicalJson(task)}`;
    let group = fingerprintGroups.get(fingerprint);
    if (group === undefined) {
      group = { count: 0, ids: [], recordIndexes: [], familyCounts: new Map() };
      fingerprintGroups.set(fingerprint, group);
    }
    group.count += 1;
    if (id !== undefined) group.ids.push(id);
    group.recordIndexes.push(index);
    group.familyCounts.set(family, (group.familyCounts.get(family) ?? 0) + 1);

    let stats = familyStats.get(family);
    if (stats === undefined) {
      stats = { totalRecords: 0, fingerprints: new Set() };
      familyStats.set(family, stats);
    }
    stats.totalRecords += 1;
    stats.fingerprints.add(fingerprint);
  });

  const duplicateGroups = [...fingerprintGroups.entries()]
    .filter(([, group]) => group.count > 1)
    .map(([sha256, group]) => ({
      sha256,
      count: group.count,
      families: sortedCountObject(group.familyCounts),
      sampleIds: [...group.ids].sort(compareText).slice(0, sampleLimit),
      sampleRecordIndexes: [...group.recordIndexes].sort((left, right) => left - right).slice(0, sampleLimit),
    }))
    .sort((left, right) => right.count - left.count || compareText(left.sha256, right.sha256));
  const byFamily = Object.fromEntries(
    [...familyStats.entries()]
      .sort(([left], [right]) => compareText(left, right))
      .map(([family, stats]) => [family, {
        totalRecords: stats.totalRecords,
        uniqueMaterialFingerprints: stats.fingerprints.size,
        duplicateMaterialRecords: stats.totalRecords - stats.fingerprints.size,
        uniquePayloads: stats.fingerprints.size,
        duplicatePayloadRecords: stats.totalRecords - stats.fingerprints.size,
      }]),
  );
  const duplicateIdSamples = [...idCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id, count]) => ({ id, count }))
    .sort((left, right) => right.count - left.count || compareText(left.id, right.id))
    .slice(0, sampleLimit);
  const uniqueMaterialFingerprints = fingerprintGroups.size;
  const duplicateMaterialRecords = records.length - uniqueMaterialFingerprints;
  const recordsInDuplicateMaterialGroups = duplicateGroups.reduce((total, group) => total + group.count, 0);

  return baseAudit({
    totalRecords: records.length,
    validTaskRecords,
    invalidTaskRecords: records.length - validTaskRecords,
    validIdRecords,
    missingOrInvalidIdRecords: records.length - validIdRecords,
    uniqueIds: idCounts.size,
    duplicateIdRecords: validIdRecords - idCounts.size,
    uniqueMaterialFingerprints,
    duplicateMaterialRecords,
    duplicateMaterialGroups: duplicateGroups.length,
    recordsInDuplicateMaterialGroups,
    uniquePayloads: uniqueMaterialFingerprints,
    duplicatePayloadRecords: duplicateMaterialRecords,
    duplicatePayloadGroups: duplicateGroups.length,
    recordsInDuplicatePayloadGroups: recordsInDuplicateMaterialGroups,
    byFamily,
    duplicateIdSamples,
    largestDuplicateMaterialGroups: duplicateGroups.slice(0, sampleLimit),
    largestDuplicatePayloadGroups: duplicateGroups.slice(0, sampleLimit),
  });
}

export function auditCorpusFile(path, options = {}) {
  try {
    return auditCorpusRecords(JSON.parse(readFileSync(path, "utf8")), options);
  } catch (error) {
    return baseAudit({ error: error instanceof Error ? error.message : String(error) });
  }
}

export function corpusContentUniquenessGate(audit, options = {}) {
  const expectedRecords = Number.isInteger(options.expectedRecords) && options.expectedRecords >= 0
    ? options.expectedRecords
    : Number.isInteger(options.minimumUniquePayloads) && options.minimumUniquePayloads >= 0
      ? options.minimumUniquePayloads
      : DEFAULT_EXPECTED_RECORDS;
  const failureReasons = [];

  if (audit.error !== undefined) {
    failureReasons.push(`corpus could not be audited: ${audit.error}`);
  } else {
    if (audit.totalRecords !== expectedRecords) {
      failureReasons.push(`${audit.totalRecords} corpus record(s) found; exactly ${expectedRecords} are required`);
    }
    if (audit.invalidTaskRecords > 0) {
      failureReasons.push(`${audit.invalidTaskRecords} corpus record(s) are not JSON objects`);
    }
    if (audit.missingOrInvalidIdRecords > 0) {
      failureReasons.push(`${audit.missingOrInvalidIdRecords} corpus record(s) have a missing or invalid id`);
    }
    if (audit.uniqueIds !== expectedRecords) {
      failureReasons.push(`${audit.uniqueIds} unique id(s) found; exactly ${expectedRecords} are required`);
    }
    if (audit.duplicateIdRecords > 0) {
      failureReasons.push(`${audit.duplicateIdRecords} corpus record(s) reuse an id`);
    }
    if (audit.duplicateMaterialRecords > 0) {
      failureReasons.push(
        `${audit.duplicateMaterialRecords} corpus record(s) duplicate material execution semantics across ${audit.duplicateMaterialGroups} group(s)`,
      );
    }
    if (audit.uniqueMaterialFingerprints !== expectedRecords) {
      failureReasons.push(`${audit.uniqueMaterialFingerprints} material fingerprint(s) found; exactly ${expectedRecords} are required`);
    }
  }

  return {
    id: "corpus_content_uniqueness",
    label: `Exactly ${expectedRecords} task ids and material execution fingerprints exist`,
    status: failureReasons.length === 0 ? "pass" : "missing",
    evidence: { ...audit, expectedRecords, minimumUniquePayloads: expectedRecords, failureReasons },
  };
}

function cli(argv) {
  const here = dirname(fileURLToPath(import.meta.url));
  let corpusPath = resolve(here, "..", "corpus-10k.json");
  let expectedRecords = DEFAULT_EXPECTED_RECORDS;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--corpus") {
      corpusPath = resolve(argv[++index] ?? "");
    } else if (arg === "--expected-count" || arg === "--minimum-unique") {
      expectedRecords = Number(argv[++index]);
    } else if (arg === "--help" || arg === "-h") {
      console.error("usage: node corpus-content-audit.mjs [--corpus path] [--expected-count n]");
      return 2;
    } else {
      console.error(`unknown option: ${arg}`);
      return 2;
    }
  }

  if (!Number.isInteger(expectedRecords) || expectedRecords < 0) {
    console.error("--expected-count must be a non-negative integer");
    return 2;
  }
  const gate = corpusContentUniquenessGate(auditCorpusFile(corpusPath), { expectedRecords });
  console.log(JSON.stringify(gate, null, 2));
  return gate.status === "pass" ? 0 : 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = cli(process.argv.slice(2));
}
