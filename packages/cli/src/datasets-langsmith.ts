/**
 * `omega datasets import <name> --from <file> --format langsmith`: the mapping from one example of a LangSmith dataset
 * export to the request body of Studio's addDatasetRow (POST /studio/v1/datasets/{name}/rows, a row of { input, output?, split? }).
 *
 * Supported shapes (all synthetic in the tests; the format is external, so only these are read):
 * - a JSONL file (.jsonl): one example per line;
 * - a JSON file (.json): one array of examples.
 * An example is an object with `inputs` (an object, required) and optionally `outputs` (an object or null), `split` (a
 * string), `splits` (a list of strings), `metadata` (an object or null), `id`, `source_run_id` and `created_at`.
 *
 * Field mapping, decided per FILE (every row of one import has the same shape):
 * - `inputs`  -> the row's `input`. When every example's inputs has exactly one key, and it is the same key, each input is
 *   that key's value; otherwise every input is the whole object. --keep-input-object always keeps the whole object.
 * - `outputs` -> the row's `output` (the reference output), by the same rule, decided on its own over the examples that
 *   have outputs. Null, missing or an empty object `{}`: no output.
 * - `split`, `splits` and `metadata.dataset_split`, read in that order -> the row's `split`: the first one named. A
 *   dataset row has one split, so further splits are counted as not carried (never refused). LangSmith's default split
 *   `base` is no split: it is dropped and counted.
 * - every other field (`metadata` keys other than `dataset_split`, `id`, `source_run_id`, `created_at`, `dataset_id`,
 *   `modified_at`, `runs`, attachments and any other) -> not carried: a Studio dataset row holds an input, an output, a
 *   source, a creation time and a split, and has no metadata field. The import names each such field (a metadata key as
 *   `metadata.<key>`) with the number of examples that have it, at most 20 names, and never prints a value. A null
 *   field holds nothing and is not counted.
 */
import { cutForDisplay } from "./display-cut.js";
import { ownField, regExpExec, regExpTest, splitLiteral } from "./own-fields.js";

/** The split name Studio accepts (STUDIO_DATASET_SPLIT_PATTERN in studio-protocol's dataset.ts). */
const SPLIT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}(?![\s\S])/;
/** LangSmith's default split: an example in no split of its own carries it. */
const DEFAULT_SPLIT = "base";
/** The most field names the not-carried line and --json name; the rest are counted as "+N more". */
const MAX_NAMED = 20;
/** A field or key name is shown in a human line cut to this many characters. */
const SHOWN_NAME = 64;
/** The inputs key `datasets export --format langsmith` wraps a value in (datasets-export-format.ts datasetsLangsmith). */
const EXPORT_INPUT_KEY = "input";

/** What the rows cannot hold, over the whole file: each field by name (first seen first), and the splits left out. */
export interface NotCarried {
  readonly fields: Map<string, number>;
  otherSplits: number;
  baseSplit: number;
}
export function emptyNotCarried(): NotCarried { return { fields: new Map(), otherSplits: 0, baseSplit: 0 }; }

/** One checked example, before the per-file mapping: `where` names it ("line N" or "element N"). */
export interface LangsmithExample {
  readonly where: string;
  readonly inputs: Record<string, unknown>;
  /** Undefined when the example has no outputs: null, missing or `{}`. */
  readonly outputs: Record<string, unknown> | undefined;
  readonly split: string | undefined;
}

/** How a file's inputs or outputs became the rows' values. */
export type FieldRule =
  | { readonly rule: "unwrapped"; readonly key: string; readonly examples: number }
  | { readonly rule: "objects"; readonly reason: string; readonly examples: number }
  | { readonly rule: "none"; readonly examples: 0 };
export interface LangsmithMapping { readonly inputs: FieldRule; readonly outputs: FieldRule }

/** A refusal: the message names the example by `where` and never a value. */
export class LangsmithRefusal extends Error {}

