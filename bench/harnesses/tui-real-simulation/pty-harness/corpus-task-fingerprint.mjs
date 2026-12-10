import { createHash } from "node:crypto";

export const MATERIAL_TASK_FINGERPRINT_ALGORITHM = "material-execution-v2";
export const TERMINAL_BENCH_RELEASE_TASK_BINDING_PROTOCOL =
  "omega-terminal-bench-release-task-binding/v1";

const SHA256_HEX = /^[a-f0-9]{64}$/u;

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function canonicalJson(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort(compareText)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  throw new TypeError(`value is not JSON-compatible: ${String(value)}`);
}

function withoutKeys(value, excludedKeys) {
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !excludedKeys.has(key)),
  );
}

function withoutRecursiveKeys(value, excludedKeys) {
  if (Array.isArray(value)) return value.map((item) => withoutRecursiveKeys(item, excludedKeys));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !excludedKeys.has(key))
      .map(([key, item]) => [key, withoutRecursiveKeys(item, excludedKeys)]),
  );
}

function sourcePrompt(task) {
  if (typeof task.sourcePrompt === "string") return task.sourcePrompt;
  if (Array.isArray(task.turns)) return task.turns.map(String);
  if (typeof task.prompt === "string") return task.prompt;
  if (typeof task.question === "string") return task.question;
  return null;
}

function webArenaProjection(task) {
  const sourceTask = isRecord(task.webarena?.sourceTask)
    ? task.webarena.sourceTask
    : isRecord(task.webarena)
      ? task.webarena
      : task;
  return {
    runtime: "webarena-task-runtime/v1",
    task: withoutKeys(sourceTask, new Set(["task_id", "intent_template_id"])),
  };
}

function tau2Projection(task) {
  const meta = isRecord(task.tau2) ? task.tau2 : {};
  const sourceTask = isRecord(task.tau2?.sourceTask)
    ? task.tau2.sourceTask
    : {};
  return {
    runtime: meta.runtime ?? "tau2-native-runtime/v1",
    sourceCommit: meta.sourceCommit ?? null,
    userScenario: meta.userScenario ?? sourceTask.user_scenario ?? null,
    initialState: meta.initialState ?? sourceTask.initial_state ?? null,
    evaluationCriteria: withoutRecursiveKeys(
      meta.evaluationCriteria ?? sourceTask.evaluation_criteria ?? null,
      new Set(["action_id"]),
    ),
  };
}

function sweBenchProjection(task) {
  const meta = isRecord(task.swebench) ? task.swebench : {};
  return {
    runtime: "swe-bench-task-runtime/v1",
    sourcePrompt: sourcePrompt(task),
    repository: meta.repo ?? null,
    baseCommit: meta.baseCommit ?? meta.base_commit ?? null,
    environmentSetupCommit: meta.environmentSetupCommit ?? meta.environment_setup_commit ?? null,
    version: meta.version ?? null,
    failToPass: meta.failToPass ?? meta.FAIL_TO_PASS ?? [],
    passToPass: meta.passToPass ?? meta.PASS_TO_PASS ?? [],
    testPatch: meta.testPatch ?? meta.test_patch ?? null,
  };
}

function genericProjection(task) {
  return {
    runtime: task.runtime ?? "prompt-task-runtime/v1",
    prompt: sourcePrompt(task),
    fixture: task.fixture ?? null,
    initialState: task.initialState ?? null,
    evaluator: task.evaluator ?? task.eval ?? null,
    oracle: task.oracle ?? null,
    expectedOutcome: task.want ?? task.gold ?? null,
  };
}

/**
 * Return only fields that can change what is executed or how it is scored.
 * Source ids, corpus ids, family labels, provenance, and display metadata are
 * deliberately absent so they cannot manufacture task diversity.
 */
export function materialTaskProjection(task) {
  if (!isRecord(task)) {
    throw new TypeError("corpus task must be a JSON object");
  }
  if (task.family === "webarena" || isRecord(task.webarena)) {
    return webArenaProjection(task);
  }
  if (task.family === "tau2-telecom" || isRecord(task.tau2)) {
    return tau2Projection(task);
  }
  if (/^swe-bench(?:-train)?$/.test(String(task.family ?? "")) || isRecord(task.swebench)) {
    return sweBenchProjection(task);
  }
  return genericProjection(task);
}

