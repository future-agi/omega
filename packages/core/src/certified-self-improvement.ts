import { createHash } from "node:crypto";
import type { JsonValue } from "./types.js";

/** The protocol name and version that every gate decision and candidate envelope of this module carries. */
export const OMEGA_CERTIFIED_SELF_IMPROVEMENT_PROTOCOL =
  "omega-certified-self-improvement/v1" as const;
/** The error level a gate uses when none is given, and the highest it accepts. A promotion needs an e-value of `1 / alpha`. */
export const DEFAULT_CERTIFIED_ALPHA = 0.005;
/** The stakes a gate bets with when none are given; its e-value is the average over them. Each is above 0 and at most 0.5. */
export const DEFAULT_CERTIFIED_MIXTURE_STAKES = [0.2, 0.25] as const;
const SHA256_RE = /^[0-9a-f]{64}$/;

type HoldoutMap = Map<string, CertifiedHoldoutResult>;

/** How one version did on one holdout task. The gate reads `passed` and `valid`, not `score`. */
export interface CertifiedHoldoutResult {
  readonly passed: boolean;
  readonly score?: number;
  /** False means the evaluator pair was invalid and must not contribute evidence. */
  readonly valid?: boolean;
}

/** The holdout results of a parent (`baseline`) and its candidate by task id, and the limits the gate holds them to. */
export interface CertifiedHoldoutGateInput {
  readonly baseline: Readonly<Record<string, CertifiedHoldoutResult>>;
  readonly candidate: Readonly<Record<string, CertifiedHoldoutResult>>;
  readonly alpha?: number;
  readonly mixtureStakes?: readonly number[];
  readonly maxRegressions?: number;
  readonly minDiscordantPairs?: number;
  readonly candidateLabel?: string;
  readonly at?: string;
  readonly parentSha256?: string;
  readonly candidateSha256?: string;
  readonly evidenceBound?: boolean;
}

/** A gate's decision with the numbers and task ids behind it. `fingerprint` is a SHA-256 over all of it but `at`. */
export interface CertifiedHoldoutGate {
  readonly protocol: typeof OMEGA_CERTIFIED_SELF_IMPROVEMENT_PROTOCOL;
  readonly decision: "promote" | "reject";
  readonly alpha: number;
  readonly mixtureStakes: readonly number[];
  readonly eValue: number;
  readonly threshold: number;
  readonly comparedTasks: number;
  readonly discordantPairs: number;
  readonly improvements: readonly string[];
  readonly regressions: readonly string[];
  readonly unchanged: readonly string[];
  readonly unmatched: readonly string[];
  readonly invalidated: readonly string[];
  readonly maxRegressions: number;
  readonly minDiscordantPairs: number;
  readonly reasons: readonly string[];
  readonly fingerprint: string;
  readonly parentSha256?: string;
  readonly candidateSha256?: string;
  readonly candidateLabel?: string;
  readonly at?: string;
}

function stableStringify(value: JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("stable JSON requires finite numbers");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key]!)}`,
      )
      .join(",")}}`;
  }
  throw new TypeError("stable JSON does not support this value");
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function fingerprint(value: unknown): string {
  return sha256(stableStringify(value as JsonValue));
}

function finiteBound(
  value: number | undefined,
  fallback: number,
  name: string,
  min: number,
  max: number,
): number {
  const resolved = value ?? fallback;
  if (!Number.isFinite(resolved) || resolved < min || resolved > max)
    throw new RangeError(`${name} must be finite and in [${min}, ${max}]`);
  return resolved;
}

function validateAlpha(value: number | undefined): number {
  const alpha = value ?? DEFAULT_CERTIFIED_ALPHA;
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha > DEFAULT_CERTIFIED_ALPHA)
    throw new RangeError("alpha must be finite and in (0, 0.005]");
  return alpha;
}

function validateHash(value: string | undefined, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !SHA256_RE.test(value))
    throw new TypeError(`${name} must be a lowercase SHA-256 digest`);
  return value;
}

function validateStakes(stakes: readonly number[]): readonly number[] {
  if (stakes.length === 0) throw new RangeError("mixtureStakes must not be empty");
  const copy = [...stakes];
  if (copy.some((stake) => !Number.isFinite(stake) || stake <= 0 || stake > 0.5))
    throw new RangeError("mixtureStakes must contain values in (0, 0.5]");
  return copy;
}

function recordMap(input: Readonly<Record<string, CertifiedHoldoutResult>>): HoldoutMap {
  const result: HoldoutMap = new Map();
  for (const id of Object.keys(input)) result.set(id, input[id]!);
  return result;
}

