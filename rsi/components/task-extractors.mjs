// Agent-visible task extractors (known issue #84, r3). With the behaviour sandbox on, the candidate's runner reads a STAGED copy of each task
// input, never the original. A task file that mixes questions with expected answers cannot be copied whole, so each known format has an
// extractor that writes a new file holding only what the unsandboxed runner gives the agent:
//   gaia     a JSON array of rows: id, question, level, file_name, path (the fields gaia-adapter.mjs load() keeps; `gold` is _gold)
//   finance  a CSV: the Question and Question Type columns (finance-adapter.mjs FINANCE_LOADER_PROGRAM reads these and Rubric)
//   arc      one JSON task file: train pairs and test INPUTS (task-reference.mjs loadArcTaskFile builds {train, test} and strips test[].output)
// What each drops is what the grader's own constant names (REFERENCE_FIELDS in rsi/runtime/omega-org/task-reference.mjs: gaia _gold,
// finance _gold and _rubric, arc test[].output), and everything the adapter does not read. A file the extractor does not recognise is
// refused ({ ok: false }): it stays unstaged and the lane is held; it is never copied whole.
import { REFERENCE_FIELDS } from "../runtime/omega-org/task-reference.mjs";

/** The row fields gaia-adapter.mjs load() reads for the agent (the others, gold included, are never copied). */
export const GAIA_VISIBLE_FIELDS = Object.freeze(["id", "question", "level", "file_name", "path"]);
/** The finance CSV columns the runner's loader reads for the agent; Rubric is a reference column, written back empty so the loader still parses. */
export const FINANCE_VISIBLE_COLUMNS = Object.freeze(["Question", "Question Type"]);
export const FINANCE_REFERENCE_COLUMN = "Rubric";
// Each reference field the grader names maps to the source key this module must not copy (the leading underscore is the in-memory form).
const sourceKey = (field) => field.replace(/^_/, "");
const GAIA_REFERENCE_SOURCE = REFERENCE_FIELDS.gaia.map(sourceKey);
if (GAIA_VISIBLE_FIELDS.some((name) => GAIA_REFERENCE_SOURCE.includes(name)) || !REFERENCE_FIELDS.finance.includes("_rubric") || !REFERENCE_FIELDS.arc.includes("test[].output")) {
  throw new Error("task-extractors: the visible field lists overlap the grader's reference fields");
}
const MAX_BYTES = 64 * 1024 ** 2;
const refuse = (reason) => ({ ok: false, reason });
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const parseJson = (bytes) => { if (bytes.length > MAX_BYTES) return undefined; try { return JSON.parse(Buffer.from(bytes).toString("utf8")); } catch { return undefined; } };

/** { ok: true, bytes, rows } | { ok: false, reason }. `attachment(path) -> staged path | null` (optional) restages a row's attached file. */
export function extractGaiaTasks(bytes, { attachment } = {}) {
  const raw = parseJson(bytes);
  if (!Array.isArray(raw) || !raw.every(isObject)) return refuse("gaia: not an array of task rows");
  const rows = raw.map((row) => {
    const out = {};
    for (const name of GAIA_VISIBLE_FIELDS) if (Object.hasOwn(row, name)) out[name] = row[name];
    if (typeof attachment === "function" && typeof out.path === "string" && out.path.trim() !== "") out.path = attachment(out.path) ?? out.path;
    return out;
  });
  return { ok: true, bytes: Buffer.from(JSON.stringify(rows)), rows: rows.length };
}

/** RFC 4180 records (quoted cells may hold commas, quotes and line breaks), or null when a quote never closes. */
function parseCsv(text) {
  const records = []; let row = [], cell = "", quoted = false, started = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += ch;
    } else if (ch === '"' && cell === "") { quoted = true; started = true; }
    else if (ch === ",") { row.push(cell); cell = ""; started = true; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      if (started || cell !== "") { row.push(cell); records.push(row); }
      row = []; cell = ""; started = false;
    } else { cell += ch; started = true; }
  }
  if (quoted) return null;
  if (started || cell !== "") { row.push(cell); records.push(row); }
  return records;
}
const quoteCell = (cell) => '"' + String(cell).replaceAll('"', '""') + '"';

/** { ok: true, bytes, rows } | { ok: false, reason }. The Rubric column is written as "[]" (no criteria) so the runner's loader still parses. */
export function extractFinanceTasks(bytes) {
  if (bytes.length > MAX_BYTES) return refuse("finance: file too large");
  const records = parseCsv(Buffer.from(bytes).toString("utf8").replace(/^﻿/, ""));
  if (!records || records.length < 1) return refuse("finance: not a CSV");
  const header = records[0];
  const wanted = [...FINANCE_VISIBLE_COLUMNS, FINANCE_REFERENCE_COLUMN];
  const index = wanted.map((name) => header.indexOf(name));
  if (index.some((i) => i < 0)) return refuse("finance: missing a column the loader reads");
  const lines = [wanted.map(quoteCell).join(",")];
  for (const record of records.slice(1)) {
    if (record.length !== header.length) return refuse("finance: a row does not match the header");
    lines.push([...FINANCE_VISIBLE_COLUMNS.map((_, k) => quoteCell(record[index[k]])), quoteCell("[]")].join(","));
  }
  return { ok: true, bytes: Buffer.from(lines.join("\n") + "\n"), rows: records.length - 1 };
}

/** { ok: true, bytes } | { ok: false, reason }: {train, test:[{input}]} from one ARC task file. */
export function extractArcTask(bytes) {
  const raw = parseJson(bytes);
  if (!isObject(raw) || !Array.isArray(raw.train) || !Array.isArray(raw.test) || !raw.test.every(isObject)) return refuse("arc: not a task file");
  return { ok: true, bytes: Buffer.from(JSON.stringify({ train: raw.train, test: raw.test.map((pair) => ({ input: pair.input })) })) };
}

/** True when the parsed JSON has a top-level `test` key (an ARC-shaped file that is not a task file must not be copied whole). */
export function hasTestKey(bytes) { const raw = parseJson(bytes); return isObject(raw) && Object.hasOwn(raw, "test"); }

/** The extractor for a gate data variable's role, or null (unknown formats are never staged). */
export const TASK_FILE_FORMATS = Object.freeze({ OMEGA_GAIA_TASKS_FILE: "gaia", OMEGA_FINANCE_TASKS_FILE: "finance" });
export const EXTRACTORS = Object.freeze({ gaia: extractGaiaTasks, finance: extractFinanceTasks, arc: extractArcTask });