function isObject(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function own(value: Record<string, unknown>, key: string): unknown { return Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
/** Present and not null (an absent field and a null one both mean "not given"). */
function given(value: Record<string, unknown>, key: string): boolean { return Object.hasOwn(value, key) && ownField(value, key) !== null; }

function count(fields: Map<string, number>, name: string): void { fields.set(name, (fields.get(name) ?? 0) + 1); }

/** The split an example is sent with: the first of `split`, `splits` and `metadata.dataset_split`, `base` dropped. */
function splitOf(where: string, example: Record<string, unknown>, notCarried: NotCarried): string | undefined {
  const names: string[] = [];
  const take = (value: unknown) => {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item !== "string" || !regExpTest(SPLIT, item)) {
        throw new LangsmithRefusal(`${where} has a split the dataset cannot hold: a split is 1 to 64 letters, digits or . _ : -, starting with a letter or digit.`);
      }
      if (!names.includes(item)) names.push(item);
    }
  };
  if (given(example, "split")) take(own(example, "split"));
  if (given(example, "splits")) take(own(example, "splits"));
  const metadata = own(example, "metadata");
  if (isObject(metadata) && given(metadata, "dataset_split")) take(own(metadata, "dataset_split"));
  const kept = names.filter((name) => name !== DEFAULT_SPLIT);
  if (kept.length < names.length) notCarried.baseSplit++;
  if (kept.length > 1) notCarried.otherSplits++;
  return kept[0];
}

/** Checks one parsed example and counts what its row cannot hold. `where` is "line N" or "element N". */
export function readLangsmithExample(where: string, example: unknown, notCarried: NotCarried): LangsmithExample {
  if (!isObject(example)) throw new LangsmithRefusal(`${where} is not a JSON object.`);
  if (!Object.hasOwn(example, "inputs") || !isObject(own(example, "inputs"))) throw new LangsmithRefusal(`${where} has no "inputs" object.`);
  const inputs = own(example, "inputs") as Record<string, unknown>;
  let outputs: Record<string, unknown> | undefined;
  if (given(example, "outputs")) {
    const value = own(example, "outputs");
    if (!isObject(value)) throw new LangsmithRefusal(`${where} has "outputs" that is neither an object nor null.`);
    // An empty outputs object, like a null one, means the example has no reference output.
    if (Object.keys(value).length > 0) outputs = value;
  }
  const split = splitOf(where, example, notCarried);
  for (const name of Object.keys(example)) {
    if (name === "inputs" || name === "outputs" || name === "split" || name === "splits" || !given(example, name)) continue;
    const value = own(example, name);
    if (name === "metadata" && isObject(value)) {
      // `dataset_split` was read as the split; every other metadata key is named on its own.
      for (const inner of Object.keys(value)) if (inner !== "dataset_split" && given(value, inner)) count(notCarried.fields, `metadata.${inner}`);
    } else count(notCarried.fields, name);
  }
  return { where, inputs, outputs, split };
}

function decide(objects: readonly Record<string, unknown>[], keepObject: boolean): FieldRule {
  const examples = objects.length;
  if (examples === 0) return { rule: "none", examples: 0 };
  if (keepObject) return { rule: "objects", reason: "--keep-input-object", examples };
  const names = objects.map((object) => Object.keys(object));
  if (!names.every((keys) => keys.length === 1)) return { rule: "objects", reason: "not one key on every example", examples };
  const first = names[0]![0]!;
  if (!names.every((keys) => keys[0] === first)) return { rule: "objects", reason: "keys differ", examples };
  return { rule: "unwrapped", key: first, examples };
}

/** The file's mapping: inputs and outputs each decided over every example (outputs over those that have outputs). */
export function decideLangsmithMapping(examples: readonly LangsmithExample[], keepInputObject: boolean): LangsmithMapping {
  const outputs: Record<string, unknown>[] = [];
  for (const example of examples) if (example.outputs !== undefined) outputs.push(example.outputs);
  return { inputs: decide(examples.map((example) => example.inputs), keepInputObject), outputs: decide(outputs, false) };
}

