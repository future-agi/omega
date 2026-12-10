// Differential acceptance specification, NOT a production parser. Each stage changes exactly
// one declared predecessor behavior. Exact endpoint equality is mandatory: syntax elsewhere in
// an input, a case name, or merely a nonempty reason set can never authorize a difference.
import assert from "node:assert/strict";
import { isDeepStrictEqual as equal } from "node:util";
import { scan, projection, record, subtract } from "./fence-oracle.mjs";

const labels = ["Breaking", "Added"];
const predicates = Object.freeze({
  indentation: "shared projection changes only when the old 0-3-space mask is replaced by the independent all-indent mask",
  tildes: "package projection changes when tilde-prefix toggles are added to the predecessor's backtick-prefix toggles",
  closer: "package projection changes when those toggles are replaced by same-character, sufficient-length, bare closers",
  fencedHeadings: "package projection changes when section/topic boundaries and initial fence state use the full-document mask",
  continuation: "package projection changes only by retaining a nonheading/nonitem continuation after held blank lines",
  bodyIdentity: "maintenance changes only by matching complete bodies instead of first lines",
  occurrenceTopic: "root maintenance changes only by retaining surviving occurrences instead of reselecting earliest matching bodies"
});

function split(entries, keys, key) {
  const remaining = [...keys], listed = [], rest = [];
  for (const entry of entries) {
    const index = remaining.indexOf(entry[key]);
    if (index < 0) rest.push(entry);
    else { remaining.splice(index, 1); listed.push(entry); }
  }
  return { listed, rest };
}

// The predecessor's toggle, with only the explicitly selected tilde extension. Later stages
// use the independent character-counting specification, never production fence detection.
function toggleMask(lines, tildes) {
  let open = false;
  return lines.map((line) => {
    const trimmed = line.trim();
    const marker = trimmed.startsWith("```") || (tildes && trimmed.startsWith("~~~"));
    const code = open || marker;
    if (marker) open = !open;
    return code ? null : line;
  });
}

// Stages 0..4: verbatim-package semantics, +tildes, +strict closers, +fenced boundaries,
// +complete continuations. Crucially, the unlisted H1 termination behavior is NOT changed.
// We first compare stage 0 to the actual verbatim fixture and finally compare stage 4 to the
// actual current output. A missing semantic rule at either endpoint is a hard failure.
function packageProjection(text, label, stage) {
  const { lines, visible } = scan(text);
  const safeHeadings = stage >= 3;
  const bounds = projection(lines, safeHeadings ? visible : lines, { label });
  const [start, end, from, to] = bounds.bounds;
  if (start < 0 || from < 0) return { found: bounds.found, bounds: bounds.bounds, entries: [] };
  const section = lines.slice(from + 1, end);
  const mask = safeHeadings ? visible.slice(from + 1, end)
    : stage >= 2 ? scan(section.join("\n")).visible : toggleMask(section, stage >= 1);
  const entries = [];
  let topic = null, entry = null, held = [];
  for (let index = from + 1; index < to; index++) {
    const line = lines[index], code = mask[index - from - 1] === null;
    if (!line.trim()) { if (entry) held.push(line); continue; }
    if (!code && line.startsWith("- ")) entries.push((entry = { topic, lines: [line] }));
    else if (!code && /^#{1,6} /.test(line)) {
      if (line.startsWith("#### ")) topic = line.slice(5).trim();
      entry = null;
    } else if (entry && (stage >= 4 || !held.length || code || /^\s/.test(line))) entry.lines.push(...held, line);
    else entry = null;
    held = [];
  }
  return { found: bounds.found, bounds: bounds.bounds, entries: entries.map((e) => ({ topic: e.topic, ...record(e.lines.join("\n")) })) };
}
function packagePair(row, stage) {
  const project = (text) => Object.fromEntries(labels.map((label) => [label, packageProjection(text, label, stage)]));
  return { now: project(row.text), then: project(row.shipped ?? row.text) };
}
function combined(pair, key = "body") {
  return { ...pair.now, maintenance: Object.fromEntries(labels.map((label) => [label, subtract(pair.now[label].entries, pair.then[label].entries, key)])) };
}
function changedFields(before, after) {
  const fields = [];
  for (const label of labels) {
    if (before[label].found !== after[label].found) fields.push(`${label}.found`);
    if (!equal(before[label].bounds, after[label].bounds)) fields.push(`${label}.boundaries`);
    if (before[label].entries.length !== after[label].entries.length) fields.push(`${label}.count`);
    for (const field of ["body", "topic", "text"]) {
      if (!equal(before[label].entries.map((e) => e[field]), after[label].entries.map((e) => e[field]))) fields.push(`${label}.${field}`);
    }
    if (!equal(before.maintenance[label], after.maintenance[label])) fields.push(`${label}.maintenance`);
  }
  return fields;
}

