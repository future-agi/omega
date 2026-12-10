// GAIA single-run receipt.
//
// This gate exists to keep three different quantities from being confused:
//   1. one sealed attempt for every task in a frozen cohort (accuracy);
//   2. the latest row selected from several attempts (a mixed-run mosaic); and
//   3. the union of every task ever solved (development coverage / pass@k).
//
// It accepts exactly one specification and one result envelope. The spec is compared with a
// freshly rebuilt, source-locked GAIA cohort, including material fingerprints, so a prompt or
// timeout that was edited and then re-fingerprinted is still rejected. Result rows are regraded
// locally with the pinned deterministic scorer. Task ids, prompts, answers, references, and
// per-task verdicts never enter the receipt.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  canonicalJson,
  MATERIAL_TASK_FINGERPRINT_ALGORITHM,
  materialTaskFingerprint,
  parseMaterialTaskEvidenceFingerprints,
  verifyMaterialTaskEvidenceBinding,
} from "./corpus-task-fingerprint.mjs";
import {
  buildGaiaTasks,
  defaultGaiaLockPath,
  validateGaiaSourceLock,
} from "./gaia-corpus.mjs";
import {
  evaluateGaiaAnswer,
  GAIA_SCORER_KIND,
  GAIA_SCORER_SOURCE,
} from "./gaia-evaluator.mjs";
import { CAMPAIGN_ID_PATTERN } from "./campaign-integrity.mjs";
import {
  verifyGaiaOwnerRunEvidence,
  verifyGaiaRuntimeRouteEvidence,
} from "./gaia-run-evidence.mjs";

export const GAIA_SINGLE_RUN_RECEIPT_KIND = "omega-gaia-single-run-receipt/v1";
const CAMPAIGN_TASK_STATE_KIND = "omega-tui-pty-campaign-task-state/v1";
const BUILD_PROVENANCE_KIND = "omega-campaign-build-provenance/v1";
const BUILD_PROVENANCE_BOUNDARY_KIND = "omega-campaign-build-boundary/v1";
const GIT_SOURCE_PROVENANCE_KIND = "omega-git-source-provenance/v1";
const RUNTIME_PACKAGE_CLOSURE_KIND = "omega-runtime-package-closure/v1";
const STRICT_TASK_TOOL_CAP_KIND = "omega-strict-task-tool-cap/v1";
const BUILD_DIGEST = /^[a-f0-9]{16}$/u;
const GIT_COMMIT = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;
const ROUTE_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/u;
const DEFAULT_TARGET_ACCURACY = 0.95;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function bytesFor(value, supplied) {
  return supplied === undefined ? Buffer.from(JSON.stringify(value), "utf8") : Buffer.from(supplied);
}

function setDigest(values) {
  return sha256([...values].sort().join("\n"));
}

function addCount(map, code, count = 1) {
  if (!Number.isSafeInteger(count) || count <= 0) return;
  map.set(code, (map.get(code) ?? 0) + count);
}

function countedFindings(map) {
  return [...map.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([code, count]) => ({ code, count }));
}

function oneValue(values) {
  const unique = [...new Set(values)];
  return unique.length === 1 ? unique[0] : null;
}

function percentile(sorted, proportion) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * proportion) - 1)];
}

function metricSummary(values) {
  const sorted = values.filter((value) => Number.isSafeInteger(value) && value >= 0).sort((a, b) => a - b);
  if (sorted.length === 0) return { observedTasks: 0, total: null, median: null, p95: null, max: null };
  return {
    observedTasks: sorted.length,
    total: sorted.reduce((sum, value) => sum + value, 0),
    median: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    max: sorted.at(-1),
  };
}

function requiredTarget(expectedCount, targetAccuracy, targetPasses) {
  if (targetPasses !== undefined) {
    if (!Number.isSafeInteger(targetPasses) || targetPasses < 1 || targetPasses > expectedCount) {
      throw new TypeError("targetPasses must be an integer within the cohort size");
    }
    return targetPasses;
  }
  if (typeof targetAccuracy !== "number" || !Number.isFinite(targetAccuracy) || targetAccuracy <= 0 || targetAccuracy > 1) {
    throw new TypeError("targetAccuracy must be greater than zero and at most one");
  }
  return Math.ceil(expectedCount * targetAccuracy);
}

function requiredRouteValue(value, name) {
  const normalized = String(value ?? "").trim();
  if (!ROUTE_VALUE.test(normalized)) {
    throw new TypeError(`${name} must be an explicit safe provider-route identifier`);
  }
  return normalized;
}

function requiredToolCap(value) {
  const cap = Number(value);
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > 256) {
    throw new TypeError("maxToolCalls must be an integer from 1 through 256");
  }
  return cap;
}

