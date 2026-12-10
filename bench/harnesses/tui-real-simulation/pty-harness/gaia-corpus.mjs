// GAIA validation corpus builder: turn the pinned, operator-side staged GAIA
// validation split (165 tasks, public golds) into normalized, deterministically
// gradeable browser/research corpus records. One concern: staged-material ->
// corpus-record normalization for the "gaia" family. Scoring lives in
// gaia-evaluator.mjs; shared-file registration is documented in
// INTEGRATION-gaia.md.
//
// Oracle discipline: the only model-visible material is the question, the
// attachment pointer (workspace-relative path), and the official answer-format
// protocol. The gold final answer lives ONLY in the record's redacted
// operator-side oracle block; annotator walkthrough steps (answer material)
// are never copied into records at all.
//
// Usage:
//   node gaia-corpus.mjs [--lock <lock.json>] [--cache-dir <dir>]
//   TUI_SIM_GAIA_GOLD=1 node gaia-corpus.mjs --gold-self-check
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";
import { evaluateGaiaAnswer, GAIA_SCORER_KIND, GAIA_SCORER_SOURCE } from "./gaia-evaluator.mjs";

export const GAIA_FAMILY = "gaia";
export const GAIA_LOCK_KEY = "gaia-validation";
export const GAIA_RECORDS = 165;
export const GAIA_RUNTIME = "gaia-task-runtime/v1";
export const GAIA_ORACLE_KIND = GAIA_SCORER_KIND;
export const GAIA_GOLD_ENV = "TUI_SIM_GAIA_GOLD";
// Deep-research tasks; matches the long-running budget the swe-bench-verified
// family locks so scheduling parity is explicit.
export const GAIA_TIMEOUT_MS = 230_000;
// The attachment (when present) is provisioned into the agent workspace at
// this workspace-relative directory; turn text references the same path.
export const GAIA_WORKSPACE_ATTACHMENT_DIR = "attachments";

const here = dirname(fileURLToPath(import.meta.url));
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const TASK_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requiredRecord(value, label) {
  if (!isRecord(value)) throw new Error(`${label} must be a JSON object`);
  return value;
}

