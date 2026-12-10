// WebVoyager corpus builder — 643 live-site web tasks (MinorJerry/WebVoyager,
// data/WebVoyager_data.jsonl) as normalized PTY-harness records.
//
// Classification is honest and per-record: runnable:true only for tasks whose
// official reference answer (data/reference_answer.json) is type="golden" AND
// parses into deterministic checkable fact tokens; every other task is
// runnable:false with the precise reason (official scoring is a GPT-4V judge,
// which this program deliberately does not use — CORPUS-REBUILD Tier 2).
//
// Reference answers are OPERATOR-SIDE ONLY: they live in the `webvoyager`
// block + `oracle` marker, never in turn text, and must be redacted from
// public projections exactly like swebench.testPatch.
//
// WEAKEST-DETERMINISM CAVEAT: tasks run against live public websites. Sites
// drift and flows die; golden answers were annotated in early 2024. Grading is
// deterministic against the pinned reference, not against today's live truth.
//
// Usage:
//   node webvoyager-corpus.mjs [--lock <lock.json>] [--checkout <dir>] [--summary]
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  WEBVOYAGER_FAMILY,
  WEBVOYAGER_ORACLE_KIND,
  classifyWebVoyagerReference,
} from "./webvoyager-evaluator.mjs";

export { WEBVOYAGER_FAMILY } from "./webvoyager-evaluator.mjs";
export const WEBVOYAGER_LOCK_KEY = "webvoyager";
export const WEBVOYAGER_RECORDS = 643;
export const WEBVOYAGER_RUNTIME = "webvoyager-live-web-runtime/v1";
export const WEBVOYAGER_ROOT_ENV = "TUI_SIM_WEBVOYAGER_ROOT";
// Mirrors select-batch timeoutFor(longRunning) so scheduling parity with the
// existing browser family (webarena) is explicit.
export const WEBVOYAGER_TIMEOUT_MS = 230_000;

const here = dirname(fileURLToPath(import.meta.url));
// pty-harness -> tui-real-simulation -> programs -> docs -> omega checkout root.
const DEFAULT_CHECKOUT = resolve(here, "..", "..", "..", "..", "research", "repos", "webvoyager");

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function requiredRecord(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value;
}

function requiredString(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

export function defaultWebVoyagerLockPath() {
  return resolve(here, "source-locks", "webvoyager.lock.json");
}

export function resolveWebVoyagerCheckout(env = process.env) {
  const override = String(env[WEBVOYAGER_ROOT_ENV] ?? "").trim();
  return resolve(override.length > 0 ? override : DEFAULT_CHECKOUT);
}

export function validateWebVoyagerLock(lock) {
  requiredRecord(lock, "WebVoyager source lock");
  if (lock.schemaVersion !== 1) {
    throw new Error(`unsupported WebVoyager lock schemaVersion ${String(lock.schemaVersion)}`);
  }
  const source = requiredRecord(lock.source, "WebVoyager lock source");
  if (source.family !== WEBVOYAGER_FAMILY) {
    throw new Error(`WebVoyager lock family must be ${WEBVOYAGER_FAMILY}`);
  }
  requiredString(source.dataset, "WebVoyager dataset");
  requiredString(source.repository, "WebVoyager repository");
  if (!/^[a-f0-9]{40}$/u.test(String(source.commit ?? ""))) {
    throw new Error("WebVoyager commit must be a 40-character git sha");
  }
  if (source.records !== WEBVOYAGER_RECORDS) {
    throw new Error(`WebVoyager lock must pin exactly ${WEBVOYAGER_RECORDS} records`);
  }
  for (const key of ["tasks", "referenceAnswers"]) {
    const file = requiredRecord(source.files?.[key], `WebVoyager lock files.${key}`);
    requiredString(file.path, `WebVoyager files.${key}.path`);
    if (!/^[a-f0-9]{64}$/u.test(String(file.sha256 ?? ""))) {
      throw new Error(`WebVoyager files.${key}.sha256 must be a sha256 hex digest`);
    }
  }
  return source;
}

function readPinnedFile(checkout, file, label) {
  const path = resolve(checkout, file.path);
  if (!existsSync(path)) {
    throw new Error(`${label} is missing at ${path}; clone ${WEBVOYAGER_FAMILY} into the locked checkout first`);
  }
  const bytes = readFileSync(path);
  const actual = sha256(bytes);
  if (actual !== file.sha256) {
    throw new Error(`${label} sha256 mismatch (dataset drifted from the lock): expected ${file.sha256}, got ${actual}`);
  }
  return bytes.toString("utf8");
}

export function webVoyagerSiteSlug(siteName) {
  const slug = String(siteName ?? "").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
  if (slug.length === 0) throw new Error(`WebVoyager site name produced an empty slug: ${String(siteName)}`);
  return slug;
}

function parseTasksJsonl(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim().length === 0) continue;
    const row = requiredRecord(JSON.parse(line), "WebVoyager task row");
    requiredString(row.web_name, "WebVoyager task web_name");
    requiredString(row.id, "WebVoyager task id");
    requiredString(row.ques, "WebVoyager task ques");
    requiredString(row.web, "WebVoyager task web");
    const idMatch = /^(.*)--(\d+)$/u.exec(row.id);
    if (idMatch === null || idMatch[1] !== row.web_name) {
      throw new Error(`WebVoyager task id does not follow "<web_name>--<index>": ${row.id}`);
    }
    rows.push({ ...row, index: Number(idMatch[2]) });
  }
  return rows;
}