function strictToolCapWitness(verdict, expectedLimit) {
  const witness = verdict?.strictTaskToolCapWitness;
  const fields = isRecord(witness) ? Object.keys(witness).sort().join(",") : "";
  const valid = verdict?.strictTaskCapRuntimeInvariant === true
    && fields === "admitted,deniedResultCount,limit,protocol,remaining"
    && witness.protocol === STRICT_TASK_TOOL_CAP_KIND
    && witness.limit === expectedLimit
    && [witness.admitted, witness.deniedResultCount, witness.remaining]
      .every((entry) => Number.isSafeInteger(entry) && entry >= 0)
    && witness.admitted <= witness.limit
    && witness.admitted + witness.remaining === witness.limit;
  return valid ? witness : null;
}

function completeUiEvidence(summary, ownerEvidence) {
  return summary?.typed === true
    && summary?.settled === true
    && summary?.submitEchoed === true
    && summary?.terminalScreenOk === true
    && summary?.inputActionsOk === true
    && summary?.terminalTimelineOk === true
    && summary?.uiOk === true
    && ownerEvidence?.ok === true
    && ownerEvidence?.answerBound === true;
}

function completeBuildRuntimeClosure(build) {
  const source = build?.source;
  if (
    source?.kind !== GIT_SOURCE_PROVENANCE_KIND ||
    source?.complete !== true ||
    !GIT_COMMIT.test(String(source?.commit ?? "")) ||
    typeof source?.clean !== "boolean" ||
    !Number.isSafeInteger(source?.dirtyPathCount) ||
    source.dirtyPathCount < 0 ||
    source.clean !== (source.dirtyPathCount === 0)
  ) {
    return false;
  }

  const runtimePackages = build?.runtimePackages;
  if (
    runtimePackages?.kind !== RUNTIME_PACKAGE_CLOSURE_KIND ||
    runtimePackages?.complete !== true ||
    runtimePackages?.rootPackage !== "@omega/cli" ||
    !Array.isArray(runtimePackages?.packages) ||
    runtimePackages.packages.length < 2 ||
    !Array.isArray(build?.components)
  ) {
    return false;
  }

  const packages = runtimePackages.packages;
  const names = new Set();
  const dists = new Set();
  for (const entry of packages) {
    if (
      !isRecord(entry) ||
      !/^@omega\/[a-z0-9][a-z0-9-]*$/u.test(String(entry.name ?? "")) ||
      !/^packages\/[a-z0-9][a-z0-9-]*\/dist$/u.test(String(entry.dist ?? "")) ||
      names.has(entry.name) ||
      dists.has(entry.dist)
    ) {
      return false;
    }
    names.add(entry.name);
    dists.add(entry.dist);
  }
  if (!names.has("@omega/cli") || !names.has("@omega/browser-tools-provider")) return false;
  const sortedNames = packages.map(({ name }) => name).toSorted((left, right) => left.localeCompare(right));
  if (packages.some(({ name }, index) => name !== sortedNames[index])) return false;

  // A pinned build has one launcher component after exactly one component for every package dist.
  // Recompute the producer's digest so source, closure, component ordering, and launcher are
  // cryptographically tied together instead of being independent self-asserted fields.
  if (
    build.pinned !== true ||
    build.launcherBound !== true ||
    build.components.length !== packages.length + 1
  ) {
    return false;
  }
  for (let index = 0; index < build.components.length; index += 1) {
    const component = build.components[index];
    if (
      !isRecord(component) ||
      typeof component.path !== "string" ||
      component.path.length < 1 ||
      component.path.length > 4096 ||
      !BUILD_DIGEST.test(String(component.sha256 ?? "")) ||
      !Number.isSafeInteger(component.bytes) ||
      component.bytes < 0 ||
      !Number.isSafeInteger(component.files) ||
      component.files < 1
    ) {
      return false;
    }
    if (index < packages.length && component.path !== packages[index].dist) return false;
    if (index === packages.length && dists.has(component.path)) return false;
  }
  const identity = [
    `source:${source.commit}:${String(source.clean)}`,
    `closure:${packages.map(({ name, dist }) => `${name}:${dist}`).join(",")}`,
    ...build.components.map(({ path, sha256: digest }) => `${path}:${digest}`),
  ];
  return sha256(identity.join("|")).slice(0, 16) === build.digest;
}

function completeBuildBoundary(build) {
  const boundary = build?.boundary;
  return boundary?.kind === BUILD_PROVENANCE_BOUNDARY_KIND
    && boundary?.stable === true
    && BUILD_DIGEST.test(String(boundary?.beforeDigest ?? ""))
    && boundary.beforeDigest === build?.digest
    && boundary.afterDigest === build?.digest;
}