function requiredString(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

export function defaultGaiaLockPath() {
  return resolve(here, "source-locks", "gaia-validation.lock.json");
}

export function defaultGaiaCacheDir(env = process.env) {
  return resolve(
    env.TUI_SIM_CORPUS_CACHE ??
    resolve(env.XDG_CACHE_HOME ?? resolve(homedir(), ".cache"), "omega", "tui-real-simulation"),
  );
}

export function validateGaiaSourceLock(lock) {
  requiredRecord(lock, "GAIA source lock");
  if (lock.schemaVersion !== 1) {
    throw new Error(`unsupported GAIA lock schemaVersion ${String(lock.schemaVersion)}`);
  }
  const source = requiredRecord(lock.source, "GAIA lock source");
  if (source.family !== GAIA_FAMILY) throw new Error(`GAIA lock family must be ${GAIA_FAMILY}`);
  requiredString(source.dataset, "GAIA dataset");
  requiredString(source.revision, "GAIA revision");
  if (source.split !== "validation") throw new Error("GAIA lock split must be validation");
  if (!Number.isInteger(source.records) || source.records < 1) {
    throw new Error("GAIA lock records must be a positive integer");
  }
  const staged = requiredRecord(source.staged, "GAIA lock staged section");
  requiredString(staged.metadataPath, "GAIA staged metadataPath");
  requiredString(staged.attachmentsDir, "GAIA staged attachmentsDir");
  if (!SHA256_HEX.test(String(staged.metadataSha256))) {
    throw new Error("GAIA staged metadataSha256 must be a lowercase sha256 hex digest");
  }
  const attachments = requiredRecord(source.attachments, "GAIA lock attachments");
  for (const [name, digest] of Object.entries(attachments)) {
    if (!SHA256_HEX.test(String(digest))) {
      throw new Error(`GAIA attachment ${name} must lock a lowercase sha256 content hash`);
    }
  }
  if (Number.isInteger(staged.attachmentCount) && staged.attachmentCount !== Object.keys(attachments).length) {
    throw new Error("GAIA lock attachmentCount disagrees with the attachments map");
  }
  const scorer = requiredRecord(source.scorer, "GAIA lock scorer section");
  if (scorer.spaceRevision !== GAIA_SCORER_SOURCE.revision || scorer.scorerPySha256 !== GAIA_SCORER_SOURCE.sha256) {
    throw new Error("GAIA lock scorer pin disagrees with the gaia-evaluator.mjs port provenance");
  }
  return source;
}

export function loadGaiaSourceLock(lockPath = defaultGaiaLockPath()) {
  return validateGaiaSourceLock(JSON.parse(readFileSync(lockPath, "utf8")));
}

/**
 * The official GAIA answer-format protocol (system-prompt rules from the GAIA
 * paper/leaderboard). This is scoring protocol, not answer material: it tells
 * the agent how to format ANY answer so the deterministic scorer can grade it.
 */
export function gaiaAnswerProtocol() {
  return [
    "Report your answer on the last line in the exact format \"FINAL ANSWER: [YOUR FINAL ANSWER]\".",
    "YOUR FINAL ANSWER should be a number OR as few words as possible OR a comma separated list of numbers and/or strings.",
    "If you are asked for a number, don't use comma to write your number neither use units such as $ or percent sign unless specified otherwise.",
    "If you are asked for a string, don't use articles, neither abbreviations (e.g. for cities), and write the digits in plain text unless specified otherwise.",
    "If you are asked for a comma separated list, apply the above rules depending of whether the element to be put in the list is a number or a string.",
  ].join(" ");
}

function gaiaTurn(question, fileName) {
  const parts = [
    "Answer this GAIA research question exactly. Research carefully (use the web when needed) and verify before answering.",
    "",
    question,
  ];
  if (fileName !== null) {
    parts.push(
      "",
      `This task references an attachment file available in your workspace at ${GAIA_WORKSPACE_ATTACHMENT_DIR}/${fileName}.`,
    );
  }
  parts.push("", gaiaAnswerProtocol());
  return parts.join("\n");
}

/**
 * Normalize one staged GAIA validation row into a corpus record. Gold answers
 * are copied ONLY into the redacted operator-side oracle block; annotator
 * metadata (solution walkthroughs) is deliberately dropped.
 */
export function gaiaTask(row, source, attachmentSha256 = null) {
  requiredRecord(row, "GAIA row");
  const taskId = requiredString(row.task_id, "GAIA task_id");
  if (!TASK_ID_PATTERN.test(taskId)) throw new Error(`GAIA task_id is not a UUID: ${taskId}`);
  const question = requiredString(row.Question, `GAIA ${taskId} Question`);
  const gold = requiredString(String(row["Final answer"] ?? ""), `GAIA ${taskId} Final answer`);
  if (gold.trim() === "?" || gold.trim().length === 0) {
    throw new Error(`GAIA ${taskId} has a placeholder gold answer and cannot be graded`);
  }
  const level = Number(row.Level);
  if (![1, 2, 3].includes(level)) throw new Error(`GAIA ${taskId} has an invalid Level: ${String(row.Level)}`);
  const fileName = typeof row.file_name === "string" && row.file_name.length > 0 ? row.file_name : null;
  if (fileName !== null && !SHA256_HEX.test(String(attachmentSha256))) {
    throw new Error(`GAIA ${taskId} attachment ${fileName} is missing its locked sha256`);
  }
  const turn = gaiaTurn(question, fileName);
  // Leak guard: the turn is question + constant protocol scaffold + attachment
  // pointer. The scaffold is fixed text (generic words in it can coincide with
  // short golds — that is noise, not leakage), so the only variable content
  // that could smuggle a reference answer is the attachment file name.
  if (fileName !== null && gold.trim().length >= 4 && fileName.includes(gold)) {
    throw new Error(`GAIA ${taskId} attachment file name would contain the gold answer`);
  }
  return {
    id: `gaia-validation-${taskId}`,
    family: GAIA_FAMILY,
    benchlmKey: "gaia",
    category: "browser",
    longRunning: true,
    runtime: GAIA_RUNTIME,
    timeout: GAIA_TIMEOUT_MS,
    turns: [turn],
    sourcePrompt: question,
    gaia: {
      taskId,
      level,
      fileName,
      fileWorkspacePath: fileName === null ? null : `${GAIA_WORKSPACE_ATTACHMENT_DIR}/${fileName}`,
      fileSha256: fileName === null ? null : String(attachmentSha256),
      sourceFilePath: typeof row.file_path === "string" && row.file_path.length > 0 ? row.file_path : null,
    },
    evaluator: {
      kind: GAIA_ORACLE_KIND,
      match: "official-question-scorer",
      scorer: GAIA_SCORER_SOURCE,
    },
    // Operator-side ONLY: redacted from every public projection (the public
    // batch allowlist never copies eval/evaluator/oracle blocks).
    oracle: {
      kind: GAIA_ORACLE_KIND,
      operatorSide: true,
      redacted: true,
      grader: "evaluateGaiaAnswer",
      finalAnswer: gold,
    },
    source: {
      dataset: source.dataset,
      revision: source.revision,
      config: "2023_all",
      split: "validation",
      sourceTaskId: taskId,
    },
  };
}

function resolveStagedPaths(source, cacheDir) {
  return {
    metadataPath: resolve(cacheDir, source.staged.metadataPath),
    attachmentsDir: resolve(cacheDir, source.staged.attachmentsDir),
  };
}

function stagingInstructions(source, cacheDir) {
  return [
    `GAIA staged material is missing under ${cacheDir}.`,
    `Re-stage from the pinned gated snapshot (requires an HF token whose GAIA access grant is accepted):`,
    `read 2023/validation/metadata.parquet at ${source.dataset}@${source.revision} into ${source.staged.metadataPath} (sort_keys JSON array) and copy each validation attachment into ${source.staged.attachmentsDir}/.`,
  ].join(" ");
}

/**
 * Verify one staged attachment against its locked hash. Exported so the
 * runtime provisioner (batch-drive integration) can reuse the exact check.
 */
export function resolveGaiaAttachment(task, options = {}) {
  const fileName = task?.gaia?.fileName;
  if (typeof fileName !== "string" || fileName.length === 0) return null;
  const source = options.source ?? loadGaiaSourceLock(options.lockPath ?? defaultGaiaLockPath());
  const cacheDir = resolve(options.cacheDir ?? defaultGaiaCacheDir(options.env ?? process.env));
  const path = resolve(resolveStagedPaths(source, cacheDir).attachmentsDir, fileName);
  if (!existsSync(path)) throw new Error(`GAIA attachment is not staged: ${path}`);
  const digest = sha256Hex(readFileSync(path));
  const locked = String(task?.gaia?.fileSha256 ?? source.attachments[fileName] ?? "");
  if (digest !== locked) {
    throw new Error(`GAIA attachment ${fileName} does not match its locked sha256`);
  }
  return { fileName, path, sha256: digest, workspacePath: `${GAIA_WORKSPACE_ATTACHMENT_DIR}/${fileName}` };
}

/**
 * Gradeability predicate for select-batch: a GAIA record is runnable when its
 * operator-side gold is present and its attachment (if any) is staged with the
 * locked content hash.
 */
export function gaiaTaskIsRunnable(task, options = {}) {
  if (String(task?.family ?? "") !== GAIA_FAMILY) return true;
  if (task?.runnable === false) return false;
  if (typeof task?.oracle?.finalAnswer !== "string" || task.oracle.finalAnswer.trim().length === 0) return false;
  if (typeof task?.gaia?.fileName !== "string" || task.gaia.fileName.length === 0) return true;
  try {
    return resolveGaiaAttachment(task, options) !== null;
  } catch {
    return false;
  }
}

/**
 * Build all 165 GAIA validation corpus records from the pinned staged
 * material. Fails loud on any drift: metadata hash mismatch, missing or
 * drifted attachments, duplicate ids/fingerprints, or a record count different
 * from the lock.
 */
export async function buildGaiaTasks(options = {}) {
  const source = options.lock !== undefined
    ? validateGaiaSourceLock(options.lock)
    : loadGaiaSourceLock(options.lockPath ?? defaultGaiaLockPath());
  const cacheDir = resolve(options.cacheDir ?? defaultGaiaCacheDir(options.env ?? process.env));
  const { metadataPath, attachmentsDir } = resolveStagedPaths(source, cacheDir);
  if (!existsSync(metadataPath)) throw new Error(stagingInstructions(source, cacheDir));
  const metadataBytes = readFileSync(metadataPath);
  const metadataSha256 = sha256Hex(metadataBytes);
  if (metadataSha256 !== source.staged.metadataSha256) {
    throw new Error(`GAIA staged metadata drifted from its locked sha256 (${metadataSha256} != ${source.staged.metadataSha256})`);
  }
  const rows = JSON.parse(metadataBytes.toString("utf8"));
  if (!Array.isArray(rows) || rows.length !== source.records) {
    throw new Error(`GAIA staged metadata has ${Array.isArray(rows) ? rows.length : "no"} rows; lock requires ${source.records}`);
  }

  const records = [];
  const ids = new Set();
  const fingerprints = new Set();
  for (const row of [...rows].sort((a, b) => String(a?.task_id).localeCompare(String(b?.task_id)))) {
    const fileName = typeof row?.file_name === "string" && row.file_name.length > 0 ? row.file_name : null;
    let attachmentSha256 = null;
    if (fileName !== null) {
      attachmentSha256 = source.attachments[fileName];
      if (!SHA256_HEX.test(String(attachmentSha256))) {
        throw new Error(`GAIA attachment ${fileName} is not in the lock's attachments map`);
      }
      const stagedPath = resolve(attachmentsDir, fileName);
      if (!existsSync(stagedPath)) throw new Error(`GAIA attachment is not staged: ${stagedPath}`);
      const digest = sha256Hex(readFileSync(stagedPath));
      if (digest !== attachmentSha256) {
        throw new Error(`GAIA attachment ${fileName} does not match its locked sha256`);
      }
    }
    const task = gaiaTask(row, source, attachmentSha256);
    if (ids.has(task.id)) throw new Error(`duplicate GAIA id: ${task.id}`);
    ids.add(task.id);
    const fingerprint = materialTaskFingerprint(task);
    if (fingerprints.has(fingerprint)) {
      throw new Error(`GAIA task ${task.id} duplicates another task's material fingerprint`);
    }
    fingerprints.add(fingerprint);
    records.push(task);
  }
  if (records.length !== source.records) {
    throw new Error(`GAIA produced ${records.length}/${source.records} locked records`);
  }
  return records;
}

/**
 * Flag-gated gold self-check for corpus validation only: prove the ported
 * scorer accepts every gold answer formatted per the protocol and rejects a
 * nonsense answer. Prints counts only — never answer content.
 */
export async function runGaiaGoldSelfCheck(options = {}) {
  const env = options.env ?? process.env;
  if (options.confirmGold !== true && env[GAIA_GOLD_ENV] !== "1") {
    throw new Error(`GAIA gold self-check is gated: pass confirmGold or set ${GAIA_GOLD_ENV}=1`);
  }
  const records = await buildGaiaTasks(options);
  let goldPass = 0;
  let negativeFail = 0;
  const modes = {};
  for (const task of records) {
    const gold = evaluateGaiaAnswer(task, `FINAL ANSWER: ${task.oracle.finalAnswer}`);
    if (gold?.pass === true) goldPass += 1;
    modes[gold?.evidence?.mode ?? "error"] = (modes[gold?.evidence?.mode ?? "error"] ?? 0) + 1;
    const negative = evaluateGaiaAnswer(task, "FINAL ANSWER: omega-known-wrong-4f1c2d");
    if (negative?.pass === false) negativeFail += 1;
  }
  return {
    kind: "gaia-gold-self-check/v1",
    records: records.length,
    goldPass,
    negativeFail,
    modes,
    pass: goldPass === records.length && negativeFail === records.length,
  };
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const options = {};
  let goldSelfCheck = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--lock") options.lockPath = args[++index];
    else if (arg === "--cache-dir") options.cacheDir = args[++index];
    else if (arg === "--gold-self-check") goldSelfCheck = true;
    else {
      console.error("usage: node gaia-corpus.mjs [--lock file] [--cache-dir dir] [--gold-self-check]");
      process.exit(2);
    }
  }
  try {
    if (goldSelfCheck) {
      const check = await runGaiaGoldSelfCheck(options);
      console.log(JSON.stringify(check, null, 2));
      if (check.pass !== true) process.exitCode = 1;
    } else {
      const records = await buildGaiaTasks(options);
      const byLevel = {};
      let withAttachment = 0;
      for (const task of records) {
        byLevel[task.gaia.level] = (byLevel[task.gaia.level] ?? 0) + 1;
        if (task.gaia.fileName !== null) withAttachment += 1;
      }
      console.log(JSON.stringify({
        family: GAIA_FAMILY,
        records: records.length,
        byLevel,
        withAttachment,
        runnable: records.filter((task) => gaiaTaskIsRunnable(task, options)).length,
        firstId: records[0]?.id,
        lastId: records.at(-1)?.id,
      }, null, 2));
    }
  } catch (error) {
    console.error(`[gaia] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