function parseReferenceAnswers(text) {
  const parsed = requiredRecord(JSON.parse(text), "WebVoyager reference_answer.json");
  const bySite = new Map();
  for (const [siteName, section] of Object.entries(parsed)) {
    requiredRecord(section, `WebVoyager reference section for ${siteName}`);
    const answers = new Map();
    for (const entry of Array.isArray(section.answers) ? section.answers : []) {
      requiredRecord(entry, `WebVoyager reference entry for ${siteName}`);
      if (!Number.isInteger(entry.id)) throw new Error(`WebVoyager reference entry for ${siteName} has a non-integer id`);
      answers.set(entry.id, { type: String(entry.type ?? ""), ans: String(entry.ans ?? "") });
    }
    bySite.set(siteName, { notice: String(section.notice ?? "").trim(), answers });
  }
  return bySite;
}

function turnText(row) {
  return [
    `Browse the live public website ${row.web} to complete this WebVoyager benchmark task (site: ${row.web_name}).`,
    "Live pages may have changed since the task was written; answer from what the site actually shows now and never fabricate values you did not see on the site.",
    `Task: ${row.ques}`,
    "When you are done, state your final answer plainly, including the specific names, numbers, or values the task asks for.",
  ].join("\n\n");
}

/**
 * Normalize one WebVoyager row + its official reference into a corpus record.
 * The model-visible turn carries only the task and live-web guidance; the
 * reference answer and derived match tokens are operator-side oracle material.
 */