function fingerprintIdentity(value) {
  const parsed = parseMaterialTaskEvidenceFingerprints(value);
  return parsed.status === "bound"
    ? `${parsed.materialFingerprintAlgorithm}:${parsed.materialTaskSha256}:${parsed.sourceCorpusSha256}`
    : null;
}

function canonicalLevel(task) {
  const level = Number(task?.gaia?.level);
  return [1, 2, 3].includes(level) ? level : null;
}

function taskWithoutEvidenceFingerprint(task) {
  if (!isRecord(task)) return task;
  const { fingerprints: _fingerprints, ...material } = task;
  return material;
}

/**
 * Produce a payload-free aggregate receipt from parsed inputs.
 *
 * `canonicalTasks` must come from buildGaiaTasks() against the same source lock. It intentionally
 * has no stored `fingerprints`; the expected material digest is recomputed from canonical task
 * bytes and compared with the bound digest in the supplied spec.
 */
export function auditGaiaSingleRun(options) {
  const spec = options?.spec;
  const result = options?.result;
  const canonicalTasks = options?.canonicalTasks;
  const source = options?.source;
  if (!Array.isArray(spec)) throw new TypeError("spec must be a JSON array");
  if (!isRecord(result)) throw new TypeError("result must be a JSON object");
  if (!Array.isArray(canonicalTasks)) throw new TypeError("canonicalTasks must be a JSON array");
  if (!isRecord(source) || !Number.isSafeInteger(source.records) || source.records < 1) {
    throw new TypeError("source must be a validated GAIA source-lock record");
  }

  const expectedCount = source.records;
  const targetAccuracy = options.targetAccuracy ?? DEFAULT_TARGET_ACCURACY;
  const targetPasses = requiredTarget(expectedCount, targetAccuracy, options.targetPasses);
  const expectedProvider = Object.freeze({
    backend: requiredRouteValue(options.expectedBackend, "expectedBackend"),
    model: requiredRouteValue(options.expectedModel, "expectedModel"),
    effort: requiredRouteValue(options.expectedEffort, "expectedEffort"),
  });
  const maxToolCalls = requiredToolCap(options.maxToolCalls);
  const violations = new Map();
  const reliabilityFindings = new Map();

  const suppliedSourceLockBytes = bytesFor(source, options.sourceLockBytes);
  const canonicalSourceLockBytes = options.canonicalSourceLockBytes === undefined
    ? undefined
    : Buffer.from(options.canonicalSourceLockBytes);
  const sourceLockCanonical = canonicalSourceLockBytes !== undefined
    && sha256(suppliedSourceLockBytes) === sha256(canonicalSourceLockBytes)
    && suppliedSourceLockBytes.equals(canonicalSourceLockBytes);
  if (!sourceLockCanonical) addCount(violations, "source-lock-not-canonical");

  if (canonicalTasks.length !== expectedCount) addCount(violations, "canonical-cohort-size-mismatch");
  if (spec.length !== expectedCount) addCount(violations, "spec-row-count-mismatch");

  const canonicalById = new Map();
  const canonicalMaterial = new Map();
  const levelTotals = new Map([[1, 0], [2, 0], [3, 0]]);
  for (const task of canonicalTasks) {
    const id = typeof task?.id === "string" ? task.id : null;
    if (id === null || canonicalById.has(id)) {
      addCount(violations, id === null ? "canonical-id-missing" : "canonical-id-duplicate");
      continue;
    }
    canonicalById.set(id, task);
    try {
      canonicalMaterial.set(id, materialTaskFingerprint(task));
    } catch {
      addCount(violations, "canonical-material-fingerprint-failed");
    }
    const level = canonicalLevel(task);
    if (level === null) addCount(violations, "canonical-level-invalid");
    else levelTotals.set(level, (levelTotals.get(level) ?? 0) + 1);
  }

  const expectedSourceSha256 = String(source?.staged?.metadataSha256 ?? "");
  const specById = new Map();
  const specMaterialValues = [];
  for (const task of spec) {
    const id = typeof task?.id === "string" ? task.id : null;
    if (id === null) {
      addCount(violations, "spec-id-missing");
      continue;
    }
    if (specById.has(id)) addCount(violations, "spec-id-duplicate");
    specById.set(id, task);
    if (task?.family !== "gaia") addCount(violations, "spec-family-invalid");

    let binding;
    try {
      binding = verifyMaterialTaskEvidenceBinding(task);
    } catch {
      binding = { status: "invalid" };
    }
    if (binding.status !== "verified") {
      addCount(violations, "spec-material-binding-invalid");
    } else {
      specMaterialValues.push(binding.materialTaskSha256);
      if (binding.materialFingerprintAlgorithm !== MATERIAL_TASK_FINGERPRINT_ALGORITHM) {
        addCount(violations, "spec-material-algorithm-invalid");
      }
      if (binding.sourceCorpusSha256 !== expectedSourceSha256) {
        addCount(violations, "spec-source-corpus-mismatch");
      }
    }
    const canonical = canonicalById.get(id);
    if (canonical === undefined) {
      addCount(violations, "spec-extra-task");
    } else if (
      binding?.materialTaskSha256 !== canonicalMaterial.get(id) ||
      canonicalJson(taskWithoutEvidenceFingerprint(task)) !== canonicalJson(canonical)
    ) {
      // Detects a task-specific prompt/timeout/tool policy even if the altered record was
      // deliberately re-fingerprinted after the edit. The full canonical comparison is required
      // because material-execution-v2 predates `turns` + timeout binding when sourcePrompt exists.
      addCount(violations, "spec-not-canonical");
    }
  }
  for (const id of canonicalById.keys()) {
    if (!specById.has(id)) addCount(violations, "spec-missing-task");
  }

  const rows = Array.isArray(result.results) ? result.results : [];
  if (!Array.isArray(result.results)) addCount(violations, "result-rows-missing");
  if (rows.length !== expectedCount) addCount(violations, "result-row-count-mismatch");
  if (!["completed", "deferred"].includes(result.status)) addCount(violations, "result-not-sealed");
  const envelopeCampaignId = String(result?.campaignId ?? "").trim().toLowerCase();
  if (!CAMPAIGN_ID_PATTERN.test(envelopeCampaignId)) addCount(violations, "campaign-id-invalid");

  const resultById = new Map();
  for (const row of rows) {
    const id = typeof row?.id === "string" ? row.id : null;
    if (id === null) {
      addCount(violations, "result-id-missing");
      continue;
    }
    if (resultById.has(id)) addCount(violations, "result-id-duplicate");
    resultById.set(id, row);
  }
  for (const id of canonicalById.keys()) {
    if (!resultById.has(id)) addCount(violations, "result-missing-task");
  }
  for (const id of resultById.keys()) {
    if (!canonicalById.has(id)) addCount(violations, "result-extra-task");
  }

  const providerPolicies = [];
  const buildDigests = [];
  const buildPins = [];
  const buildLauncherBindings = [];
  const buildBoundaryBindings = [];
  const buildCompleteness = [];
  const buildCommits = [];
  const buildSourceCleanliness = [];
  const buildClosureCompleteness = [];
  const toolCounts = [];
  const deniedToolResults = [];
  const wallClockMs = [];
  const campaignIds = [];
  const verifiedArtifactDigests = [];
  const runtimeRouteDigests = [];
  const levelPasses = new Map([[1, 0], [2, 0], [3, 0]]);
  let passes = 0;
  let providerFailures = 0;
  let executionFailures = 0;
  let uiIncomplete = 0;
  let toolTelemetryMissing = 0;
  let wallTelemetryMissing = 0;
  let strictCapExhaustions = 0;

  for (const [id, row] of resultById) {
    const task = canonicalById.get(id);
    const specTask = specById.get(id);
    if (task === undefined || specTask === undefined) continue;

    const expectedIdentity = fingerprintIdentity(specTask);
    const observedIdentity = fingerprintIdentity(row);
    if (expectedIdentity === null || observedIdentity !== expectedIdentity) {
      addCount(violations, "result-material-binding-mismatch");
    }

    const campaign = row?.campaign;
    const provider = campaign?.provider;
    const build = campaign?.build;
    if (row?.family !== "gaia") addCount(violations, "result-family-invalid");
    const campaignAttemptStateValid = campaign?.kind === CAMPAIGN_TASK_STATE_KIND
      && Number.isSafeInteger(campaign?.evidence_version)
      && campaign.evidence_version >= 3
      && campaign?.selected === true
      && campaign?.setup_failed === false
      && campaign?.preflight_failed === false
      && campaign?.provider_attempted === true;
    if (!campaignAttemptStateValid) {
      addCount(violations, "campaign-attempt-state-invalid");
    }
    if (campaign?.resumed === true) addCount(violations, "resumed-attempt-present");
    const rowCampaignId = String(campaign?.campaign_id ?? "").trim().toLowerCase();
    if (!CAMPAIGN_ID_PATTERN.test(rowCampaignId) || rowCampaignId !== envelopeCampaignId) {
      addCount(violations, "campaign-id-mismatch");
    } else {
      campaignIds.push(rowCampaignId);
    }

    const backend = String(provider?.backend ?? "").trim();
    const model = String(provider?.model ?? "").trim();
    const effort = String(provider?.effort ?? "").trim();
    if (!ROUTE_VALUE.test(backend) || !ROUTE_VALUE.test(model) || !ROUTE_VALUE.test(effort) || provider?.mock !== false) {
      addCount(violations, "provider-policy-unbound");
    } else {
      providerPolicies.push(`${backend}\u0000${model}\u0000${effort}`);
      if (
        backend !== expectedProvider.backend ||
        model !== expectedProvider.model ||
        effort !== expectedProvider.effort
      ) {
        addCount(violations, "provider-route-mismatch");
      }
    }
    const runtimeRoute = typeof options.resultPath === "string"
      ? verifyGaiaRuntimeRouteEvidence(row, options.resultPath, {
          campaignId: envelopeCampaignId,
          ...expectedProvider,
        })
      : { ok: false };
    if (runtimeRoute.ok !== true) addCount(violations, "runtime-provider-route-unverified");
    else runtimeRouteDigests.push(runtimeRoute.sha256);

    if (
      build?.kind !== BUILD_PROVENANCE_KIND ||
      !BUILD_DIGEST.test(String(build?.digest ?? ""))
    ) {
      addCount(violations, "build-provenance-unbound");
    } else {
      buildDigests.push(build.digest);
      buildPins.push(build.pinned === true);
      buildLauncherBindings.push(build.launcherBound === true);
      const boundaryValid = completeBuildBoundary(build);
      buildBoundaryBindings.push(boundaryValid);
      buildCompleteness.push(build.complete === true);
      if (build.pinned !== true) addCount(violations, "build-not-pinned");
      if (build.launcherBound !== true) addCount(violations, "build-launcher-unbound");
      if (!boundaryValid) addCount(violations, "build-boundary-unverified");
      if (build.complete !== true) addCount(violations, "build-incomplete");
      const sourceProvenance = build.source;
      const sourceValid = sourceProvenance?.kind === GIT_SOURCE_PROVENANCE_KIND
        && sourceProvenance?.complete === true
        && GIT_COMMIT.test(String(sourceProvenance?.commit ?? ""))
        && typeof sourceProvenance?.clean === "boolean"
        && Number.isSafeInteger(sourceProvenance?.dirtyPathCount)
        && sourceProvenance.dirtyPathCount >= 0
        && sourceProvenance.clean === (sourceProvenance.dirtyPathCount === 0);
      if (!sourceValid) {
        addCount(violations, "build-source-unbound");
      } else {
        buildCommits.push(sourceProvenance.commit);
        buildSourceCleanliness.push(sourceProvenance.clean);
        if (sourceProvenance.clean !== true) addCount(violations, "build-source-dirty");
      }
      const closureValid = completeBuildRuntimeClosure(build);
      buildClosureCompleteness.push(closureValid);
      if (!closureValid) addCount(violations, "build-runtime-closure-incomplete");
    }

    const accepted = campaign?.accepted === true;
    const namedFailure = campaign?.failure_kind;
    const acceptedAttemptStateValid = accepted
      && campaignAttemptStateValid
      && campaign?.executed === true
      && campaign?.evaluator_ran === true
      && campaign?.retryable === false
      && campaign?.deferred === false
      && campaign?.resumed !== true
      && namedFailure === undefined;
    if (accepted) {
      if (!acceptedAttemptStateValid) {
        addCount(violations, "accepted-attempt-state-invalid");
      }
      if (
        row?.oracle?.kind !== GAIA_SCORER_KIND ||
        row?.oracle?.required !== true ||
        typeof row?.oracle?.pass !== "boolean"
      ) {
        addCount(violations, "stored-scorer-evidence-invalid");
      }
      if (
        row?.oracle?.evidence?.scorer?.revision !== GAIA_SCORER_SOURCE.revision ||
        row?.oracle?.evidence?.scorer?.sha256 !== GAIA_SCORER_SOURCE.sha256
      ) {
        addCount(violations, "stored-scorer-pin-mismatch");
      }
    } else if (namedFailure === "provider" || namedFailure === "execution") {
      if (
        campaign?.accepted !== false ||
        campaign?.retryable !== true ||
        campaign?.deferred !== true
      ) {
        addCount(violations, "failed-attempt-state-invalid");
      }
      if (namedFailure === "provider") providerFailures += 1;
      else executionFailures += 1;
    } else {
      addCount(violations, "unscoped-attempt-failure");
    }

    const ownerEvidence = acceptedAttemptStateValid && typeof options.resultPath === "string"
      ? verifyGaiaOwnerRunEvidence(row, options.resultPath, envelopeCampaignId)
      : { ok: false };
    if (acceptedAttemptStateValid && ownerEvidence.ok !== true) {
      addCount(violations, "owner-artifact-evidence-invalid");
    } else if (ownerEvidence.ok === true) {
      verifiedArtifactDigests.push(
        `${ownerEvidence.rawSha256}:${ownerEvidence.actionSha256}:${ownerEvidence.timelineSha256}`,
      );
    }
    const uiComplete = completeUiEvidence(row?.summary, ownerEvidence);
    if (!uiComplete) uiIncomplete += 1;

    const toolWitness = strictToolCapWitness(row?.verdict, maxToolCalls);
    if (toolWitness === null) {
      toolTelemetryMissing += 1;
      addCount(violations, "strict-tool-cap-witness-invalid");
    } else {
      toolCounts.push(toolWitness.admitted);
      deniedToolResults.push(toolWitness.deniedResultCount);
      if (toolWitness.remaining === 0) strictCapExhaustions += 1;
    }

    let rescored;
    try {
      rescored = evaluateGaiaAnswer(task, row?.answer);
    } catch {
      rescored = undefined;
    }
    if (rescored?.kind !== GAIA_SCORER_KIND || typeof rescored?.pass !== "boolean") {
      addCount(violations, "canonical-rescore-failed");
    } else {
      if (accepted && row?.oracle?.pass !== rescored.pass) addCount(violations, "stored-rescore-mismatch");
      // Accuracy is the deterministic GAIA scorer over an admissible, complete TUI attempt. A
      // cached/stale answer in a provider-failed row cannot enter the numerator, and capability
      // evidence is deliberately absent from this decision.
      if (acceptedAttemptStateValid && uiComplete && rescored.pass) {
        passes += 1;
        const level = canonicalLevel(task);
        if (level !== null) levelPasses.set(level, (levelPasses.get(level) ?? 0) + 1);
      }
    }

    const elapsed = row?.verdict?.elapsedMs;
    if (Number.isSafeInteger(elapsed) && elapsed >= 0) wallClockMs.push(elapsed);
    else wallTelemetryMissing += 1;
  }

  if (new Set(providerPolicies).size !== 1 || providerPolicies.length !== expectedCount) {
    addCount(violations, "provider-policy-not-uniform");
  }
  if (runtimeRouteDigests.length !== expectedCount || new Set(runtimeRouteDigests).size !== 1) {
    addCount(violations, "runtime-provider-route-not-uniform");
  }
  if (new Set(campaignIds).size !== 1 || campaignIds.length !== expectedCount) {
    addCount(violations, "campaign-id-not-uniform");
  }
  if (new Set(buildDigests).size !== 1 || buildDigests.length !== expectedCount) {
    addCount(violations, "build-not-uniform");
  }
  if (new Set(buildCommits).size !== 1 || buildCommits.length !== expectedCount) {
    addCount(violations, "build-source-not-uniform");
  }
  if (buildClosureCompleteness.length !== expectedCount || !buildClosureCompleteness.every(Boolean)) {
    addCount(violations, "build-runtime-closure-not-uniform");
  }
  if (result.status === "completed" && providerFailures + executionFailures > 0) {
    addCount(violations, "result-status-inconsistent");
  }
  if (result.status === "deferred" && providerFailures + executionFailures === 0) {
    addCount(violations, "result-status-inconsistent");
  }

  if (providerFailures > 0) addCount(reliabilityFindings, "provider-failures", providerFailures);
  if (executionFailures > 0) addCount(reliabilityFindings, "execution-failures", executionFailures);
  if (uiIncomplete > 0) addCount(reliabilityFindings, "ui-incomplete", uiIncomplete);
  if (toolTelemetryMissing > 0) addCount(reliabilityFindings, "tool-telemetry-missing", toolTelemetryMissing);
  if (wallTelemetryMissing > 0) addCount(reliabilityFindings, "wall-clock-telemetry-missing", wallTelemetryMissing);
  const deniedToolResultCount = deniedToolResults.reduce((sum, count) => sum + count, 0);
  if (deniedToolResultCount > 0) addCount(reliabilityFindings, "tool-cap-denials", deniedToolResultCount);

  const violationList = countedFindings(violations);
  const reliabilityList = countedFindings(reliabilityFindings);
  const validSingleRun = violationList.length === 0;
  const reliabilityPass = reliabilityList.length === 0;
  const meetsTarget = passes >= targetPasses;
  const policy = oneValue(providerPolicies);
  const expectedPolicy = `${expectedProvider.backend}\u0000${expectedProvider.model}\u0000${expectedProvider.effort}`;
  const providerUniform = policy !== null && providerPolicies.length === expectedCount;
  const providerMatchesExpected = providerUniform && policy === expectedPolicy;
  const accuracy = expectedCount === 0 ? 0 : passes / expectedCount;
  const resultStatus = ["completed", "deferred"].includes(result.status) ? result.status : "invalid";

  return {
    kind: GAIA_SINGLE_RUN_RECEIPT_KIND,
    claim: "single-policy single-scored-attempt accuracy; not cumulative solved coverage or pass@k",
    inputs: {
      specSha256: sha256(bytesFor(spec, options.specBytes)),
      resultSha256: sha256(bytesFor(result, options.resultBytes)),
      sourceLockSha256: sha256(bytesFor(source, options.sourceLockBytes)),
      canonicalSourceLockSha256:
        canonicalSourceLockBytes === undefined ? null : sha256(canonicalSourceLockBytes),
    },
    cohort: {
      split: "validation",
      records: expectedCount,
      sourceRevision: String(source.revision ?? ""),
      sourceCorpusSha256: expectedSourceSha256,
      materialFingerprintAlgorithm: MATERIAL_TASK_FINGERPRINT_ALGORITHM,
      materialSetSha256: setDigest(specMaterialValues),
      sourceLockCanonical,
      scorer: {
        kind: GAIA_SCORER_KIND,
        revision: GAIA_SCORER_SOURCE.revision,
        sha256: GAIA_SCORER_SOURCE.sha256,
      },
    },
    execution: {
      resultStatus,
      rows: rows.length,
      uniqueRows: resultById.size,
      campaign: {
        uniform: new Set(campaignIds).size === 1 && campaignIds.length === expectedCount,
        idSha256: CAMPAIGN_ID_PATTERN.test(envelopeCampaignId) ? sha256(envelopeCampaignId) : null,
      },
      verifiedArtifactSets: verifiedArtifactDigests.length,
      verifiedRuntimeRoutes: runtimeRouteDigests.length,
      provider: {
        ...expectedProvider,
        uniform: providerUniform,
        matchesExpected: providerMatchesExpected,
      },
      build: {
        digest: oneValue(buildDigests),
        uniform: new Set(buildDigests).size === 1 && buildDigests.length === expectedCount,
        pinned: buildPins.length === expectedCount && buildPins.every(Boolean),
        launcherBound:
          buildLauncherBindings.length === expectedCount && buildLauncherBindings.every(Boolean),
        boundaryVerified:
          buildBoundaryBindings.length === expectedCount && buildBoundaryBindings.every(Boolean),
        complete: buildCompleteness.length === expectedCount && buildCompleteness.every(Boolean),
        commit: oneValue(buildCommits),
        sourceClean: buildSourceCleanliness.length === expectedCount && buildSourceCleanliness.every(Boolean),
        runtimeClosureComplete:
          buildClosureCompleteness.length === expectedCount && buildClosureCompleteness.every(Boolean),
      },
      toolCap: {
        protocol: STRICT_TASK_TOOL_CAP_KIND,
        limit: maxToolCalls,
        wholeTaskWitnesses: toolCounts.length,
        exhaustedTasks: strictCapExhaustions,
        deniedResults: deniedToolResultCount,
      },
      providerFailures,
      executionFailures,
    },
    score: {
      passes,
      failures: expectedCount - passes,
      total: expectedCount,
      accuracy,
      accuracyPercent: Number((accuracy * 100).toFixed(2)),
      targetAccuracy,
      targetPasses,
      meetsTarget,
      claimable: validSingleRun,
      capabilityEvidenceAffectsScore: false,
      byLevel: [1, 2, 3].map((level) => ({
        level,
        passes: levelPasses.get(level) ?? 0,
        total: levelTotals.get(level) ?? 0,
      })),
    },
    efficiency: {
      logicalToolCalls: metricSummary(toolCounts),
      deniedToolResults: metricSummary(deniedToolResults),
      wallClockMs: metricSummary(wallClockMs),
    },
    integrity: {
      validSingleRun,
      violations: violationList,
    },
    reliability: {
      pass: reliabilityPass,
      findings: reliabilityList,
    },
    promotionEligible: validSingleRun && reliabilityPass && meetsTarget,
  };
}

