// BrowseComp corpus builder — 1,266 OpenAI web-research questions
// (openai/simple-evals browse_comp_test_set.csv, XOR-encrypted) as
// deterministically-gradeable PTY-harness "browsecomp" records.
//
// Oracle discipline: the gold answer stays in the record ONLY in the official
// encrypted form (browsecomp.answerEncrypted + browsecomp.canary). Build-time
// decodes it once, operator-side, purely to validate decodability and to store
// a salted normalized-gold sha256 for audit; the plaintext is discarded and
// never appears in turn text, evaluator metadata, or any output. Questions are
// decoded into the model-visible turn (they are model-visible by design).
//
// Grading: browsecomp-evaluator.mjs (deterministic normalized exact-match —
// a DELIBERATE substitution for the official LLM judge; see the source lock
// and INTEGRATION-browsecomp.md). Live-web answer drift caveat applies.
//
// Usage:
//   node browsecomp-corpus.mjs [--lock <lock.json>] [--cache-dir <dir>] [--offline] [--gold-check]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";
import {
  BROWSECOMP_EXACT_MATCH_KIND,
  BROWSECOMP_FAMILY,
  BROWSECOMP_NORMALIZATION_VERSION,
  browseCompContestedEntry,
  decryptBrowseCompCiphertext,
  normalizeBrowseCompAnswer,
  runBrowseCompGoldCheck,
  sha256Hex,
} from "./browsecomp-evaluator.mjs";

export const BROWSECOMP_LOCK_KEY = "browsecomp";
export const BROWSECOMP_RECORDS = 1266;
export const BROWSECOMP_RUNTIME = "browsecomp-task-runtime/v1";
// HARNESS DEFAULT, NOT A BENCHMARK CONTRACT. BrowseComp publishes no per-task agent time limit; this
// number was a copy of `select-batch timeoutFor(longRunning)` — the flat ladder — frozen into the
// corpus at build time, where it then OUT-RANKED the ladder it was copied from. On corpus-10k that
// cost eleven of eighteen BrowseComp attempts, every one ended by the clock.
//
// Selection now floors a family-wide default by the task's work shape (see `select-batch.mjs`
// `familyDefaultBudgets`), so this value can no longer cap a research task below its work shape. It
// stays only as the corpus-level default and must NEVER be re-tuned to "match" the ladder again:
// duplicating a policy is what made it unchangeable without a corpus rebuild.
export const BROWSECOMP_TIMEOUT_MS = 230_000;
export const BROWSECOMP_GOLD_HASH_SALT = "browsecomp-gold/v1";