function logSumExp(logValues: readonly number[]): number {
  const max = Math.max(...logValues);
  if (max === -Infinity) return -Infinity;
  return max + Math.log(logValues.reduce((sum, value) => sum + Math.exp(value - max), 0));
}

function boundedExp(logValue: number): number {
  if (logValue === -Infinity || logValue < Math.log(Number.MIN_VALUE)) return 0;
  if (logValue >= Math.log(Number.MAX_VALUE)) return Number.MAX_VALUE;
  return Math.exp(logValue);
}

/**
 * Decides whether a candidate replaces its parent, from the holdout tasks that only one of the two passes: a task only the
 * candidate passes raises the e-value, a task only the parent passes lowers it. It promotes when the e-value reaches
 * `1 / alpha`, every task has a valid result on both sides, there are at most `maxRegressions` regressions and at least
 * `minDiscordantPairs` such tasks, and the input names the SHA-256 of both texts. `reasons` gives the counts and the e-value,
 * then each condition that was not met.
 */
export function evaluateCertifiedHoldoutGate(
  input: CertifiedHoldoutGateInput,
): CertifiedHoldoutGate {
  const alpha = validateAlpha(input.alpha);
  const maxRegressions = Math.floor(
    finiteBound(input.maxRegressions, 0, "maxRegressions", 0, Number.MAX_SAFE_INTEGER),
  );
  const minDiscordantPairs = Math.floor(
    finiteBound(input.minDiscordantPairs, 1, "minDiscordantPairs", 1, Number.MAX_SAFE_INTEGER),
  );
  const mixtureStakes = validateStakes(input.mixtureStakes ?? DEFAULT_CERTIFIED_MIXTURE_STAKES);
  const parentSha256 = validateHash(input.parentSha256, "parentSha256");
  const candidateSha256 = validateHash(input.candidateSha256, "candidateSha256");
  if ((parentSha256 === undefined) !== (candidateSha256 === undefined))
    throw new TypeError("parentSha256 and candidateSha256 must be supplied together");
  const baseline = recordMap(input.baseline);
  const candidate = recordMap(input.candidate);
  const baselineIds = [...baseline.keys()].sort();
  const candidateIds = [...candidate.keys()].sort();
  const candidateSet = new Set(candidateIds);
  const baselineSet = new Set(baselineIds);
  const unmatched = [...new Set([...baselineIds, ...candidateIds])]
    .filter((id) => !baselineSet.has(id) || !candidateSet.has(id))
    .sort();
  const common = baselineIds.filter((id) => candidateSet.has(id));
  const improvements: string[] = [];
  const regressions: string[] = [];
  const unchanged: string[] = [];
  const invalidated: string[] = [];
  const logWealth = mixtureStakes.map(() => 0);
  let comparedTasks = 0;
  for (const id of common) {
    const before = baseline.get(id);
    const after = candidate.get(id);
    if (
      !before ||
      !after ||
      typeof before.passed !== "boolean" ||
      typeof after.passed !== "boolean"
    )
      throw new TypeError(`holdout task ${id} must provide boolean passed values`);
    if (before.valid === false || after.valid === false) {
      invalidated.push(id);
      continue;
    }
    comparedTasks += 1;
    if (!before.passed && after.passed) {
      improvements.push(id);
      for (let i = 0; i < logWealth.length; i += 1)
        logWealth[i] = logWealth[i]! + Math.log1p(2 * mixtureStakes[i]!);
    } else if (before.passed && !after.passed) {
      regressions.push(id);
      for (let i = 0; i < logWealth.length; i += 1)
        logWealth[i] = logWealth[i]! + Math.log1p(-2 * mixtureStakes[i]!);
    } else unchanged.push(id);
  }
  const eValue = boundedExp(logSumExp(logWealth) - Math.log(logWealth.length));
  const threshold = 1 / alpha;
  const reasons: string[] = [
    `${comparedTasks} paired tasks: ${improvements.length} improved, ${regressions.length} regressed, ${unchanged.length} unchanged`,
    `mixture e-value ${eValue} versus threshold ${threshold}`,
  ];
  if (unmatched.length > 0)
    reasons.push(`${unmatched.length} unmatched task(s); paired evidence is incomplete`);
  if (invalidated.length > 0) reasons.push(`${invalidated.length} evaluator pair(s) invalidated`);
  if (regressions.length > maxRegressions)
    reasons.push(`regressions ${regressions.length} exceed allowed ${maxRegressions}`);
  if (improvements.length + regressions.length < minDiscordantPairs)
    reasons.push(
      `discordant pairs ${improvements.length + regressions.length} are below required ${minDiscordantPairs}`,
    );
  if (eValue < threshold) reasons.push("the e-process has not crossed the promotion threshold");
  if (parentSha256 === undefined || candidateSha256 === undefined || input.evidenceBound === false)
    reasons.push("holdout evidence is not bound to this candidate envelope");
  const decision: CertifiedHoldoutGate["decision"] =
    parentSha256 !== undefined &&
    candidateSha256 !== undefined &&
    input.evidenceBound !== false &&
    common.length > 0 &&
    unmatched.length === 0 &&
    invalidated.length === 0 &&
    regressions.length <= maxRegressions &&
    improvements.length + regressions.length >= minDiscordantPairs &&
    eValue >= threshold
      ? "promote"
      : "reject";
  const body = {
    protocol: OMEGA_CERTIFIED_SELF_IMPROVEMENT_PROTOCOL,
    decision,
    alpha,
    mixtureStakes,
    eValue,
    threshold,
    comparedTasks,
    discordantPairs: improvements.length + regressions.length,
    improvements,
    regressions,
    unchanged,
    unmatched,
    invalidated,
    maxRegressions,
    minDiscordantPairs,
    ...(input.evidenceBound !== undefined ? { evidenceBound: input.evidenceBound } : {}),
    reasons,
    ...(input.candidateLabel !== undefined ? { candidateLabel: input.candidateLabel } : {}),
  };
  const boundBody =
    parentSha256 !== undefined && candidateSha256 !== undefined
      ? { ...body, parentSha256, candidateSha256 }
      : body;
  return {
    ...boundBody,
    fingerprint: fingerprint(boundBody),
    ...(input.at !== undefined ? { at: input.at } : {}),
  };
}