function sentValue(object: Record<string, unknown>, rule: FieldRule): unknown { return rule.rule === "unwrapped" ? own(object, rule.key) : object; }

/** One example as the row values to send. */
export function langsmithRowValues(example: LangsmithExample, mapping: LangsmithMapping): { input: unknown; output: { readonly value: unknown } | undefined; split: string | undefined } {
  return {
    input: sentValue(example.inputs, mapping.inputs),
    output: example.outputs === undefined ? undefined : { value: sentValue(example.outputs, mapping.outputs) },
    split: example.split
  };
}

function shown(name: string): string { return cutForDisplay(name, SHOWN_NAME, "…"); }

function examplesText(count: number): string { return `${count} example${count === 1 ? "" : "s"}`; }

/** What a rule did, the left column of its mapping line: names are quoted "…" (a terminal shows no Markdown). */
function ruleWhat(rule: FieldRule): string {
  if (rule.rule === "none") return "none";
  if (rule.rule === "objects") return `kept as objects: ${rule.reason}`;
  return `unwrapped key "${shown(rule.key)}"`;
}

/** How many of the file's `total` examples a rule covered: "N of M examples", and for outputs how many had none. */
function ruleCount(name: "inputs" | "outputs", rule: FieldRule, total: number): string {
  if (rule.rule === "none") return "no example had outputs";
  const missing = total - rule.examples;
  return `${rule.examples} of ${examplesText(total)}${name === "outputs" && missing > 0 ? `; ${missing} had no outputs` : ""}`;
}

/** The named fields, first seen first, at most MAX_NAMED, and how many more there are. */
function named(notCarried: NotCarried): { list: [string, number][]; more: number } {
  const all = [...notCarried.fields];
  return { list: all.filter((_, index) => index < MAX_NAMED), more: Math.max(0, all.length - MAX_NAMED) };
}

/**
 * The human lines a LangSmith import prints after its count line: the mapping (one aligned line per side, "N of M
 * examples"), a note when the inputs key is not stored, the fields dropped and the splits not carried.
 */
export function langsmithLines(mapping: LangsmithMapping, notCarried: NotCarried): string[] {
  // Inputs are decided over every example, so their count is the file's.
  const total = mapping.inputs.examples;
  const inputs = ruleWhat(mapping.inputs), outputs = ruleWhat(mapping.outputs);
  // The "(" of the two lines line up, except after "none", which is not padded out to the other side's text.
  const noOutputs = mapping.outputs.rule === "none";
  const width = Math.max(inputs.length, noOutputs ? 0 : outputs.length);
  const lines = [
    `inputs:  ${inputs.padEnd(width)} (${ruleCount("inputs", mapping.inputs, total)})`,
    `outputs: ${noOutputs ? outputs : outputs.padEnd(width)} (${ruleCount("outputs", mapping.outputs, total)})`
  ];
  // The key "input" is the wrapper `datasets export --format langsmith` writes, so it comes back on export: no note.
  if (mapping.inputs.rule === "unwrapped" && mapping.inputs.key !== EXPORT_INPUT_KEY) {
    lines.push(`note: the inputs key "${shown(mapping.inputs.key)}" is not stored, so datasets export --format langsmith cannot write it back; import with --keep-input-object to keep it.`);
  }
  const { list, more } = named(notCarried);
  if (list.length > 0) {
    const parts = list.map(([name, examples]) => `${shown(name)} (${examplesText(examples)})`);
    if (more > 0) parts.push(`+${more} more`);
    lines.push(`dropped: ${parts.join(", ")} — a Studio dataset row has no field for ${list.length + more === 1 ? "it" : "them"}`);
  }
  const splits: string[] = [];
  if (notCarried.otherSplits > 0) splits.push(`other splits not carried on ${examplesText(notCarried.otherSplits)} (each kept its first split)`);
  if (notCarried.baseSplit > 0) splits.push(`default split "${DEFAULT_SPLIT}" not carried on ${examplesText(notCarried.baseSplit)} (sent with no split)`);
  if (splits.length > 0) lines.push(`splits: ${splits.join("; ")}.`);
  return lines;
}