const here = dirname(fileURLToPath(import.meta.url));
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const BASE64_FIELD = /^[A-Za-z0-9+/]+={0,2}$/u;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requiredString(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

export function defaultBrowseCompLockPath() {
  return resolve(here, "source-locks", "browsecomp.lock.json");
}

export function defaultBrowseCompCacheDir(env = process.env) {
  return resolve(
    env.TUI_SIM_CORPUS_CACHE ??
    resolve(env.XDG_CACHE_HOME ?? resolve(homedir(), ".cache"), "omega", "tui-real-simulation"),
  );
}

export function browseCompCacheFileName(source) {
  return `browsecomp-${source.csvSha256.slice(0, 12)}.csv`;
}

export function validateBrowseCompLock(lock) {
  if (!isRecord(lock)) throw new Error("BrowseComp source lock must be a JSON object");
  if (lock.schemaVersion !== 1) {
    throw new Error(`unsupported BrowseComp lock schemaVersion ${String(lock.schemaVersion)}`);
  }
  const source = lock.source;
  if (!isRecord(source)) throw new Error("BrowseComp lock is missing source");
  if (source.family !== BROWSECOMP_FAMILY) {
    throw new Error(`BrowseComp lock family must be ${BROWSECOMP_FAMILY}`);
  }
  requiredString(source.dataset, "BrowseComp dataset");
  requiredString(source.datasetUrl, "BrowseComp datasetUrl");
  if (!SHA256_HEX.test(String(source.csvSha256))) {
    throw new Error("BrowseComp csvSha256 must be a lowercase sha256 hex digest");
  }
  if (!Number.isInteger(source.records) || source.records < 1) {
    throw new Error("BrowseComp lock records must be a positive integer");
  }
  return source;
}

export function loadBrowseCompLock(lockPath = defaultBrowseCompLockPath()) {
  return validateBrowseCompLock(JSON.parse(readFileSync(lockPath, "utf8")));
}

async function fetchBytes(url, label) {
  let lastError;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const response = await fetch(url, { headers: { "user-agent": "omega-tui-corpus-builder/2.0" } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt < 5) await new Promise((done) => setTimeout(done, attempt * 1_000));
    }
  }
  throw new Error(`failed to fetch ${label}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function loadPinnedCsv(source, cacheDir, offline) {
  const path = resolve(cacheDir, browseCompCacheFileName(source));
  let bytes;
  if (existsSync(path)) {
    bytes = readFileSync(path);
  } else {
    if (offline) throw new Error(`BrowseComp CSV is not cached at ${path} and --offline was requested`);
    bytes = await fetchBytes(source.datasetUrl, "BrowseComp test set CSV");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  const actual = sha256Hex(bytes);
  if (actual !== source.csvSha256) {
    throw new Error(`BrowseComp CSV sha256 mismatch: expected ${source.csvSha256}, got ${actual}`);
  }
  return bytes.toString("utf8");
}

/**
 * Strict parser for the pinned CSV. Verified against the locked revision: one
 * header line (problem,answer,problem_topic,canary), then exactly one row per
 * line with 4 comma-separated fields — base64 has no commas and no shipped
 * topic or canary value contains a comma or quote. Anything else fails loud so
 * a drifted upstream file can never be silently mis-parsed.
 */
export function parseBrowseCompCsv(text) {
  const lines = String(text).split(/\r?\n/u).filter((line) => line.length > 0);
  if (lines[0] !== "problem,answer,problem_topic,canary") {
    throw new Error(`unexpected BrowseComp CSV header: ${String(lines[0]).slice(0, 120)}`);
  }
  const rows = [];
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.includes("\"")) throw new Error(`BrowseComp CSV row ${index} contains a quoted field`);
    const fields = line.split(",");
    if (fields.length !== 4) {
      throw new Error(`BrowseComp CSV row ${index} has ${fields.length} fields, expected 4`);
    }
    const [problemEncrypted, answerEncrypted, topic, canary] = fields;
    if (!BASE64_FIELD.test(problemEncrypted) || !BASE64_FIELD.test(answerEncrypted)) {
      throw new Error(`BrowseComp CSV row ${index} has a non-base64 encrypted field`);
    }
    rows.push({
      rowIndex: index - 1,
      problemEncrypted,
      answerEncrypted,
      topic: requiredString(topic, `BrowseComp row ${index} problem_topic`),
      canary: requiredString(canary, `BrowseComp row ${index} canary`),
    });
  }
  return rows;
}

const ANSWER_FORMAT_GUIDANCE = [
  "Research this question using the live web and answer it exactly.",
  "Your response must end in the following format:",
  "Explanation: {your explanation for your final answer}",
  "Exact Answer: {your succinct, final answer}",
  "The exact answer is short (a name, title, date, number, or phrase); give it verbatim, with no extra commentary on that line.",
].join("\n");

/**
 * Normalize one decoded row into a corpus record. The model-visible turn is
 * the decoded question plus the official-style response-format guidance; the
 * gold stays encrypted in `browsecomp` and is marked operator-side/redacted in
 * the oracle block. `evaluator` carries the scoring identity so the material
 * fingerprint covers grading material without exposing plaintext.
 */
export function browseCompCorpusRecord(row, source) {
  const question = decryptBrowseCompCiphertext(row.problemEncrypted, row.canary).trim();
  if (question.length === 0) throw new Error(`BrowseComp row ${row.rowIndex} decoded to an empty question`);
  // Decode once to validate + hash, then discard the plaintext.
  const gold = decryptBrowseCompCiphertext(row.answerEncrypted, row.canary);
  const goldNormalized = normalizeBrowseCompAnswer(gold);
  if (goldNormalized.length === 0) {
    throw new Error(`BrowseComp row ${row.rowIndex} gold answer normalized to empty text`);
  }
  // No question-contains-gold gate here: questions are verbatim upstream
  // material and short golds (single digits, years) legitimately occur inside
  // their own question's constraint text. The leak boundary this builder owns
  // is narrower and absolute: nothing beyond the upstream question + fixed
  // format guidance is ever placed in the model-visible turn.
  const goldSha256 = sha256Hex(`${BROWSECOMP_GOLD_HASH_SALT}\n${row.canary}\n${goldNormalized}`);
  return {
    id: `browsecomp-${row.rowIndex}`,
    family: BROWSECOMP_FAMILY,
    benchlmKey: "browseComp",
    category: "research",
    longRunning: true,
    runtime: BROWSECOMP_RUNTIME,
    timeout: BROWSECOMP_TIMEOUT_MS,
    turns: [`${question}\n\n${ANSWER_FORMAT_GUIDANCE}`],
    sourcePrompt: question,
    // Material scoring identity: encrypted gold + normalization version. The
    // generic material-fingerprint projection covers evaluator + oracle +
    // prompt, so grading material is fingerprinted without plaintext.
    evaluator: {
      kind: BROWSECOMP_EXACT_MATCH_KIND,
      normalization: BROWSECOMP_NORMALIZATION_VERSION,
      answerEncrypted: row.answerEncrypted,
      goldSha256,
    },
    browsecomp: {
      rowIndex: row.rowIndex,
      topic: row.topic,
      answerEncrypted: row.answerEncrypted,
      canary: row.canary,
      goldSha256,
    },
    // Marker only: reference material lives encrypted in `browsecomp` above and
    // is operator-side by construction (never rendered into turns, excluded
    // from the public selected-task allowlist).
    oracle: {
      kind: BROWSECOMP_EXACT_MATCH_KIND,
      operatorSide: true,
      redacted: true,
      grader: "evaluateBrowseCompTask",
      referenceFields: ["browsecomp.answerEncrypted", "browsecomp.canary"],
      officialGrading: "llm-judge",
      deterministicSubstitution: true,
      liveWebDriftCaveat: true,
    },
    source: {
      dataset: source.dataset,
      subset: source.subset ?? "browse_comp_test_set.csv",
      revision: source.csvSha256,
      sourceTaskId: row.rowIndex,
      topic: row.topic,
    },
  };
}

/**
 * Build all BrowseComp corpus records from the pinned CSV. Fails loud on hash
 * drift, row-count drift, parse anomalies, undecodable golds, duplicate ids,
 * or duplicate material fingerprints.
 */
export async function buildBrowseCompTasks(options = {}) {
  const lockPath = resolve(options.lockPath ?? defaultBrowseCompLockPath());
  const cacheDir = resolve(options.cacheDir ?? defaultBrowseCompCacheDir());
  const offline = options.offline === true;
  const source = validateBrowseCompLock(JSON.parse(readFileSync(lockPath, "utf8")));
  const csvText = await loadPinnedCsv(source, cacheDir, offline);
  const rows = parseBrowseCompCsv(csvText);
  if (rows.length !== source.records) {
    throw new Error(`BrowseComp CSV produced ${rows.length}/${source.records} locked rows`);
  }
  const records = [];
  const ids = new Set();
  const fingerprints = new Set();
  for (const row of rows) {
    const record = browseCompCorpusRecord(row, source);
    if (ids.has(record.id)) throw new Error(`duplicate BrowseComp id: ${record.id}`);
    ids.add(record.id);
    const fingerprint = materialTaskFingerprint(record);
    if (fingerprints.has(fingerprint)) {
      throw new Error(`BrowseComp row ${row.rowIndex} duplicates another row's material fingerprint`);
    }
    fingerprints.add(fingerprint);
    records.push(record);
  }
  return records;
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const options = {};
  let goldCheck = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--lock") options.lockPath = args[++index];
    else if (arg === "--cache-dir") options.cacheDir = args[++index];
    else if (arg === "--offline") options.offline = true;
    else if (arg === "--gold-check") goldCheck = true;
    else {
      console.error("usage: node browsecomp-corpus.mjs [--lock file] [--cache-dir dir] [--offline] [--gold-check]");
      process.exit(2);
    }
  }
  try {
    const records = await buildBrowseCompTasks(options);
    const byTopic = {};
    for (const record of records) {
      byTopic[record.browsecomp.topic] = (byTopic[record.browsecomp.topic] ?? 0) + 1;
    }
    const summary = {
      family: BROWSECOMP_FAMILY,
      records: records.length,
      byTopic,
      firstId: records[0]?.id,
      lastId: records.at(-1)?.id,
      corpusSha256: sha256Hex(JSON.stringify(records)),
    };
    if (goldCheck) {
      // Flag-gated self-check: every GRADED decoded gold must pass against its
      // own record through the full extraction+normalization pipeline.
      // Contested-excluded records (operator-side registry) are intentionally
      // not graded against their pinned gold, so they are skipped here and
      // counted separately rather than failing the gate.
      let passes = 0;
      let graded = 0;
      let excluded = 0;
      for (const record of records) {
        if (browseCompContestedEntry(record)?.mode === "excluded") {
          excluded += 1;
          continue;
        }
        graded += 1;
        if (runBrowseCompGoldCheck(record, { confirmGold: true }).pass) passes += 1;
      }
      summary.goldCheck = { passes, graded, excluded, records: records.length, allPass: passes === graded };
    }
    console.log(JSON.stringify(summary, null, 2));
    if (goldCheck && summary.goldCheck.allPass !== true) process.exitCode = 1;
  } catch (error) {
    console.error(`[browsecomp] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