export function webVoyagerTask(row, reference, notice, source) {
  const siteSlug = webVoyagerSiteSlug(row.web_name);
  const classified = classifyWebVoyagerReference(reference);
  const publicMaterial = { ques: row.ques, siteName: row.web_name, startUrl: row.web };
  return {
    id: `webvoyager-${siteSlug}-${row.index}`,
    family: WEBVOYAGER_FAMILY,
    benchlmKey: "webVoyager",
    category: "browser",
    longRunning: true,
    timeout: WEBVOYAGER_TIMEOUT_MS,
    runnable: classified.runnable,
    ...(classified.runnable ? {} : { runnableReason: classified.reason }),
    turns: [turnText(row)],
    sourcePrompt: row.ques,
    webvoyager: {
      siteName: row.web_name,
      siteSlug,
      sourceId: row.id,
      index: row.index,
      startUrl: row.web,
      runtime: WEBVOYAGER_RUNTIME,
      // Content identity covers ONLY public material (task text + site), never
      // the reference, so it is safe in public projections (mirrors how
      // terminal-bench excludes solution/ from its content hash).
      contentSha256: sha256(JSON.stringify(publicMaterial)),
      // Operator-side reference material below this line: redact from public
      // artifacts (same handling as swebench.testPatch).
      ...(reference !== undefined ? { reference } : {}),
      ...(notice.length > 0 ? { referenceNotice: notice } : {}),
      ...(classified.runnable ? { matchTokens: classified.tokens } : {}),
    },
    oracle: {
      kind: WEBVOYAGER_ORACLE_KIND,
      operatorSide: true,
      redacted: true,
      grader: "evaluateWebVoyagerTask",
      deterministic: classified.runnable,
      referenceFields: ["webvoyager.reference", "webvoyager.referenceNotice", "webvoyager.matchTokens"],
      ...(classified.runnable ? {} : { unrunnableReason: classified.reason }),
    },
    source: {
      dataset: source.dataset,
      revision: source.commit,
      path: source.files.tasks.path,
      sourceTaskId: row.id,
    },
  };
}

/**
 * Build all 643 WebVoyager corpus records from the pinned local checkout.
 * Fails loud on any dataset drift from the lock (sha256 on both data files).
 */
export async function buildWebVoyagerTasks(options = {}) {
  const lockPath = resolve(options.lockPath ?? defaultWebVoyagerLockPath());
  const checkout = resolve(options.checkout ?? resolveWebVoyagerCheckout(options.env ?? process.env));
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  const source = validateWebVoyagerLock(lock);

  const rows = parseTasksJsonl(readPinnedFile(checkout, source.files.tasks, "WebVoyager task file"));
  if (rows.length !== source.records) {
    throw new Error(`WebVoyager task file has ${rows.length} rows; lock pins ${source.records}`);
  }
  const referenceSections = parseReferenceAnswers(
    readPinnedFile(checkout, source.files.referenceAnswers, "WebVoyager reference answers"),
  );

  const records = [];
  const ids = new Set();
  for (const row of rows) {
    const section = referenceSections.get(row.web_name);
    const reference = section?.answers.get(row.index);
    const task = webVoyagerTask(row, reference, section?.notice ?? "", source);
    if (ids.has(task.id)) throw new Error(`duplicate WebVoyager id: ${task.id}`);
    ids.add(task.id);
    records.push(task);
  }
  if (records.length !== WEBVOYAGER_RECORDS) {
    throw new Error(`WebVoyager produced ${records.length}/${WEBVOYAGER_RECORDS} records`);
  }
  return records;
}

export function summarizeWebVoyagerTasks(records) {
  const bySite = {};
  let runnable = 0;
  const reasons = {};
  for (const task of records) {
    const site = task.webvoyager.siteName;
    bySite[site] ??= { records: 0, runnable: 0 };
    bySite[site].records += 1;
    if (task.runnable === true) {
      runnable += 1;
      bySite[site].runnable += 1;
    } else {
      const reason = String(task.runnableReason ?? "unknown");
      reasons[reason] = (reasons[reason] ?? 0) + 1;
    }
  }
  return { records: records.length, runnable, notRunnable: records.length - runnable, bySite, reasons };
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const options = {};
  let summary = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--lock") options.lockPath = args[++index];
    else if (arg === "--checkout") options.checkout = args[++index];
    else if (arg === "--summary") summary = true;
    else {
      console.error("usage: node webvoyager-corpus.mjs [--lock file] [--checkout dir] [--summary]");
      process.exit(2);
    }
  }
  try {
    const records = await buildWebVoyagerTasks(options);
    const stats = summarizeWebVoyagerTasks(records);
    console.log(`[webvoyager] ${stats.records} records, ${stats.runnable} runnable (deterministic golden match), ${stats.notRunnable} runnable:false`);
    console.log(`[webvoyager] corpus sha256 ${sha256(JSON.stringify(records))}`);
    if (summary) console.log(JSON.stringify(stats, null, 2));
  } catch (error) {
    console.error(`[webvoyager] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