class CliUsageError extends Error {}

const usage = [
  "usage: node gaia-single-run-receipt.mjs",
  "  --spec <frozen-spec.json> --result <one-result.json>",
  "  --backend <id> --model <id> --effort <level> --max-tool-calls <1..256>",
  "  [--lock <gaia-lock.json>] [--cache-dir <staged-cache-dir>]",
  "  [--target-accuracy <0..1>] [--out <receipt.json>] [--json]",
].join(" ");

function valueAfter(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new CliUsageError(`${flag} requires a value`);
  return value;
}

export function parseGaiaSingleRunArgs(argv) {
  const parsed = { lockPath: defaultGaiaLockPath(), targetAccuracy: DEFAULT_TARGET_ACCURACY, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--spec") parsed.specPath = valueAfter(argv, index++, arg);
    else if (arg === "--result") parsed.resultPath = valueAfter(argv, index++, arg);
    else if (arg === "--backend") parsed.expectedBackend = valueAfter(argv, index++, arg);
    else if (arg === "--model") parsed.expectedModel = valueAfter(argv, index++, arg);
    else if (arg === "--effort") parsed.expectedEffort = valueAfter(argv, index++, arg);
    else if (arg === "--max-tool-calls") parsed.maxToolCalls = Number(valueAfter(argv, index++, arg));
    else if (arg === "--lock") parsed.lockPath = valueAfter(argv, index++, arg);
    else if (arg === "--cache-dir") parsed.cacheDir = valueAfter(argv, index++, arg);
    else if (arg === "--target-accuracy") parsed.targetAccuracy = Number(valueAfter(argv, index++, arg));
    else if (arg === "--out") parsed.outPath = valueAfter(argv, index++, arg);
    else if (arg === "--json") parsed.json = true;
    else if (arg === "--help" || arg === "-h") parsed.help = true;
    else throw new CliUsageError(`unknown option: ${arg}`);
  }
  if (
    parsed.help !== true &&
    [parsed.specPath, parsed.resultPath, parsed.expectedBackend, parsed.expectedModel, parsed.expectedEffort, parsed.maxToolCalls]
      .some((value) => value === undefined)
  ) {
    throw new CliUsageError("--spec, --result, --backend, --model, --effort, and --max-tool-calls are required");
  }
  if (parsed.help !== true) {
    try {
      parsed.expectedBackend = requiredRouteValue(parsed.expectedBackend, "backend");
      parsed.expectedModel = requiredRouteValue(parsed.expectedModel, "model");
      parsed.expectedEffort = requiredRouteValue(parsed.expectedEffort, "effort");
      parsed.maxToolCalls = requiredToolCap(parsed.maxToolCalls);
      if (
        typeof parsed.targetAccuracy !== "number" ||
        !Number.isFinite(parsed.targetAccuracy) ||
        parsed.targetAccuracy <= 0 ||
        parsed.targetAccuracy > 1
      ) {
        throw new TypeError("targetAccuracy must be greater than zero and at most one");
      }
    } catch (error) {
      throw new CliUsageError(error instanceof Error ? error.message : String(error));
    }
  }
  return parsed;
}

