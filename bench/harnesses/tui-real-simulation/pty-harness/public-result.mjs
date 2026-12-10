import { isDeepStrictEqual, TextDecoder } from "node:util";

export const PUBLIC_RESULT_SCHEMA_VERSION = 1;
export const PUBLIC_ARTIFACT_MAX_BYTES = 8 * 1024 * 1024;

const MAX_ARRAY_ITEMS = 10_000;
const MAX_SCAN_DEPTH = 64;
const MAX_SCAN_NODES = 100_000;
const MAX_ISSUES = 100;
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const DESCRIPTOR = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;
const STRICT_TASK_CAP_FAILURE_CLASSES = new Set([
  "strict-task-tool-cap-witness-missing",
  "strict-task-tool-cap-witness-invalid",
  "strict-task-tool-cap-witness-mismatched",
  "strict-task-tool-cap-witness-over-limit",
  "scheduler-store-mutated",
  "scheduler-store-unsafe",
  "scheduler-store-oversize",
  "scheduler-store-unreadable",
  "scheduler-store-raced",
  "scheduler-store-invalid",
  "unclassified",
]);

const SECRET_VALUE_PATTERNS = [
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/u,
  /\b(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|cookie)\s*[:=]\s*(?!\[?redacted\]?\b)\S+/iu,
  /\b(?:bearer|basic)\s+[A-Za-z0-9+/_.=-]{8,}/iu,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/u,
  /\b(?:sk|rk)-(?:proj-)?[A-Za-z0-9_-]{12,}\b/u,
  /\b(?:gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/u,
  /\bAKIA[A-Z0-9]{16}\b/u,
  /\bAIza[A-Za-z0-9_-]{20,}\b/u,
  /(?:https?|wss?):\/\/[^\s/:@]+:[^\s/@]+@/iu,
];

const SENSITIVE_KEY_WORDS = new Set([
  "auth",
  "authentication",
  "authorization",
  "baseline",
  "cookie",
  "credential",
  "credentials",
  "expected",
  "expectation",
  "fixture",
  "fixtures",
  "gold",
  "golden",
  "hidden",
  "instruction",
  "instructions",
  "password",
  "passwd",
  "payload",
  "private",
  "prompt",
  "prompts",
  "question",
  "questions",
  "reference",
  "references",
  "rubric",
  "rubrics",
  "secret",
  "secrets",
  "test",
  "tests",
  "token",
  "tokens",
]);

const EVALUATOR_KEYS = new Set([
  "eval",
  "evaluation",
  "evaluator",
  "judge",
  "oracle",
  "scoring",
]);

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function definedEntries(entries) {
  return Object.fromEntries(entries.filter(([, value]) => value !== undefined));
}

function containsSecretValue(value) {
  return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

function publicText(value, { maxLength = 1024, multiline = false } = {}) {
  if (typeof value !== "string" || value.length > maxLength) return undefined;
  if (/\0/u.test(value) || (!multiline && /[\r\n]/u.test(value))) return undefined;
  return containsSecretValue(value) ? undefined : value;
}

function descriptor(value) {
  const text = publicText(value, { maxLength: 256 });
  return text !== undefined && DESCRIPTOR.test(text) ? text : undefined;
}

function strictTaskCapFailureClass(value) {
  if (typeof value !== "string") return undefined;
  return STRICT_TASK_CAP_FAILURE_CLASSES.has(value) ? value : "unclassified";
}

function identity(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return publicText(value, { maxLength: 512 });
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanValue(value) {
  return typeof value === "boolean" ? value : undefined;
}

function safeStringArray(value) {
  if (!Array.isArray(value) || value.length > MAX_ARRAY_ITEMS) return undefined;
  const output = value.map(descriptor);
  return output.every((entry) => entry !== undefined) ? output : undefined;
}

function keyWords(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
}

function normalizedKey(key) {
  return keyWords(key).join("");
}

function evaluatorKey(key) {
  return EVALUATOR_KEYS.has(normalizedKey(key));
}

function sensitiveKey(key) {
  const words = keyWords(key);
  const joined = words.join("");
  if (words.some((word) => SENSITIVE_KEY_WORDS.has(word))) return true;
  if (joined === "storageState".toLowerCase() || joined === "programHtml".toLowerCase()) return true;
  if ([
    "accesskey",
    "answerkey",
    "apikey",
    "authtoken",
    "canonicalanswer",
    "clientsecret",
    "correctanswer",
    "failtopass",
    "groundtruth",
    "hiddentests",
    "idealanswer",
    "oracleanswer",
    "passtopass",
    "privatekey",
    "secretkey",
    "sessiontoken",
    "targetanswer",
    "testpatch",
  ].includes(joined)) return true;
  return words.includes("oracle") && words.some((word) => (
    ["answer", "data", "expected", "output", "result", "target", "value", "values"].includes(word)
  ));
}

function publicSource(value) {
  if (typeof value === "string") return publicText(value, { maxLength: 2048 });
  if (!record(value)) return undefined;
  const output = definedEntries([
    ["kind", descriptor(value.kind)],
    ["name", publicText(value.name, { maxLength: 256 })],
    ["repository", publicText(value.repository, { maxLength: 512 })],
    ["revision", descriptor(value.revision)],
    ["commit", descriptor(value.commit)],
    ["version", descriptor(value.version)],
    ["path", publicText(value.path, { maxLength: 1024 })],
    ["url", publicText(value.url, { maxLength: 2048 })],
    ["dataset", descriptor(value.dataset)],
    ["split", descriptor(value.split)],
  ]);
  return Object.keys(output).length > 0 ? output : undefined;
}

function publicComparisonEvidence(value) {
  if (!record(value)) return undefined;
  const received = ["array", "boolean", "null", "number", "object", "string", "undefined"]
    .includes(value.received)
    ? value.received
    : undefined;
  const output = definedEntries([
    ["comparison", descriptor(value.comparison)],
    ["received", received],
    ["evaluated", booleanValue(value.evaluated)],
    ["failClosed", booleanValue(value.failClosed)],
    ["referenceValuesRedacted", value.referenceValuesRedacted === true ? true : undefined],
    ["expectedValuesRedacted", value.expectedValuesRedacted === true ? true : undefined],
    ["goldValuesRedacted", value.goldValuesRedacted === true ? true : undefined],
    ["oracleValuesRedacted", value.oracleValuesRedacted === true ? true : undefined],
    ["comparisonValuesRedacted", value.comparisonValuesRedacted === true ? true : undefined],
    ["valuesRedacted", value.valuesRedacted === true ? true : undefined],
    ["hostQueryRequired", booleanValue(value.hostQueryRequired)],
    ["querySucceeded", booleanValue(value.querySucceeded)],
    ["evalTypes", safeStringArray(value.evalTypes)],
  ]);
  return Object.keys(output).length > 0 ? output : undefined;
}

function publicCheck(value, fallbackId = undefined) {
  if (!record(value)) return undefined;
  const id = descriptor(value.id) ?? descriptor(fallbackId);
  if (id === undefined) return undefined;
  return definedEntries([
    ["id", id],
    ["kind", descriptor(value.kind)],
    ["required", booleanValue(value.required)],
    ["pass", booleanValue(value.pass)],
    ["ok", booleanValue(value.ok)],
    ["source", publicSource(value.source)],
    ["evidence", publicComparisonEvidence(value.evidence)],
  ]);
}

function publicChecks(value) {
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_ITEMS) return undefined;
    return value.map((check) => publicCheck(check)).filter((check) => check !== undefined);
  }
  if (!record(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > MAX_ARRAY_ITEMS) return undefined;
  return entries.flatMap(([id, check]) => {
    if (typeof check === "boolean" && descriptor(id) !== undefined) return [{ id, pass: check }];
    const projected = publicCheck(check, id);
    return projected === undefined ? [] : [projected];
  });
}

function projectPublicEvaluator(value) {
  if (!record(value)) return undefined;
  return definedEntries([
    ["kind", descriptor(value.kind)],
    ["required", booleanValue(value.required)],
    ["pass", booleanValue(value.pass)],
    ["ok", booleanValue(value.ok)],
    ["supported", booleanValue(value.supported)],
    ["checks", publicChecks(value.checks)],
    ["source", publicSource(value.source)],
    ["evidence", publicComparisonEvidence(value.evidence)],
  ]);
}

/**
 * Project an oracle/evaluator onto the only structure permitted in public
 * artifacts. Comparison operands and arbitrary evidence are never copied.
 */
export function sanitizePublicEvaluator(value) {
  const output = projectPublicEvaluator(value);
  if (output === undefined) throw new TypeError("public evaluator input must be a JSON object");
  return output;
}

function publicFingerprints(value) {
  if (!record(value)) return undefined;
  const output = definedEntries([
    ["materialFingerprintAlgorithm", descriptor(value.materialFingerprintAlgorithm)],
    ["materialTaskSha256", SHA256_HEX.test(String(value.materialTaskSha256 ?? "")) ? value.materialTaskSha256 : undefined],
    ["sourceCorpusSha256", SHA256_HEX.test(String(value.sourceCorpusSha256 ?? "")) ? value.sourceCorpusSha256 : undefined],
    ["taskSha256", SHA256_HEX.test(String(value.taskSha256 ?? "")) ? value.taskSha256 : undefined],
  ]);
  return Object.keys(output).length > 0 ? output : undefined;
}

function publicProvider(value) {
  if (!record(value)) return undefined;
  const output = definedEntries([
    ["kind", descriptor(value.kind)],
    ["name", descriptor(value.name)],
    ["backend", descriptor(value.backend)],
    ["model", descriptor(value.model)],
    ["effort", descriptor(value.effort)],
    ["status", descriptor(value.status)],
    ["mock", booleanValue(value.mock)],
    ["ok", booleanValue(value.ok)],
    ["pass", booleanValue(value.pass)],
  ]);
  return Object.keys(output).length > 0 ? output : undefined;
}

function agentAnswer(value) {
  return publicText(value, { maxLength: 1024 * 1024, multiline: true });
}

function publicVerdict(value, depth = 0) {
  if (!record(value) || depth > 16) return undefined;
  const turns = Array.isArray(value.turns) && value.turns.length <= MAX_ARRAY_ITEMS
    ? value.turns.map((turn) => publicVerdict(turn, depth + 1)).filter((turn) => turn !== undefined)
    : undefined;
  const output = definedEntries([
    ["kind", descriptor(value.kind)],
    ["status", descriptor(value.status)],
    ["why", descriptor(value.why)],
    ["reason", descriptor(value.reason)],
    ["failureKind", descriptor(value.failureKind)],
    ["failureClass", descriptor(value.failureClass)],
    ["attempts", finiteNumber(value.attempts)],
    ["inputMode", descriptor(value.inputMode)],
    ["signal", descriptor(value.signal)],
    ["ok", booleanValue(value.ok)],
    ["pass", booleanValue(value.pass)],
    ["typed", booleanValue(value.typed)],
    ["settled", booleanValue(value.settled)],
    ["submitEchoed", booleanValue(value.submitEchoed)],
    ["providerErrorVisible", booleanValue(value.providerErrorVisible)],
    ["providerError", booleanValue(value.providerError)],
    ["timedOut", booleanValue(value.timedOut)],
    ["aborted", booleanValue(value.aborted)],
    ["strictTaskCapRuntimeInvariant", booleanValue(value.strictTaskCapRuntimeInvariant)],
    ["strictTaskCapFailureClass", strictTaskCapFailureClass(value.strictTaskCapFailureClass)],
    ["turn", finiteNumber(value.turn)],
    ["turnCount", finiteNumber(value.turnCount)],
    ["exitCode", finiteNumber(value.exitCode)],
    ["durationMs", finiteNumber(value.durationMs)],
    ["elapsedMs", finiteNumber(value.elapsedMs)],
    ["answer", agentAnswer(value.answer)],
    ["agentAnswer", agentAnswer(value.agentAnswer)],
    ["assistantAnswer", agentAnswer(value.assistantAnswer)],
    ["prediction", agentAnswer(value.prediction)],
    ["response", agentAnswer(value.response)],
    ["provider", publicProvider(value.provider)],
    ["checks", publicChecks(value.checks)],
    ["turns", turns],
  ]);
  return Object.keys(output).length > 0 ? output : undefined;
}

/**
 * Diagnostics are operator-owned free-form records by default. The only diagnostic fields copied
 * to a public result are the runtime-owned strict-cap invariant and its fixed allowlisted class. Raw
 * reasons, paths, transcripts, control state, witnesses, and any other diagnostic data stay in the
 * private result.
 */
function publicDiagnostic(value) {
  if (!record(value)) return undefined;
  const output = definedEntries([
    ["strictTaskCapRuntimeInvariant", booleanValue(value.strictTaskCapRuntimeInvariant)],
    ["strictTaskCapFailureClass", strictTaskCapFailureClass(value.strictTaskCapFailureClass)],
  ]);
  return Object.keys(output).length > 0 ? output : undefined;
}

/**
 * The publishable part of an anti-bot classification: the vendor and how many calls were walled.
 *
 * `evidence` — the rendered tool-card lines the classification rests on — is deliberately NOT
 * projected. Those lines carry a browser call's raw argument JSON, which can contain a full URL with
 * its query string, and this file's whole job is to keep free text with unknown provenance out of a
 * public record. The operator-side result keeps the evidence in full, so the classification stays
 * auditable where auditing is done.
 */
function publicEnvironmentBlocked(value) {
  if (!record(value)) return undefined;
  const output = definedEntries([
    ["kind", descriptor(value.kind)],
    ["vendors", safeStringArray(value.vendors)],
    ["observations", finiteNumber(value.observations)],
  ]);
  return Object.keys(output).length > 0 ? output : undefined;
}

function publicSummary(value) {
  if (!record(value)) return undefined;
  const output = definedEntries([
    ["kind", descriptor(value.kind)],
    ["status", descriptor(value.status)],
    ["reason", descriptor(value.reason)],
    ["typed", booleanValue(value.typed)],
    ["settled", booleanValue(value.settled)],
    ["submitEchoed", booleanValue(value.submitEchoed)],
    ["terminalScreenOk", booleanValue(value.terminalScreenOk)],
    ["inputActionsOk", booleanValue(value.inputActionsOk)],
    ["terminalTimelineOk", booleanValue(value.terminalTimelineOk)],
    ["uiOk", booleanValue(value.uiOk)],
    ["taskOk", booleanValue(value.taskOk)],
    // Auditability, deliberately: both of these record that something was OVERRULED or EXCUSED, and
    // a projection that drops them publishes only the tidy conclusion. `warnings` names each surface
    // defect a passing required oracle waived; `environmentBlocked` names an origin that served an
    // anti-bot wall instead of the page. Without them a published row cannot show its own caveats.
    ["warnings", safeStringArray(value.warnings)],
    ["environmentBlocked", publicEnvironmentBlocked(value.environmentBlocked)],
    ["providerOk", booleanValue(value.providerOk)],
    ["evaluatorRan", booleanValue(value.evaluatorRan)],
    ["pass", booleanValue(value.pass)],
    ["ok", booleanValue(value.ok)],
    ["accepted", booleanValue(value.accepted)],
    ["strictTaskCapRuntimeInvariant", booleanValue(value.strictTaskCapRuntimeInvariant)],
    ["strictTaskCapFailureClass", strictTaskCapFailureClass(value.strictTaskCapFailureClass)],
  ]);
  return Object.keys(output).length > 0 ? output : undefined;
}

function publicCampaign(value) {
  if (!record(value)) return undefined;
  const output = definedEntries([
    ["kind", descriptor(value.kind)],
    ["selected", booleanValue(value.selected)],
    ["setup_failed", booleanValue(value.setup_failed)],
    ["preflight_failed", booleanValue(value.preflight_failed)],
    ["provider_attempted", booleanValue(value.provider_attempted)],
    ["executed", booleanValue(value.executed)],
    ["evaluator_ran", booleanValue(value.evaluator_ran)],
    ["accepted", booleanValue(value.accepted)],
    ["retryable", booleanValue(value.retryable)],
    ["deferred", booleanValue(value.deferred)],
    ["evidence_version", finiteNumber(value.evidence_version)],
    ["resumed", booleanValue(value.resumed)],
    ["failure_kind", descriptor(value.failure_kind)],
    ["provider", publicProvider(value.provider)],
  ]);
  return Object.keys(output).length > 0 ? output : undefined;
}

function publicEvaluatorList(value) {
  if (!Array.isArray(value) || value.length > MAX_ARRAY_ITEMS) return undefined;
  return value.map(projectPublicEvaluator).filter((entry) => entry !== undefined);
}

function publicResultRecord(value) {
  if (!record(value)) return undefined;
  return definedEntries([
    ["id", identity(value.id)],
    ["taskId", identity(value.taskId)],
    ["task_id", identity(value.task_id)],
    ["category", descriptor(value.category)],
    ["family", descriptor(value.family)],
    ["benchlmKey", descriptor(value.benchlmKey)],
    ["runtime", descriptor(value.runtime)],
    ["status", descriptor(value.status)],
    ["fingerprint", SHA256_HEX.test(String(value.fingerprint ?? "")) ? value.fingerprint : undefined],
    ["fingerprints", publicFingerprints(value.fingerprints)],
    ["pass", booleanValue(value.pass)],
    ["ok", booleanValue(value.ok)],
    ["accepted", booleanValue(value.accepted)],
    ["campaign", publicCampaign(value.campaign)],
    ["verdict", publicVerdict(value.verdict)],
    ["uiVerdict", publicVerdict(value.uiVerdict)],
    ["providerVerdict", publicVerdict(value.providerVerdict)],
    ["diag", publicDiagnostic(value.diag)],
    ["provider", publicProvider(value.provider)],
    ["summary", publicSummary(value.summary)],
    ["checks", publicChecks(value.checks)],
    ["oracle", projectPublicEvaluator(value.oracle)],
    ["evaluator", projectPublicEvaluator(value.evaluator)],
    ["evaluation", projectPublicEvaluator(value.evaluation)],
    ["oracles", publicEvaluatorList(value.oracles)],
    ["evaluators", publicEvaluatorList(value.evaluators)],
    ["answer", agentAnswer(value.answer)],
    ["agentAnswer", agentAnswer(value.agentAnswer)],
    ["assistantAnswer", agentAnswer(value.assistantAnswer)],
    ["prediction", agentAnswer(value.prediction)],
    ["response", agentAnswer(value.response)],
  ]);
}

function projectPublicResult(value) {
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_ITEMS) throw new TypeError("public result array is too large");
    const results = value.map(publicResultRecord);
    if (results.some((result) => result === undefined)) throw new TypeError("public result array entries must be JSON objects");
    return results;
  }
  if (!record(value)) throw new TypeError("public result input must be a JSON object or object array");
  if (Array.isArray(value.results)) {
    if (value.results.length > MAX_ARRAY_ITEMS) throw new TypeError("public result batch is too large");
    const results = value.results.map(publicResultRecord);
    if (results.some((result) => result === undefined)) throw new TypeError("public result entries must be JSON objects");
    return definedEntries([
      ["schemaVersion", finiteNumber(value.schemaVersion)],
      ["kind", descriptor(value.kind)],
      ["label", publicText(value.label, { maxLength: 512 })],
      ["status", descriptor(value.status)],
      ["results", results],
    ]);
  }
  return publicResultRecord(value);
}