/** The most characters the real import's inputs and outputs line takes before it is printed as two lines. */
const IMPORT_LINE = 120;
/** The most rows by number "(row 3 had none)" lists; above it the rows are counted. */
const LISTED_ROWS = 3;

function rowsText(count: number): string { return `${count} row${count === 1 ? "" : "s"}`; }

/** "(row 3 had none)", "(rows 2 and 3 had none)", or above LISTED_ROWS "(5 rows had none)"; empty when every row had outputs. */
function noneText(rows: readonly number[]): string {
  if (rows.length === 0) return "";
  if (rows.length > LISTED_ROWS) return ` (${rowsText(rows.length)} had none)`;
  const last = rows[rows.length - 1]!;
  const list = rows.length === 1 ? `row ${last}` : `rows ${rows.filter((_, index) => index < rows.length - 1).join(", ")} and ${last}`;
  return ` (${list} had none)`;
}

/** One side of the real import's mapping line: `inputs: took "question" from 3 of 3 rows`, `outputs: took "answer" from 2 of 3 (row 3 had none)`. */
function importSide(name: "inputs" | "outputs", rule: FieldRule, total: number, none: string): string {
  if (rule.rule === "none") return `${name}: none (no row had ${name})`;
  const count = name === "inputs" ? `${rule.examples} of ${rowsText(total)}` : `${rule.examples} of ${total}${none}`;
  if (rule.rule === "objects") return `${name}: kept as objects (${rule.reason}) on ${count}`;
  return `${name}: took "${shown(rule.key)}" from ${count}`;
}

/**
 * The lines a real LangSmith import prints after its count line (UX walk 2): which key it took from inputs and outputs
 * (one line, or two when that passes IMPORT_LINE characters), what it dropped (LangSmith's id, the other fields, and the
 * inputs key name it did not store), and the splits not carried. `noOutputRows` are the row numbers, in file order, of
 * the examples with no outputs. A --dry-run prints langsmithLines instead; --json prints langsmithJson.
 */
export function langsmithImportLines(mapping: LangsmithMapping, notCarried: NotCarried, noOutputRows: readonly number[]): string[] {
  const total = mapping.inputs.examples;
  const inputs = importSide("inputs", mapping.inputs, total, ""), outputs = importSide("outputs", mapping.outputs, total, noneText(noOutputRows));
  const both = `${inputs} · ${outputs}`;
  const lines = both.length <= IMPORT_LINE ? [both] : [inputs, outputs];
  const { list, more } = named(notCarried);
  const dropped = list.map(([name, examples]) => name === "id"
    ? `LangSmith id on ${rowsText(examples)} (Studio rows get their own id)` : `${shown(name)} on ${rowsText(examples)}`);
  if (more > 0) dropped.push(`+${more} more`);
  // The key "input" is the wrapper `datasets export --format langsmith` writes, so it comes back on export: not dropped.
  if (mapping.inputs.rule === "unwrapped" && mapping.inputs.key !== EXPORT_INPUT_KEY) {
    const key = `the key name "${shown(mapping.inputs.key)}" (keep it with --keep-input-object)`;
    dropped.push(dropped.length > 0 ? `and ${key}` : key);
  }
  if (dropped.length > 0) lines.push(`dropped: ${dropped.join(", ")}`);
  const splits: string[] = [];
  if (notCarried.otherSplits > 0) splits.push(`other splits not carried on ${rowsText(notCarried.otherSplits)} (each kept its first split)`);
  if (notCarried.baseSplit > 0) splits.push(`default split "${DEFAULT_SPLIT}" not carried on ${rowsText(notCarried.baseSplit)} (sent with no split)`);
  if (splits.length > 0) lines.push(`splits: ${splits.join("; ")}.`);
  return lines;
}