export function canonicalMaterialTask(task) {
  return canonicalJson(materialTaskProjection(task));
}

export function materialTaskFingerprint(task) {
  return createHash("sha256").update(canonicalMaterialTask(task)).digest("hex");
}

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function terminalBenchReleaseTaskBindingSha256(task) {
  const taskId = String(
    task?.terminalBench?.taskName ?? task?.id ?? "",
  ).trim();
  const contentSha256 = String(task?.terminalBench?.contentSha256 ?? "").trim();
  const materialTaskSha256 = String(task?.fingerprints?.materialTaskSha256 ?? "").trim();
  if (
    taskId.length === 0 ||
    !SHA256_HEX.test(contentSha256) ||
    !SHA256_HEX.test(materialTaskSha256)
  ) {
    throw new Error(
      "Terminal-Bench release task binding requires canonical task and material identities",
    );
  }
  return sha256Hex(Buffer.from([
    TERMINAL_BENCH_RELEASE_TASK_BINDING_PROTOCOL,
    taskId,
    contentSha256,
    materialTaskSha256,
  ].join("\0"), "utf8"));
}

export function materialTaskEvidenceFingerprints(task, sourceCorpusSha256) {
  if (!SHA256_HEX.test(String(sourceCorpusSha256 ?? ""))) {
    throw new TypeError("source corpus SHA-256 must be a lowercase 64-character hex digest");
  }
  return {
    materialFingerprintAlgorithm: MATERIAL_TASK_FINGERPRINT_ALGORITHM,
    materialTaskSha256: materialTaskFingerprint(task),
    sourceCorpusSha256,
  };
}

/**
 * Parse the public, answer-free evidence binding. Hash-only historical
 * artifacts predate this schema and remain visible as legacy/unbound.
 */
export function parseMaterialTaskEvidenceFingerprints(value) {
  const fingerprints = isRecord(value?.fingerprints) ? value.fingerprints : undefined;
  if (fingerprints === undefined) {
    return { status: "legacy-unbound", reason: "missing-fingerprints" };
  }

  const algorithm = fingerprints.materialFingerprintAlgorithm;
  const materialTaskSha256 = fingerprints.materialTaskSha256;
  const sourceCorpusSha256 = fingerprints.sourceCorpusSha256;
  if (algorithm === undefined || materialTaskSha256 === undefined || sourceCorpusSha256 === undefined) {
    return { status: "legacy-unbound", reason: "incomplete-material-identity" };
  }
  if (algorithm !== MATERIAL_TASK_FINGERPRINT_ALGORITHM) {
    return { status: "invalid", reason: "unsupported-material-fingerprint-algorithm" };
  }
  if (!SHA256_HEX.test(String(materialTaskSha256))) {
    return { status: "invalid", reason: "invalid-material-task-sha256" };
  }
  if (!SHA256_HEX.test(String(sourceCorpusSha256))) {
    return { status: "invalid", reason: "invalid-source-corpus-sha256" };
  }
  return {
    status: "bound",
    materialFingerprintAlgorithm: algorithm,
    materialTaskSha256,
    sourceCorpusSha256,
  };
}

export function verifyMaterialTaskEvidenceBinding(task) {
  const parsed = parseMaterialTaskEvidenceFingerprints(task);
  if (parsed.status !== "bound") return parsed;
  const actualMaterialTaskSha256 = materialTaskFingerprint(task);
  if (parsed.materialTaskSha256 !== actualMaterialTaskSha256) {
    return {
      ...parsed,
      status: "mismatch",
      reason: "material-task-fingerprint-mismatch",
      actualMaterialTaskSha256,
    };
  }
  return { ...parsed, status: "verified" };
}

export function requireMaterialTaskEvidenceBinding(task) {
  const verification = verifyMaterialTaskEvidenceBinding(task);
  if (verification.status !== "verified") {
    const id = String(task?.id ?? "unknown");
    throw new Error(`task ${id} does not have a valid material evidence binding: ${verification.reason}`);
  }
  return {
    materialFingerprintAlgorithm: verification.materialFingerprintAlgorithm,
    materialTaskSha256: verification.materialTaskSha256,
    sourceCorpusSha256: verification.sourceCorpusSha256,
  };
}