/**
 * Produce a canonical public result. Unknown fields are omitted, and every
 * evaluator/oracle is routed through sanitizePublicEvaluator's allowlist.
 */
export function sanitizePublicResult(value) {
  return projectPublicResult(value);
}

function evaluatorLike(value) {
  return record(value)
    && Object.hasOwn(value, "kind")
    && ["checks", "evidence", "source"].some((key) => Object.hasOwn(value, key))
    && ["pass", "ok", "required", "supported"].some((key) => Object.hasOwn(value, key));
}

function resultLike(value) {
  return record(value) && [
    "campaign",
    "diag",
    "evaluation",
    "evaluator",
    "evaluators",
    "fingerprints",
    "oracle",
    "oracles",
    "providerVerdict",
    "results",
    "summary",
    "uiVerdict",
    "verdict",
  ].some((key) => Object.hasOwn(value, key));
}

function issue(issues, code, path) {
  if (issues.length < MAX_ISSUES) issues.push({ code, path });
}

function objectPath(path, key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key)
    ? `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`;
}

function scanEvaluator(value, path, issues) {
  const projected = projectPublicEvaluator(value);
  if (projected === undefined || !isDeepStrictEqual(value, projected)) {
    issue(issues, "evaluator-schema-not-public", path);
  }
}