/** The same, for --json: the mapping, the named fields (at most MAX_NAMED, as a list, never an object keyed by them) and the counts. */
export function langsmithJson(mapping: LangsmithMapping, notCarried: NotCarried) {
  const { list, more } = named(notCarried);
  return {
    mapping,
    notCarried: list.map(([field, examples]) => ({ field, examples })),
    notCarriedMore: more,
    otherSplitsNotCarried: notCarried.otherSplits,
    baseSplitNotCarried: notCarried.baseSplit
  };
}

/**
 * Where JSON.parse stopped in `text` (1-based line and column), read from the "at position N" its message carries.
 * Only the number is read: the message itself can quote the file's text, so it is never shown (jsonErrorReason shows
 * only the reasons on a fixed list). Undefined when the
 * message names no position (for example "Unexpected token …" or "Unexpected end of JSON input").
 */
export function jsonErrorSpot(text: string, error: unknown): { line: number; column: number } | undefined {
  if (!(error instanceof Error)) return undefined;
  const found = regExpExec(/\bat position ([0-9]{1,9})\b/, error.message);
  if (found === null) return undefined;
  const position = Number(found[1]);
  if (!Number.isSafeInteger(position) || position > text.length) return undefined;
  let line = 1, start = 0;
  for (let index = 0; index < position; index++) if (text.charCodeAt(index) === 10) { line++; start = index + 1; }
  return { line, column: position - start + 1 };
}

/**
 * JSON.parse's own reasons that never quote the parsed text (V8's JSON parse messages, read up to " in JSON at position"
 * or " at position"). Only a message on this list is shown, as it is.
 */
const JSON_REASONS: ReadonlySet<string> = new Set([
  "Unexpected end of JSON input",
  "Expected property name or '}'",
  "Expected ',' or '}' after property value",
  "Expected ',' or ']' after array element",
  "Expected ':' after property name",
  "Expected double-quoted property name",
  "Unterminated string",
  "Bad control character in string literal",
  "Bad escaped character",
  "Bad Unicode escape",
  "No number after minus sign",
  "Exponent part is missing a number",
  "Unterminated fractional number",
  "Unexpected non-whitespace character after JSON"
]);
/** What an "Unexpected token …" message is shown as: that message quotes the file's text, so only this fixed phrase is. */
const UNEXPECTED_TOKEN = "Unexpected character";

/**
 * Why JSON.parse refused the text, in the parser's own words when they are on JSON_REASONS, "Unexpected character" for
 * any "Unexpected token …" message, and undefined for any other message. The message itself is never passed through:
 * it can quote the file's text.
 */
export function jsonErrorReason(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const head = splitLiteral(splitLiteral(error.message, " in JSON at position")[0] ?? "", " at position")[0] ?? "";
  if (JSON_REASONS.has(head)) return head;
  return head.startsWith("Unexpected token") ? UNEXPECTED_TOKEN : undefined;
}

/** A .json export that is not valid JSON: where JSON.parse stopped and why, when its message says. */
export class LangsmithJsonError extends LangsmithRefusal {
  constructor(readonly spot: { readonly line: number; readonly column: number } | undefined, readonly reason: string | undefined) { super("not valid JSON"); }
}

/** Parses a .json export: one array of examples. */
export function parseLangsmithArray(text: string): unknown[] {
  let value: unknown;
  try { value = JSON.parse(text); } catch (error) { throw new LangsmithJsonError(jsonErrorSpot(text, error), jsonErrorReason(error)); }
  if (!Array.isArray(value)) throw new LangsmithRefusal("A .json LangSmith export is one array of examples.");
  return value;
}