export async function runGaiaSingleRunCli(argv, streams = {}) {
  const stdout = streams.stdout ?? process.stdout;
  const stderr = streams.stderr ?? process.stderr;
  let parsed;
  try {
    parsed = parseGaiaSingleRunArgs(argv);
  } catch (error) {
    if (!(error instanceof CliUsageError)) throw error;
    stderr.write(`${error.message}\n${usage}\n`);
    return 2;
  }
  if (parsed.help) {
    stdout.write(`${usage}\n`);
    return 0;
  }

  const specBytes = readFileSync(resolve(parsed.specPath));
  const resolvedResultPath = resolve(parsed.resultPath);
  const resultBytes = readFileSync(resolvedResultPath);
  const sourceLockBytes = readFileSync(resolve(parsed.lockPath));
  const canonicalSourceLockBytes = readFileSync(defaultGaiaLockPath());
  const lock = JSON.parse(sourceLockBytes.toString("utf8"));
  const source = validateGaiaSourceLock(lock);
  const canonicalTasks = await buildGaiaTasks({
    lock,
    ...(parsed.cacheDir === undefined ? {} : { cacheDir: resolve(parsed.cacheDir) }),
  });
  const receipt = auditGaiaSingleRun({
    spec: JSON.parse(specBytes.toString("utf8")),
    result: JSON.parse(resultBytes.toString("utf8")),
    canonicalTasks,
    source,
    specBytes,
    resultBytes,
    sourceLockBytes,
    canonicalSourceLockBytes,
    resultPath: resolvedResultPath,
    targetAccuracy: parsed.targetAccuracy,
    expectedBackend: parsed.expectedBackend,
    expectedModel: parsed.expectedModel,
    expectedEffort: parsed.expectedEffort,
    maxToolCalls: parsed.maxToolCalls,
  });
  const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
  if (parsed.outPath !== undefined) writeFileSync(resolve(parsed.outPath), serialized);
  if (parsed.json) stdout.write(serialized);
  else {
    stdout.write(`single-run integrity: ${receipt.integrity.validSingleRun ? "PASS" : "FAIL"}\n`);
    stdout.write(`GAIA accuracy: ${receipt.score.passes}/${receipt.score.total} (${receipt.score.accuracyPercent}%)\n`);
    stdout.write(`reliability: ${receipt.reliability.pass ? "PASS" : "FAIL"}\n`);
    stdout.write(`promotion eligibility: ${receipt.promotionEligible ? "PASS" : "FAIL"}\n`);
  }
  return receipt.promotionEligible ? 0 : 1;
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === resolve(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = await runGaiaSingleRunCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`gaia-single-run-receipt: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