function scanGeneric(value, path, state, issues) {
  state.nodeCounter.count += 1;
  if (state.nodeCounter.count > MAX_SCAN_NODES) {
    issue(issues, "artifact-too-complex", path);
    return;
  }
  if (state.depth > MAX_SCAN_DEPTH) {
    issue(issues, "artifact-too-deep", path);
    return;
  }
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) issue(issues, "non-json-number", path);
    return;
  }
  if (typeof value === "string") {
    if (containsSecretValue(value)) issue(issues, "secret-shaped-value", path);
    return;
  }
  if (typeof value !== "object") {
    issue(issues, "non-json-value", path);
    return;
  }
  if (state.active.has(value)) {
    issue(issues, "cyclic-value", path);
    return;
  }
  if (evaluatorLike(value)) {
    scanEvaluator(value, path, issues);
    return;
  }

  state.active.add(value);
  const nested = { ...state, depth: state.depth + 1 };
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_ITEMS) issue(issues, "array-too-large", path);
    for (let index = 0; index < Math.min(value.length, MAX_ARRAY_ITEMS); index += 1) {
      scanGeneric(value[index], `${path}[${index}]`, nested, issues);
    }
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) issue(issues, "non-json-object", path);
    for (const [key, child] of Object.entries(value)) {
      const childPath = objectPath(path, key);
      if (evaluatorKey(key)) {
        scanEvaluator(child, childPath, issues);
      } else {
        if (sensitiveKey(key)) issue(issues, "sensitive-field", childPath);
        scanGeneric(child, childPath, nested, issues);
      }
    }
  }
  state.active.delete(value);
}

