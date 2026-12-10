import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  canonicalJson,
  materialTaskEvidenceFingerprints,
  materialTaskFingerprint,
  sha256Hex,
} from "./corpus-task-fingerprint.mjs";

export const QUALITY_COHORT_SCHEMA = "omega-tui-quality-cohort/v2";
export const QUALITY_COHORT_ATTEMPT_SCHEMA =
  "omega-tui-quality-cohort-attempt/v2";
export const QUALITY_COHORT_FINGERPRINT_ALGORITHM =
  "canonical-json-sha256/v1";
export const QUALITY_COHORT_SIZE = 50;
export const QUALITY_COHORT_MINIMUM_PER_CATEGORY = 5;
export const QUALITY_COHORT_REQUIRED_CATEGORIES = Object.freeze([
  "browser",
  "coding",
  "research",
  "terminal",
  "tool-call",
  "tool-use",
]);

const DEFAULT_SEED = "20260723";
const MAX_SEED_BYTES = 256;

export class QualityCohortError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "QualityCohortError";
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details = undefined) {
  throw new QualityCohortError(code, message, details);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizedSeed(value) {
  const seed = String(value ?? DEFAULT_SEED).trim();
  if (seed.length === 0 || Buffer.byteLength(seed, "utf8") > MAX_SEED_BYTES) {
    fail(
      "SEED_INVALID",
      `seed must contain between 1 and ${MAX_SEED_BYTES} UTF-8 bytes`,
    );
  }
  return seed;
}

function parseCorpus(corpusBytes) {
  const bytes = Buffer.isBuffer(corpusBytes)
    ? corpusBytes
    : Buffer.from(corpusBytes ?? "");
  let corpus;
  try {
    corpus = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    fail("CORPUS_INVALID_JSON", `corpus is not valid JSON: ${error.message}`);
  }
  if (!Array.isArray(corpus)) {
    fail("CORPUS_INVALID_SHAPE", "corpus must be a JSON array");
  }
  return {
    corpus,
    sourceCorpusSha256: sha256Hex(bytes),
  };
}

function selectionRank(seed, sourceCorpusSha256, task) {
  return createHash("sha256")
    .update(
      [
        QUALITY_COHORT_SCHEMA,
        "selection-rank",
        seed,
        sourceCorpusSha256,
        task.category,
        task.id,
        task.materialTaskSha256,
      ].join("\0"),
    )
    .digest("hex");
}

function attemptId(seed, sourceCorpusSha256, ordinal, task) {
  const digest = createHash("sha256")
    .update(
      [
        QUALITY_COHORT_ATTEMPT_SCHEMA,
        seed,
        sourceCorpusSha256,
        String(ordinal),
        task.id,
        task.materialTaskSha256,
      ].join("\0"),
    )
    .digest("hex");
  return `tui-quality-${digest}`;
}

function inspectCorpus(corpus, seed, sourceCorpusSha256) {
  const ids = new Map();
  const materialTasks = new Map();
  const eligible = [];

  for (const [index, task] of corpus.entries()) {
    if (!isRecord(task)) {
      fail(
        "CORPUS_TASK_INVALID",
        `corpus entry ${index} must be a JSON object`,
        { index },
      );
    }
    if (typeof task.id !== "string" || task.id.trim() !== task.id || task.id.length === 0) {
      fail(
        "CORPUS_TASK_ID_INVALID",
        `corpus entry ${index} must have a non-empty, trimmed string id`,
        { index },
      );
    }
    if (ids.has(task.id)) {
      fail(
        "DUPLICATE_TASK_ID",
        `source corpus contains duplicate task id ${JSON.stringify(task.id)}`,
        { firstIndex: ids.get(task.id), index, taskId: task.id },
      );
    }
    ids.set(task.id, index);

    let materialTaskSha256;
    try {
      materialTaskSha256 = materialTaskFingerprint(task);
    } catch (error) {
      fail(
        "CORPUS_TASK_MATERIAL_INVALID",
        `task ${JSON.stringify(task.id)} has no valid material execution identity: ${error.message}`,
        { index, taskId: task.id },
      );
    }
    if (materialTasks.has(materialTaskSha256)) {
      fail(
        "DUPLICATE_MATERIAL_TASK",
        `tasks ${JSON.stringify(materialTasks.get(materialTaskSha256).id)} and ${JSON.stringify(task.id)} have the same material execution identity`,
        {
          firstIndex: materialTasks.get(materialTaskSha256).index,
          index,
          materialTaskSha256,
          taskId: task.id,
        },
      );
    }
    materialTasks.set(materialTaskSha256, { id: task.id, index });

    const category = String(task.category ?? "").trim().toLowerCase();
    if (
      !QUALITY_COHORT_REQUIRED_CATEGORIES.includes(category) ||
      task.runnable === false ||
      task.quarantined === true
    ) {
      continue;
    }

    const candidate = {
      category,
      id: task.id,
      materialTaskSha256,
      source: task,
    };
    eligible.push({
      ...candidate,
      rank: selectionRank(seed, sourceCorpusSha256, candidate),
    });
  }

  return eligible;
}

function compareCandidate(left, right) {
  return (
    compareText(left.rank, right.rank) ||
    compareText(left.category, right.category) ||
    compareText(left.id, right.id) ||
    compareText(left.materialTaskSha256, right.materialTaskSha256)
  );
}

function selectCandidates(eligible) {
  const byCategory = new Map(
    QUALITY_COHORT_REQUIRED_CATEGORIES.map((category) => [category, []]),
  );
  for (const task of eligible) byCategory.get(task.category).push(task);
  for (const tasks of byCategory.values()) tasks.sort(compareCandidate);

  const availableByCategory = Object.fromEntries(
    QUALITY_COHORT_REQUIRED_CATEGORIES.map((category) => [
      category,
      byCategory.get(category).length,
    ]),
  );
  const deficientCategories = QUALITY_COHORT_REQUIRED_CATEGORIES.filter(
    (category) =>
      availableByCategory[category] < QUALITY_COHORT_MINIMUM_PER_CATEGORY,
  );
  if (deficientCategories.length > 0) {
    fail(
      "CATEGORY_QUOTA_UNSATISFIED",
      `source corpus cannot supply ${QUALITY_COHORT_MINIMUM_PER_CATEGORY} unique runnable attempts for: ${deficientCategories.join(", ")}`,
      {
        availableByCategory,
        minimumPerCategory: QUALITY_COHORT_MINIMUM_PER_CATEGORY,
      },
    );
  }
  if (eligible.length < QUALITY_COHORT_SIZE) {
    fail(
      "COHORT_SIZE_UNSATISFIED",
      `source corpus supplies ${eligible.length} eligible unique tasks; ${QUALITY_COHORT_SIZE} are required`,
      { available: eligible.length, required: QUALITY_COHORT_SIZE },
    );
  }

  const selectedMaterialTasks = new Set();
  const selected = [];
  for (const category of QUALITY_COHORT_REQUIRED_CATEGORIES) {
    for (const task of byCategory
      .get(category)
      .slice(0, QUALITY_COHORT_MINIMUM_PER_CATEGORY)) {
      selected.push(task);
      selectedMaterialTasks.add(task.materialTaskSha256);
    }
  }

  const remaining = eligible
    .filter((task) => !selectedMaterialTasks.has(task.materialTaskSha256))
    .sort(compareCandidate);
  selected.push(
    ...remaining.slice(0, QUALITY_COHORT_SIZE - selected.length),
  );
  selected.sort(compareCandidate);

  if (selected.length !== QUALITY_COHORT_SIZE) {
    fail(
      "COHORT_SIZE_UNSATISFIED",
      `selection produced ${selected.length} attempts; ${QUALITY_COHORT_SIZE} are required`,
      { available: eligible.length, selected: selected.length },
    );
  }
  return selected;
}

function timeoutFor(task) {
  if (task.timeout || task.timeoutMs) {
    return Number(task.timeout ?? task.timeoutMs);
  }
  if (task.longRunning) return 230_000;
  if (task.category === "render") return 90_000;
  if (task.category === "tool-call") return 150_000;
  return 180_000;
}

function materializeTask(task, sourceCorpusSha256, cohort, ordinal) {
  const source = task.source;
  const webArenaSource =
    source.webarena?.sourceTask ?? source.webarena?.source_task;
  const spec = {
    ...source,
    category: task.category,
    timeout: timeoutFor(source),
    ...(isRecord(webArenaSource)
      ? {
          ...(source.sites === undefined && webArenaSource.sites !== undefined
            ? { sites: webArenaSource.sites }
            : {}),
          ...(source.storage_state === undefined &&
          webArenaSource.storage_state !== undefined
            ? { storage_state: webArenaSource.storage_state }
            : {}),
          ...(source.start_url === undefined &&
          webArenaSource.start_url !== undefined
            ? { start_url: webArenaSource.start_url }
            : {}),
          ...(source.require_login === undefined &&
          webArenaSource.require_login !== undefined
            ? { require_login: webArenaSource.require_login }
            : {}),
          ...(source.require_reset === undefined &&
          webArenaSource.require_reset !== undefined
            ? { require_reset: webArenaSource.require_reset }
            : {}),
        }
      : {}),
    fingerprints: materialTaskEvidenceFingerprints(
      source,
      sourceCorpusSha256,
    ),
    attemptId: cohort.attempts[ordinal - 1].attemptId,
    qualityCohort: {
      schemaVersion: QUALITY_COHORT_ATTEMPT_SCHEMA,
      fingerprintAlgorithm: QUALITY_COHORT_FINGERPRINT_ALGORITHM,
      cohortFingerprint: cohort.cohortFingerprint,
      sourceCorpusSha256,
      seed: cohort.seed,
      ordinal,
      attemptId: cohort.attempts[ordinal - 1].attemptId,
      category: task.category,
    },
  };

  const selectedFingerprint = materialTaskFingerprint(spec);
  if (selectedFingerprint !== task.materialTaskSha256) {
    fail(
      "MATERIALIZATION_CHANGED_TASK",
      `materializing task ${JSON.stringify(task.id)} changed its execution identity`,
      {
        expected: task.materialTaskSha256,
        actual: selectedFingerprint,
        taskId: task.id,
      },
    );
  }
  return spec;
}

/**
 * Build one fixed-size, category-covered cohort from exact corpus bytes.
 * The returned `spec` is a plain JSON array accepted by batch-drive.mjs.
 */
export function createQualityCohort(corpusBytes, options = {}) {
  const seed = normalizedSeed(options.seed);
  const { corpus, sourceCorpusSha256 } = parseCorpus(corpusBytes);
  const eligible = inspectCorpus(corpus, seed, sourceCorpusSha256);
  const selected = selectCandidates(eligible);
  const attempts = selected.map((task, index) => ({
    attemptId: attemptId(seed, sourceCorpusSha256, index + 1, task),
    ordinal: index + 1,
    taskId: task.id,
    category: task.category,
    materialTaskSha256: task.materialTaskSha256,
  }));

  const attemptIds = new Set(attempts.map((attempt) => attempt.attemptId));
  const taskIds = new Set(attempts.map((attempt) => attempt.taskId));
  if (
    attemptIds.size !== QUALITY_COHORT_SIZE ||
    taskIds.size !== QUALITY_COHORT_SIZE
  ) {
    fail(
      "ATTEMPT_IDENTITY_COLLISION",
      "selected cohort does not contain 100 unique task-attempt identities",
      { attemptIds: attemptIds.size, taskIds: taskIds.size },
    );
  }

  const categoryCounts = Object.fromEntries(
    QUALITY_COHORT_REQUIRED_CATEGORIES.map((category) => [
      category,
      attempts.filter((attempt) => attempt.category === category).length,
    ]),
  );
  const fingerprintPayload = {
    schemaVersion: QUALITY_COHORT_SCHEMA,
    fingerprintAlgorithm: QUALITY_COHORT_FINGERPRINT_ALGORITHM,
    sourceCorpusSha256,
    seed,
    attemptCount: QUALITY_COHORT_SIZE,
    minimumPerCategory: QUALITY_COHORT_MINIMUM_PER_CATEGORY,
    requiredCategories: QUALITY_COHORT_REQUIRED_CATEGORIES,
    categoryCounts,
    attempts,
  };
  const cohortFingerprint = createHash("sha256")
    .update(canonicalJson(fingerprintPayload))
    .digest("hex");
  const manifest = {
    ...fingerprintPayload,
    cohortFingerprint,
  };
  const spec = selected.map((task, index) =>
    materializeTask(task, sourceCorpusSha256, manifest, index + 1),
  );

  return { manifest, spec };
}

export function writeQualityCohortSpec(path, spec) {
  const outputPath = resolve(path);
  mkdirSync(dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, `${JSON.stringify(spec, null, 2)}\n`, {
      mode: 0o600,
    });
    renameSync(temporaryPath, outputPath);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

function usage() {
  return "usage: node quality-cohort.mjs [corpusPath] [--seed value] [--out spec.json]";
}

function parseArguments(argv) {
  let corpusPath;
  let outputPath;
  let seed = DEFAULT_SEED;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--seed") {
      if (argv[index + 1] === undefined) {
        fail("ARGV_INVALID", "--seed requires a value");
      }
      seed = argv[++index];
    } else if (argument === "--out") {
      if (argv[index + 1] === undefined) {
        fail("ARGV_INVALID", "--out requires a path");
      }
      outputPath = argv[++index];
    } else if (argument === "--help" || argument === "-h") {
      return { help: true };
    } else if (argument.startsWith("--")) {
      fail("ARGV_INVALID", `unknown option: ${argument}`);
    } else if (corpusPath === undefined) {
      corpusPath = argument;
    } else {
      fail("ARGV_INVALID", `unexpected positional argument: ${argument}`);
    }
  }
  return { corpusPath, outputPath, seed };
}

async function main() {
  const parsed = parseArguments(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const corpusPath = resolve(
    parsed.corpusPath ?? resolve(here, "..", "corpus-10k.json"),
  );
  const result = createQualityCohort(readFileSync(corpusPath), {
    seed: parsed.seed,
  });
  const output = `${JSON.stringify(result.spec, null, 2)}\n`;
  if (parsed.outputPath === undefined) {
    process.stdout.write(output);
  } else {
    writeQualityCohortSpec(parsed.outputPath, result.spec);
  }
  process.stderr.write(
    `quality cohort ${result.manifest.cohortFingerprint}: ${result.manifest.attemptCount} attempts; ${QUALITY_COHORT_REQUIRED_CATEGORIES.map((category) => `${category}=${result.manifest.categoryCounts[category]}`).join(", ")}\n`,
  );
}

const invokedPath =
  process.argv[1] === undefined ? undefined : pathToFileURL(resolve(process.argv[1])).href;
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    const code =
      error instanceof QualityCohortError ? ` [${error.code}]` : "";
    process.stderr.write(`quality-cohort${code}: ${error.message}\n`);
    process.exitCode = 1;
  });
}