function classify(id, predecessor, before, after, stages, fieldsOf = changedFields) {
  assert.deepEqual(before, stages[0].value, `${id}: unlisted ${predecessor} predecessor behavior`);
  assert.deepEqual(after, stages.at(-1).value, `${id}: unlisted ${predecessor} divergence`);
  const fields = fieldsOf(before, after);
  if (!fields.length) return [];
  const reasons = [];
  for (let index = 1; index < stages.length; index++) {
    const { key, value } = stages[index];
    // Exact input-class predicate: running ONLY this named semantic substitution changes
    // these particular output fields on this input. This is not marker-presence matching.
    const affected = fieldsOf(stages[index - 1].value, value).filter((field) => fields.includes(field));
    if (affected.length) reasons.push({ key, inputClass: predicates[key], fields: affected });
  }
  for (const field of fields) assert.ok(reasons.some((r) => r.fields.includes(field)), `${id}: unlisted field ${field}`);
  return [{ id, predecessor, classification: "EXPECTED", fields, reasons, before, after }];
}

export function classifiedDifferences(row, now, then, legacy) {
  const current = combined({ now: now.current, then: then.current });
  const expectedPair = { now: {}, then: {} };
  for (const [side, text] of [["now", row.text], ["then", row.shipped ?? row.text]]) {
    const { lines, visible } = scan(text);
    for (const label of labels) expectedPair[side][label] = projection(lines, visible, { label });
  }
  const expectedShared = combined(expectedPair);
  const oldShared = combined({ now: now.shared, then: then.shared });
  const rows = classify(row.id, "shared", oldShared, current, [
    { value: oldShared }, { key: "indentation", value: expectedShared }
  ]);
  const pairs = Array.from({ length: 5 }, (_, stage) => packagePair(row, stage));
  // Verify both inputs separately: a shipped-side defect must not be concealed by subtraction.
  for (const [side, actual] of [["now", now], ["then", then]]) {
    assert.deepEqual(pairs[0][side], actual.package, `${row.id}: unlisted ${side} predecessor behavior`);
    assert.deepEqual(pairs.at(-1)[side], actual.current, `${row.id}: unlisted ${side} package divergence`);
  }
  const keys = [null, "tildes", "closer", "fencedHeadings", "continuation"];
  const packageStages = pairs.map((pair, index) => ({ key: keys[index], value: combined(pair, "first") }));
  packageStages.push({ key: "bodyIdentity", value: combined(pairs.at(-1)) });
  const oldPackage = { ...now.package, maintenance: Object.fromEntries(labels.map((label) => [label,
    legacy.byFirstLine(now.package[label].entries, then.package[label].entries.map((e) => e.first)).rest
  ])) };
  rows.push(...classify(row.id, "package", oldPackage, current, packageStages));

  // Original root consumer: counted pending bodies, but reselected notes by first line.
  // Apply only the reader substitutions, complete-body matching, then occurrence retention.
  const pendingOld = subtract(now.shared.Breaking.entries, then.shared.Breaking.entries);
  const pendingNew = subtract(expectedPair.now.Breaking.entries, expectedPair.then.Breaking.entries);
  const select = (entries, pending, key) => split(entries, pending.map((e) => e.body), key).listed;
  const oldRoot = legacy.byFirstLine(now.package.Breaking.entries, pendingOld.map((e) => e.body)).listed;
  assert.deepEqual(oldRoot, select(now.package.Breaking.entries, pendingOld, "first"), `${row.id}: unlisted root predecessor behavior`);
  const rootStages = [{ value: oldRoot }, { key: "indentation", value: select(now.package.Breaking.entries, pendingNew, "first") }];
  for (let index = 1; index < pairs.length; index++) rootStages.push({ key: keys[index], value: select(pairs[index].now.Breaking.entries, pendingNew, "first") });
  rootStages.push({ key: "bodyIdentity", value: select(pairs.at(-1).now.Breaking.entries, pendingNew, "body") });
  rootStages.push({ key: "occurrenceTopic", value: subtract(pairs.at(-1).now.Breaking.entries, pairs.at(-1).then.Breaking.entries) });
  rows.push(...classify(row.id, "root-consumer", oldRoot, current.maintenance.Breaking, rootStages,
    (before, after) => equal(before, after) ? [] : ["Breaking.rootMaintenance"]));
  return rows;
}