function strictProjectionScan(value, projector, code) {
  const issues = [];
  try {
    const projected = projector(value);
    if (!isDeepStrictEqual(value, projected)) issue(issues, code, "$");
  } catch {
    issue(issues, code, "$");
  }
  return issues;
}

/**
 * Inspect a parsed JSON artifact. Result and evaluator structures are checked
 * against canonical projections; other JSON receives recursive secret-field
 * and secret-value scanning.
 */
export function scanPublicArtifact(value, { kind = undefined } = {}) {
  const normalizedKind = String(kind ?? "").toLowerCase();
  let issues;
  if (normalizedKind === "result") {
    issues = strictProjectionScan(value, projectPublicResult, "result-schema-not-public");
  } else if (["evaluator", "oracle", "semantic-oracle"].includes(normalizedKind)) {
    issues = strictProjectionScan(value, sanitizePublicEvaluator, "evaluator-schema-not-public");
  } else if (normalizedKind !== "") {
    issues = [];
    scanGeneric(value, "$", { active: new WeakSet(), depth: 0, nodeCounter: { count: 0 } }, issues);
  } else if (evaluatorLike(value)) {
    issues = strictProjectionScan(value, sanitizePublicEvaluator, "evaluator-schema-not-public");
  } else if (resultLike(value)) {
    issues = strictProjectionScan(value, projectPublicResult, "result-schema-not-public");
  } else {
    issues = [];
    scanGeneric(value, "$", { active: new WeakSet(), depth: 0, nodeCounter: { count: 0 } }, issues);
  }
  return {
    safe: issues.length === 0,
    classification: issues.length === 0 ? "public" : "private",
    issues,
  };
}