/** A candidate text with the parent it changes, the SHA-256 of both and the size of the change: what it takes to check or undo it. */
export interface CandidatePatchEnvelope {
  readonly protocol: typeof OMEGA_CERTIFIED_SELF_IMPROVEMENT_PROTOCOL;
  readonly parentSha256: string;
  readonly candidateSha256: string;
  readonly changedBytes: number;
  readonly maxChangedBytes: number;
  readonly parent: string;
  readonly candidate: string;
  readonly provenance: {
    readonly parentSha256: string;
    readonly candidateSha256: string;
    readonly envelopeSha256: string;
  };
}

function changedByteCount(parent: Uint8Array, candidate: Uint8Array): number {
  let prefix = 0;
  while (
    prefix < parent.length &&
    prefix < candidate.length &&
    parent[prefix] === candidate[prefix]
  )
    prefix += 1;
  let suffix = 0;
  while (
    suffix < parent.length - prefix &&
    suffix < candidate.length - prefix &&
    parent[parent.length - 1 - suffix] === candidate[candidate.length - 1 - suffix]
  )
    suffix += 1;
  return Math.max(parent.length - prefix - suffix, candidate.length - prefix - suffix);
}

/** Puts a candidate and its parent in an envelope. Throws a `RangeError` when the part that differs is over `maxChangedBytes`. */
export function createCandidatePatchEnvelope(
  parent: string,
  candidate: string,
  maxChangedBytes: number,
): CandidatePatchEnvelope {
  if (!Number.isSafeInteger(maxChangedBytes) || maxChangedBytes < 0)
    throw new RangeError("maxChangedBytes must be a non-negative safe integer");
  const parentBytes = new TextEncoder().encode(parent);
  const candidateBytes = new TextEncoder().encode(candidate);
  const changedBytes = changedByteCount(parentBytes, candidateBytes);
  if (changedBytes > maxChangedBytes)
    throw new RangeError(
      `candidate patch changes ${changedBytes} bytes; limit is ${maxChangedBytes}`,
    );
  const parentSha256 = sha256(parent);
  const candidateSha256 = sha256(candidate);
  const envelopeSha256 = fingerprint({
    parentSha256,
    candidateSha256,
    changedBytes,
    maxChangedBytes,
  });
  return {
    protocol: OMEGA_CERTIFIED_SELF_IMPROVEMENT_PROTOCOL,
    parentSha256,
    candidateSha256,
    changedBytes,
    maxChangedBytes,
    parent,
    candidate,
    provenance: { parentSha256, candidateSha256, envelopeSha256 },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}
function ownField(record: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}

/** Whether a value is an envelope whose hashes and byte count still fit the two texts it holds. */
export function verifyCandidatePatchEnvelope(
  envelope: unknown,
): envelope is CandidatePatchEnvelope {
  if (
    !isRecord(envelope) ||
    ownField(envelope, "protocol") !== OMEGA_CERTIFIED_SELF_IMPROVEMENT_PROTOCOL
  )
    return false;
  const parent = ownField(envelope, "parent");
  const candidate = ownField(envelope, "candidate");
  const parentHash = ownField(envelope, "parentSha256");
  const candidateHash = ownField(envelope, "candidateSha256");
  const changedBytes = ownField(envelope, "changedBytes");
  const maxChangedBytes = ownField(envelope, "maxChangedBytes");
  const provenance = ownField(envelope, "provenance");
  if (
    typeof parent !== "string" ||
    typeof candidate !== "string" ||
    typeof parentHash !== "string" ||
    typeof candidateHash !== "string" ||
    !SHA256_RE.test(parentHash) ||
    !SHA256_RE.test(candidateHash) ||
    !Number.isSafeInteger(changedBytes) ||
    !Number.isSafeInteger(maxChangedBytes) ||
    !isRecord(provenance)
  )
    return false;
  if (
    typeof changedBytes !== "number" ||
    typeof maxChangedBytes !== "number" ||
    maxChangedBytes < 0 ||
    changedBytes < 0 ||
    changedBytes > maxChangedBytes
  )
    return false;
  const provenanceParent = ownField(provenance, "parentSha256");
  const provenanceCandidate = ownField(provenance, "candidateSha256");
  const provenanceEnvelope = ownField(provenance, "envelopeSha256");
  if (
    provenanceParent !== parentHash ||
    provenanceCandidate !== candidateHash ||
    typeof provenanceEnvelope !== "string" ||
    !SHA256_RE.test(provenanceEnvelope)
  )
    return false;
  if (
    provenanceParent !== sha256(parent) ||
    provenanceCandidate !== sha256(candidate) ||
    sha256(parent) !== parentHash ||
    sha256(candidate) !== candidateHash
  )
    return false;
  if (
    changedByteCount(new TextEncoder().encode(parent), new TextEncoder().encode(candidate)) !==
    changedBytes
  )
    return false;
  return (
    provenanceEnvelope ===
    fingerprint({
      parentSha256: parentHash,
      candidateSha256: candidateHash,
      changedBytes,
      maxChangedBytes,
    })
  );
}

/** The parent text, to undo a candidate. Throws when the envelope does not verify or `current` is not its candidate. */
export function rollbackCandidatePatch(current: string, envelope: CandidatePatchEnvelope): string {
  if (!verifyCandidatePatchEnvelope(envelope))
    throw new Error("candidate provenance mismatch; refusing rollback");
  const candidateSha256 = ownField(envelope, "candidateSha256");
  const parent = ownField(envelope, "parent");
  if (
    typeof candidateSha256 !== "string" ||
    typeof parent !== "string" ||
    sha256(current) !== candidateSha256
  )
    throw new Error("candidate provenance mismatch; refusing rollback");
  return parent;
}

/** One check that a replay runs on both versions. Only `true` from `evaluate` is a pass. */
export interface LocalReplayTask<T> {
  readonly id: string;
  readonly evaluate: (value: T) => boolean;
}
/** The results of both versions by task id, and the gate's decision on them. */
export interface LocalReplayReport {
  readonly baseline: Readonly<Record<string, CertifiedHoldoutResult>>;
  readonly candidate: Readonly<Record<string, CertifiedHoldoutResult>>;
  readonly gate: CertifiedHoldoutGate;
}

/**
 * Runs every task on both versions in this process and gives the results to {@link evaluateCertifiedHoldoutGate}. A task that
 * throws on either version makes its pair invalid, which blocks a promotion. Throws on an empty or repeated task id.
 */
export function runLocalReplayHarness<T>(
  tasks: readonly LocalReplayTask<T>[],
  baseline: T,
  candidate: T,
  gate: Omit<CertifiedHoldoutGateInput, "baseline" | "candidate"> = {},
): LocalReplayReport {
  const ids = new Set<string>();
  const baselineResults: Record<string, CertifiedHoldoutResult> = Object.create(null) as Record<
    string,
    CertifiedHoldoutResult
  >;
  const candidateResults: Record<string, CertifiedHoldoutResult> = Object.create(null) as Record<
    string,
    CertifiedHoldoutResult
  >;
  for (const task of tasks) {
    if (ids.has(task.id) || task.id.length === 0)
      throw new Error(`duplicate or empty replay task id: ${task.id}`);
    ids.add(task.id);
    try {
      const before = task.evaluate(baseline) === true;
      const after = task.evaluate(candidate) === true;
      baselineResults[task.id] = { passed: before };
      candidateResults[task.id] = { passed: after };
    } catch {
      baselineResults[task.id] = { passed: false, valid: false };
      candidateResults[task.id] = { passed: false, valid: false };
    }
  }
  return {
    baseline: baselineResults,
    candidate: candidateResults,
    gate: evaluateCertifiedHoldoutGate({
      ...gate,
      baseline: baselineResults,
      candidate: candidateResults,
    }),
  };
}