export function scanSerializedPublicArtifact(serialized, options = {}) {
  let bytes;
  if (typeof serialized === "string") {
    bytes = Buffer.from(serialized, "utf8");
  } else if (serialized instanceof Uint8Array) {
    bytes = serialized;
  } else {
    return {
      safe: false,
      classification: "private",
      issues: [{ code: "artifact-bytes-required", path: "$" }],
    };
  }
  if (bytes.byteLength > PUBLIC_ARTIFACT_MAX_BYTES) {
    return {
      safe: false,
      classification: "private",
      issues: [{ code: "artifact-too-large", path: "$" }],
    };
  }

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return {
      safe: false,
      classification: "private",
      issues: [{ code: "artifact-not-utf8", path: "$" }],
    };
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return {
      safe: false,
      classification: "private",
      issues: [{ code: "artifact-not-json", path: "$" }],
    };
  }
  return scanPublicArtifact(value, options);
}

export class PublicArtifactSafetyError extends Error {
  constructor(message, scan) {
    super(message);
    this.name = "PublicArtifactSafetyError";
    this.scan = scan;
  }
}

export function assertPublicArtifactSafe(value, options = {}) {
  const scan = scanPublicArtifact(value, options);
  if (!scan.safe) {
    const codes = [...new Set(scan.issues.map(({ code }) => code))].join(", ");
    throw new PublicArtifactSafetyError(`artifact is not safe for public publication: ${codes}`, scan);
  }
  return value;
}

export const publicResult = sanitizePublicResult;
export const publicEvaluator = sanitizePublicEvaluator;
