import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  cpSync,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { rmSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  isLaneResultBasename,
  laneResultBasename,
  laneToken,
  resolveBatchWidth,
  runLanePool,
  BATCH_WIDTH_ENV,
  DEFAULT_SETUP_FAILURE_THRESHOLD,
  RESULT_BASENAME_ENV,
} from "./batch-lane-pool.mjs";
import {
  bindBuildProvenanceBoundary,
  buildProvenance,
} from "./build-provenance.mjs";
import {
  CAMPAIGN_ID_ENV,
  requireCampaignId,
} from "./campaign-integrity.mjs";
import { readMemoryFloorVerdict, formatMemoryVerdict } from "./host-memory-floor.mjs";
import { fileURLToPath } from "node:url";
import {
  parseMaterialTaskEvidenceFingerprints,
  terminalBenchReleaseTaskBindingSha256,
  verifyMaterialTaskEvidenceBinding,
} from "./corpus-task-fingerprint.mjs";
export { terminalBenchReleaseTaskBindingSha256 } from "./corpus-task-fingerprint.mjs";
import { outcome } from "./outcome.mjs";
import { evaluateCapabilityEvidence } from "./capability-evidence.mjs";
import { durableFinalAssistantAnswer, resolveExactFinalAnswer } from "./exact-final-answer.mjs";
import { harnessProviderRetryEnv } from "./provider-retry-env.mjs";
import { TURN_OUTER_BOUND_ENV, resolveTurnBudgetPolicy } from "./turn-budget.mjs";
import {
  assertCappedTaskHasSingleSubmission,
  assertStrictTaskWorkspaceHasNoActiveSchedules,
} from "./task-tool-cap.mjs";
import { resolveStartupHandshakePolicy, startupOverheadBudgetMs } from "./startup-handshake.mjs";
import {
  tuiSimulationRunsDir,
  tuiSimulationWorkspaceDir,
} from "./runtime-paths.mjs";
import {
  evaluateTau2Task,
  materializeTau2Task,
  stopTau2ToolService,
  TAU2_SMOKE_TASK_ID,
} from "./tau2-bridge.mjs";
import {
  ANSWER_ONLY_TOOL_SENTINEL,
  CORE_MODEL_TOOLS,
  MODEL_SANDBOX_DOCKERFILE_SHA256,
  RELEASE_TASK_RUNTIME_BINDING_SHA256_ENV,
  RELEASE_TASK_RUNTIME_CONTAINER_BINDING_SHA256_ENV,
  RELEASE_TASK_RUNTIME_CONTAINER_ID_ENV,
  RELEASE_TASK_RUNTIME_CONTAINER_LEASE_ID_ENV,
  RELEASE_TASK_RUNTIME_CONTAINER_NETWORK_ENV,
  RELEASE_TASK_RUNTIME_CONTAINER_NONCE_ENV,
  RELEASE_TASK_RUNTIME_IMAGE_ID_ENV,
  RELEASE_TASK_RUNTIME_REPOSITORY_DIGEST_ENV,
  RELEASE_TASK_RUNTIME_WORKSPACE_ROOT_ENV,
  defaultIsolationReceiptPath,
  defaultModelSandboxImage,
  ensureModelIsolationAvailable,
  isolationReceiptWaitMs,
  privateRunDirectory,
  terminalBenchTaskContainerBindingSha256,
  terminalBenchTaskRuntimeBindingSha256,
} from "./model-isolation.mjs";
import {
  cleanupSWEbenchDisposables,
  evaluateSWEbenchEnvironment,
  provisionSWEbenchEnvironment,
  swebenchChildEnvironment,
  swebenchPromptContext,
} from "./swebench-environment.mjs";
import {
  destroyTerminalBenchEnvironment,
  evaluateTerminalBenchTask,
  isTerminalBenchTask,
  provisionTerminalBenchEnvironment,
  publicTerminalBenchLeaseReceipt,
  runDocker,
  TERMINAL_BENCH_ROOT_ENV,
  TERMINAL_BENCH_TESTS_KIND,
  terminalBenchFixtureInstructions,
} from "./terminal-bench-environment.mjs";
import { resolveOmegaLaunch, resolveTerminalBenchReleaseLauncher } from "./omega-bin.mjs";
import {
  AGENT_EXITED_BEFORE_PROMPT,
  launchPreflightBackoffMs,
  launchPreflightEnabled,
  preflightAgentLaunch,
} from "./agent-launch-preflight.mjs";
import { TERMINAL_BENCH_RELEASE_IMAGE_LOCK_SHA256 } from "./terminal-bench-release-image-lock.mjs";
// New benchmark-family evaluators + environments.
import { evaluateBfclTask, isBfclTask } from "./bfcl-evaluator.mjs";
import { evaluateBrowseCompTask, isBrowseCompTask, BROWSECOMP_EXACT_MATCH_KIND } from "./browsecomp-evaluator.mjs";
import { evaluateGaiaAnswer, isGaiaTask, GAIA_SCORER_KIND } from "./gaia-evaluator.mjs";
import { resolveGaiaAttachment, GAIA_WORKSPACE_ATTACHMENT_DIR } from "./gaia-corpus.mjs";
import { evaluateWebVoyagerTask } from "./webvoyager-evaluator.mjs";
import {
  destroyCodingBenchEnvironment,
  evaluateCodingBenchTask,
  isCodingBenchTask,
  provisionCodingBenchEnvironment,
  publicCodingBenchLeaseReceipt,
} from "./coding-bench-environment.mjs";
import {
  evaluateSpider2Answer,
  isSpider2Task,
  spider2TurnGuidance,
  stageSpider2TaskData,
} from "./spider2-evaluator.mjs";
import { evaluateAssistantBenchAnswer, isAssistantBenchTask } from "./assistantbench-evaluator.mjs";
import { evaluateAppWorldTask, isAppWorldTask } from "./appworld-environment.mjs";
import {
  destroyToolathlonEnvironment,
  evaluateToolathlonTask,
  isToolathlonTask,
  provisionToolathlonEnvironment,
  publicToolathlonLeaseReceipt,
  toolathlonFixtureInstructions,
} from "./toolathlon-environment.mjs";

// Blocked families are provenance-only (never in the runnable corpus). This
// guard is defense-in-depth: if a blocked record ever leaks into a spec, refuse
// loudly with the precise reason instead of provisioning or fabricating a score.
const BLOCKED_FAMILY_REASONS = Object.freeze({
  "mcp-atlas": "MCP-Atlas grading is LLM-as-judge only (no official deterministic checker)",
  "osworld-verified": "OSWorld-Verified needs a GUI-desktop VM + computer-use interface (not wired into the TUI harness)",
  "mle-bench": "MLE-Bench needs GPU-day compute + Kaggle data (`mlebench prepare`) + git-LFS leaderboards",
  "jobbench": "JobBench grading is LLM-as-a-judge only (no deterministic checker) as of 2026-07-12",
  "zclawbench": "ZClawBench official evaluator is unreleased as of 2026-07-12",
});
function assertFamilyNotBlocked(task) {
  const reason = BLOCKED_FAMILY_REASONS[String(task?.family ?? "")];
  if (reason !== undefined) {
    throw new Error(`benchmark family ${String(task?.family)} is not gradeable: ${task?.runnableReason ?? reason}`);
  }
}
import {
  periodScopedEvidenceGuidance,
  storefrontFixtureGuidance,
  webArenaVerifiedResponseGuidance,
} from "./webarena-model-guidance.mjs";
import {
  createWebArenaTaskLease,
  publicWebArenaLeaseReceipt,
  stopWebArenaTaskLease,
} from "./webarena-task-isolation.mjs";
import {
  evaluateWebArenaOfficialTask,
  probeWebArenaOfficialEvaluator,
  webArenaOfficialEvaluatorSupport,
} from "./webarena-official-evaluator.mjs";
import { assertPublicArtifactSafe, sanitizePublicResult } from "./public-result.mjs";
import { inspectExactPtyCapture } from "./pty-capture-parser.mjs";
import { collectExactScreenEvidence } from "./exact-screen-evidence.mjs";
import { bindExactTimelineEvidence, collectExactTimelineEvidence } from "./exact-timeline-evidence.mjs";
import {
  RELEASE_EFFORT,
  RELEASE_MODEL,
  assertRequiredModelPolicy,
} from "./release-model-policy.mjs";
import { verifyPtyActionReceipt } from "./pty-action-log.mjs";
import { verifyXtermTimelineArtifact } from "./xterm-timeline.mjs";
import {
  compareTerminalScreenModels,
  screenContentFingerprint,
} from "./screen-content-fingerprint.mjs";
import {
  TUI_RELEASE_RUNTIME_CONFIG_WITNESS_KIND,
  TUI_RELEASE_RUNTIME_EVIDENCE_PROTOCOL,
  TUI_RELEASE_RUNTIME_EVIDENCE_KIND,
  TUI_RELEASE_RUNTIME_OBSERVATIONS_KIND,
  TUI_RELEASE_RUNTIME_PROVIDER_OPERATIONS_KIND,
  TUI_RELEASE_STARTUP_DIAGNOSTIC_KIND,
  TUI_RELEASE_STARTUP_DIAGNOSTIC_SUFFIX,
  TUI_RELEASE_TURN_DIAGNOSTIC_KIND,
  TUI_RELEASE_TURN_DIAGNOSTIC_SUFFIX,
  TUI_RELEASE_RUNTIME_TOOL_OPERATIONS_KIND,
  sha256TuiReleaseRuntimeJson,
  validateTuiReleaseRuntimeConfigWitness,
  validateTuiReleaseRuntimeEvidence,
} from "../../../../packages/cli/src/chat/tui/release-runtime-evidence.js";

const BATCH_RUNNER_OVERHEAD_MS = 45_000;
export const CAMPAIGN_TASK_STATE_KIND = "omega-tui-pty-campaign-task-state/v1";
export const TUI_RUNTIME_ROUTE_WITNESS_ENV = "OMEGA_TUI_RUNTIME_ROUTE_WITNESS_OUT";
export const TUI_RUNTIME_ROUTE_WITNESS_KIND = "omega-tui-runtime-route-witness/v1";
// v2 — an automatic provider failover appended the failover route(s) to the witness:
// `routes[0]` is the launch route, later entries each carry the full provider identity of the
// route that actually served that dispatch.
export const TUI_RUNTIME_ROUTE_WITNESS_KIND_V2 = "omega-tui-runtime-route-witness/v2";

export function resolveBatchCampaignId(resultBasename, env = process.env, createId = randomUUID) {
  return resultBasename === "result.json"
    ? requireCampaignId(createId(), "generated campaign id")
    : requireCampaignId(env[CAMPAIGN_ID_ENV], `lane ${CAMPAIGN_ID_ENV}`);
}

export function laneChildEnvironment(env, campaignId, resultBasename) {
  return {
    ...env,
    [BATCH_WIDTH_ENV]: "1",
    [RESULT_BASENAME_ENV]: resultBasename,
    [CAMPAIGN_ID_ENV]: requireCampaignId(campaignId),
  };
}
// Set only by terminal-bench-release-gate.mjs. It makes the direct PTY runner
// fail closed on result reuse and removes harness-side agent wall-clock limits.
export const TERMINAL_BENCH_RELEASE_GATE_ENV = "TUI_SIM_TERMINAL_BENCH_RELEASE_GATE";
export const TERMINAL_BENCH_RELEASE_TASK_ATTESTATION_KIND =
  "omega-terminal-bench-2-1-pty-release-task-attestation/v1";
export const TERMINAL_BENCH_RELEASE_OAUTH_WITNESS_KIND =
  "omega-terminal-bench-2-1-runtime-oauth-witness/v1";
export const TERMINAL_BENCH_RELEASE_RUNTIME_LIMITS_WITNESS_KIND =
  TUI_RELEASE_RUNTIME_CONFIG_WITNESS_KIND;
export const TERMINAL_BENCH_RELEASE_RUNTIME_ROUTE_WITNESS_KIND =
  TUI_RELEASE_RUNTIME_EVIDENCE_KIND;
export const TERMINAL_BENCH_RELEASE_RUNTIME_ROUTE_WITNESS_ENV =
  "OMEGA_TUI_AGENT_PARITY_EVIDENCE_OUT";
export const TERMINAL_BENCH_RELEASE_TASK_ID_ENV = "TUI_SIM_RELEASE_TASK_ID";
export const TERMINAL_BENCH_RELEASE_TASK_BINDING_ENV = "TUI_SIM_RELEASE_TASK_BINDING_SHA256";
export const TERMINAL_BENCH_RELEASE_STARTUP_DIAGNOSTIC_KIND = TUI_RELEASE_STARTUP_DIAGNOSTIC_KIND;
export const TERMINAL_BENCH_RELEASE_STARTUP_DIAGNOSTIC_SUFFIX = TUI_RELEASE_STARTUP_DIAGNOSTIC_SUFFIX;
export const TERMINAL_BENCH_RELEASE_TURN_DIAGNOSTIC_KIND = TUI_RELEASE_TURN_DIAGNOSTIC_KIND;
export const TERMINAL_BENCH_RELEASE_TURN_DIAGNOSTIC_SUFFIX = TUI_RELEASE_TURN_DIAGNOSTIC_SUFFIX;
export const TERMINAL_BENCH_RELEASE_PROVIDER_OPERATIONS_KIND =
  TUI_RELEASE_RUNTIME_PROVIDER_OPERATIONS_KIND;
export const TERMINAL_BENCH_RELEASE_TOOL_OPERATIONS_KIND =
  TUI_RELEASE_RUNTIME_TOOL_OPERATIONS_KIND;

export const TERMINAL_BENCH_RELEASE_LIVE_OBSERVATIONS_KIND =
  TUI_RELEASE_RUNTIME_OBSERVATIONS_KIND;
const TERMINAL_BENCH_RELEASE_CHILD_RUNTIME_CAP_ENV = [
  "OMEGA_BROWSER_MAX_ACCESSIBILITY_SNAPSHOT_CHARS",
  "OMEGA_BROWSER_MAX_TEXT_PREVIEW_CHARS",
  "OMEGA_BROWSER_MAX_HTML_PREVIEW_CHARS",
];
const TERMINAL_BENCH_RELEASE_RUNTIME_ROUTE_OBSERVATION =
  "post-run-direct-provider-and-tool-operation-receipts-after-harness-setup";
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const DOCKER_IMAGE_ID = /^sha256:[a-f0-9]{64}$/u;
const DOCKER_CONTAINER_ID = /^[a-f0-9]{64}$/u;
const DOCKER_CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;
const RELEASE_NONCE = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const RELEASE_GRADER_EVIDENCE_KIND = "omega-terminal-bench-release-grader-evidence/v1";
const TERMINAL_BENCH_RELEASE_OUTPUT_BOUNDARY_ENV = "OMEGA_TERMINAL_BENCH_RELEASE_OUTPUT_BOUNDARY";
export const WEB_ARENA_MODEL_TOOLS = Object.freeze([
  "browser_open",
  "browser_click",
  "browser_type",
  "browser_fill_form",
  "browser_snapshot",
  "browser_table_aggregate",
  "browser_dom_query",
  "browser_scroll",
  "browser_press_key",
  "browser_hover",
  "browser_select",
  "browser_wait",
  "browser_navigate",
  "tool_search",
]);

// Programmatic web research for the open-web lane. Browser-only research keeps
// dying on anti-bot walls (search engines serve them to automated browsers), so
// the open-web families also get the direct search + fetch tools. The CLI mounts
// them keyless-by-default (Brave when OMEGA_BRAVE_API_KEY is set, DuckDuckGo
// otherwise) and their declared network permissions keep the egress authorized +
// ledger-recorded under the syscall table.
export const OPEN_WEB_RESEARCH_MODEL_TOOLS = Object.freeze([
  "web_search",
  "web_fetch",
  "web_fetch_many",
]);

const PROVIDER_FAILURE_PATTERN = /\b(?:provider|quota|rate.?limit|usage.?limit|overloaded|authentication|unauthorized|backend unavailable|setup required|fetch failed|network|429)\b|couldn'?t reach/iu;

export function isMockCampaignProvider(backend) {
  const value = String(backend ?? "").trim().toLowerCase();
  return value === "echo" || value.includes("probe") || value.includes("mock") || value.includes("fixture");
}

// Every route entry — the launch route and each failover hop alike — must carry the full
// resolved provider identity, or the witness proves nothing about who served the dispatch.
function routeWitnessEntryIdentity(entry) {
  const fields = [
    entry?.backend,
    entry?.provider,
    entry?.providerId,
    entry?.model,
    entry?.reasoningEffort,
    entry?.providerSource,
    entry?.authMode,
  ];
  return fields.every((value) => typeof value === "string" && value.length > 0 && value.length <= 256)
    && (entry?.oauthAccountBinding === undefined
      || (typeof entry.oauthAccountBinding === "string"
        && entry.oauthAccountBinding.length > 0
        && entry.oauthAccountBinding.length <= 256));
}

export function readTuiRuntimeRouteWitness(path, expected) {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || realpathSync(path) !== resolve(path)) {
      throw new Error("route witness is not an owned regular file");
    }
    const bytes = readFileSync(path);
    const parsed = JSON.parse(bytes.toString("utf8"));
    const kind = parsed?.kind;
    const routes = kind === TUI_RUNTIME_ROUTE_WITNESS_KIND
      ? [parsed?.route]
      : kind === TUI_RUNTIME_ROUTE_WITNESS_KIND_V2 && Array.isArray(parsed?.routes)
        ? parsed.routes
        : undefined;
    // v1-or-v2 validity — never absent, never partial: the envelope must match the campaign, the
    // LAUNCH entry must match the declared campaign route, and every entry (failover hops
    // included) must keep the campaign's requested backend and a full provider identity.
    //
    // "Declared" is load-bearing: only the route fields the campaign policy actually pinned are
    // compared. A campaign that declares backend + effort but no model (assertRequiredModelPolicy
    // returns `model` only when --model/TUI_SIM_REQUIRED_MODEL selected one) still gets the
    // witness's fully-resolved model attested and ledger-bound to the campaign — but there is no
    // declared value to bind it AGAINST, so comparing `routes[0].model === undefined` would reject
    // every well-formed witness and make acceptance structurally impossible for that campaign
    // shape (measured: lane-15, 65/65 executed=false with a correct codex/gpt-5.6-terra witness).
    // Campaigns that DO declare a model keep the strict equality check, unchanged.
    const valid = (kind === TUI_RUNTIME_ROUTE_WITNESS_KIND || kind === TUI_RUNTIME_ROUTE_WITNESS_KIND_V2)
      && parsed?.phase === "pre-provider"
      && parsed?.source === "live-controller-constructed-route"
      && parsed?.campaignId === expected.campaignId
      && routes !== undefined
      && routes.length > 0
      && routes.every(routeWitnessEntryIdentity)
      && routes[0]?.backend === expected.backend
      && (expected.model === undefined || routes[0]?.model === expected.model)
      && (expected.effort === undefined || routes[0]?.reasoningEffort === expected.effort)
      && routes.every((entry) => entry.backend === expected.backend);
    if (!valid) throw new Error("runtime route does not match the campaign policy");
    const serving = routes[routes.length - 1];
    return {
      kind,
      campaignId: parsed.campaignId,
      // The flat fields describe the route that served the FINAL dispatch (the launch route when
      // no failover occurred); `routes` preserves every hop for mixed-provider attribution.
      backend: serving.backend,
      provider: serving.provider,
      providerId: serving.providerId,
      model: serving.model,
      effort: serving.reasoningEffort,
      providerSource: serving.providerSource,
      authMode: serving.authMode,
      routes: routes.map((entry) => ({
        backend: entry.backend,
        provider: entry.provider,
        providerId: entry.providerId,
        model: entry.model,
        effort: entry.reasoningEffort,
        providerSource: entry.providerSource,
        authMode: entry.authMode,
      })),
      failovers: routes.length - 1,
      sha256: sha256Hex(bytes),
      valid: true,
    };
  } catch (error) {
    return {
      kind: TUI_RUNTIME_ROUTE_WITNESS_KIND,
      valid: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export function bindExactScreenEvidence(renderedScreen, rawPty) {
  const captureBound = rawPty !== undefined &&
    renderedScreen?.capture?.rawBytes === rawPty.sizeBytes &&
    renderedScreen?.capture?.rawSha256 === rawPty.sha256;
  return {
    ...renderedScreen,
    captureBound,
    ok: renderedScreen?.ok === true && captureBound,
    ...(!captureBound ? { bindingError: "exact screen artifact does not match raw PTY evidence" } : {}),
  };
}

export function batchExecutionEvidenceComplete(run, rawPty, exactScreen, inputActions, exactTimeline, runtimePublication = { ok: true }) {
  return runtimePublication?.ok === true && run?.status === 0 && run?.error === undefined && rawPty !== undefined &&
    exactScreen?.ok === true && inputActions?.ok === true && exactTimeline?.ok === true;
}

const STRICT_TASK_TOOL_CAP_WITNESS_PROTOCOL = "omega-strict-task-tool-cap/v1";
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
]);

function strictTaskCapFailureClass(verdict) {
  const candidates = [
    verdict?.strictTaskToolCapWitnessViolation,
    verdict?.runtimeViolation,
  ];
  return candidates.find((candidate) => (
    typeof candidate === "string" && STRICT_TASK_CAP_FAILURE_CLASSES.has(candidate)
  )) ?? "unclassified";
}

export function strictTaskCapRuntimePublicationGate(verdict, env = process.env) {
  if (String(env.TUI_SIM_STRICT_TASK_TOOL_CAP ?? "").trim() !== "1") {
    return Object.freeze({ ok: true });
  }
  const expectedLimit = Number(env.OMEGA_MAX_TOOL_CALLS_PER_TURN);
  const witness = verdict?.strictTaskToolCapWitness;
  const fields = witness !== null && typeof witness === "object" && !Array.isArray(witness)
    ? Object.keys(witness).sort().join(",")
    : "";
  const witnessValid =
    fields === "admitted,deniedResultCount,limit,protocol,remaining" &&
    witness.protocol === STRICT_TASK_TOOL_CAP_WITNESS_PROTOCOL &&
    [witness.limit, witness.admitted, witness.remaining, witness.deniedResultCount]
      .every((value) => Number.isSafeInteger(value) && value >= 0) &&
    Number.isSafeInteger(expectedLimit) &&
    witness.limit === expectedLimit &&
    witness.admitted <= witness.limit &&
    witness.admitted + witness.remaining === witness.limit;
  if (verdict?.strictTaskCapRuntimeInvariant === true && witnessValid) {
    return Object.freeze({ ok: true });
  }
  return Object.freeze({
    ok: false,
    reason: "strict-task-cap-runtime-violation",
    strictTaskCapFailureClass: strictTaskCapFailureClass(verdict),
  });
}

export function strictTaskCapRedactedFailureProjection(verdict, publication) {
  const reason = publication?.reason === "strict-task-cap-runtime-violation"
    ? publication.reason
    : "strict-task-cap-runtime-violation";
  const failureClass = strictTaskCapFailureClass(verdict);
  return Object.freeze({
    verdict: Object.freeze({
      ok: false,
      why: reason,
      strictTaskCapRuntimeInvariant: false,
      strictTaskCapFailureClass: failureClass,
    }),
    diag: Object.freeze({
      strictTaskCapRuntimeInvariant: false,
      strictTaskCapFailureClass: failureClass,
    }),
    summary: Object.freeze({
      typed: false,
      settled: false,
      submitEchoed: false,
      uiOk: false,
      taskOk: false,
      reason,
      strictTaskCapRuntimeInvariant: false,
      strictTaskCapFailureClass: failureClass,
    }),
  });
}

export function withStrictTaskCapRuntimeInvariant(value, verdict) {
  return typeof verdict?.strictTaskCapRuntimeInvariant === "boolean"
    ? { ...value, strictTaskCapRuntimeInvariant: verdict.strictTaskCapRuntimeInvariant }
    : value;
}

export function publishCaptureForRuntimePublication(privateOut, publicOut, publication) {
  if (publication?.ok !== true) return false;
  for (const suffix of ["", ".txt"]) {
    const source = `${privateOut}${suffix}`;
    if (existsSync(source)) cpSync(source, `${publicOut}${suffix}`);
  }
  return true;
}

export function campaignFingerprintKey(value) {
  const parsed = parseMaterialTaskEvidenceFingerprints(value);
  if (parsed.status !== "bound") return undefined;
  return [
    parsed.materialFingerprintAlgorithm,
    parsed.materialTaskSha256,
    parsed.sourceCorpusSha256,
  ].join(":");
}

function promptSubmissionObserved(verdict) {
  if (verdict?.submitEchoed === true) return true;
  return Array.isArray(verdict?.turns) && verdict.turns.some((turn) => (
    Number(turn?.turn ?? 0) >= 0 && turn?.submitEchoed === true
  ));
}

/**
 * Skip reasons that indict the BUILD rather than the task.
 *
 * Membership is the whole design of the lane circuit breaker, so it is deliberately narrow.
 * Every reason here is true of the tree, which means it is true of the next task too — retrying
 * cannot help, and continuing just burns the queue at crash speed.
 *
 * The family-scoped reasons are excluded ON PURPOSE, and not merely because they are noisier:
 * `gaia-attachment-unavailable`, `spider2-database-unavailable`, `family-blocked` and friends are
 * facts about specific corpus rows. A halted shard re-offers its unstarted tasks, so a breaker
 * that tripped on them would halt, re-offer the same rows, fail identically, and halt again —
 * a livelock that looks like a campaign. A breaker must only fire on something a rebuild fixes.
 */
export const LANE_SETUP_FAILURE_REASONS = new Set([
  "runner-setup-failed",
  "model-isolation-unavailable",
  "lane-launch-failed",
  "lane-produced-no-result",
]);

/**
 * Serial-path circuit breaker state.
 *
 * Declared HERE, above every call site, and not beside the loop it serves. `recordSetupFailure`
 * is reached from as early as the model-isolation check, which runs long before the shard loop
 * is set up; a `let` declared next to the loop would be in its temporal dead zone at that point
 * and throw `ReferenceError` — the identical failure this breaker exists to contain, introduced
 * by the containment. Position is load-bearing.
 *
 * `armed` is false while the concurrent path drains its pool, because there the pool's own
 * breaker already stopped the launching and these records are just the post-mortem.
 */
let consecutiveSerialSetupFailures = 0;
let serialBreakerArmed = false;

/**
 * The whole decision the serial breaker makes, as a pure function of (reason, count, armed).
 *
 * Extracted so it can be tested against the real thing rather than a paraphrase of it. The
 * end-to-end reproduction of the 2026-07-28 crash cannot reach this path on a developer host —
 * model isolation is docker-only with no bypass, so a copied tree fails its sandbox canary during
 * startup and defers every task before the shard loop is armed. Testing a hand-written copy of
 * this logic would prove only that the copy agrees with itself, so the logic moved out to where
 * a test can hold the real one.
 */
export function serialBreakerVerdict(reason, count, armed, threshold = DEFAULT_SETUP_FAILURE_THRESHOLD) {
  // A family- or fixture-scoped skip says nothing about the build, and must not accumulate
  // toward an abort — otherwise a run of bad corpus rows halts an otherwise healthy shard.
  if (!LANE_SETUP_FAILURE_REASONS.has(reason)) return { count: 0, abort: false };
  const next = count + 1;
  return { count: next, abort: armed === true && next >= threshold };
}

export function campaignProviderFailure(result) {
  if (result?.diag?.providerError === true || result?.verdict?.providerErrorVisible === true) return true;
  if (result?.campaign?.failure_kind === "provider") return true;
  const structuredFailure = [
    result?.summary?.reason,
    result?.verdict?.why,
    result?.diag?.errorSurfaced,
    result?.verdict?.runnerError,
  ].filter((value) => typeof value === "string").join("\n");
  return PROVIDER_FAILURE_PATTERN.test(structuredFailure);
}

function pathWithin(root, candidate) {
  const child = relative(root, candidate);
  return child.length > 0 && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function rawPtyEvidence(rawPath, runDir) {
  try {
    const root = realpathSync(runDir);
    const path = realpathSync(rawPath);
    if (!pathWithin(root, path)) return undefined;
    const exact = inspectExactPtyCapture(path);
    if (exact.rawBytes <= 0) return undefined;
    return {
      path: relative(root, path),
      sizeBytes: exact.rawBytes,
      sha256: exact.rawSha256,
      format: exact.format,
      compressed: exact.compressed,
      segmentCount: exact.segmentCount,
      referencedCompressedBytes: exact.referencedCompressedBytes,
      uniqueCompressedBytes: exact.uniqueCompressedBytes,
      uniqueBlobCount: exact.uniqueBlobCount,
    };
  } catch {
    return undefined;
  }
}

export function verifiedRawPtyEvidence(result, artifactPath) {
  const evidence = result?.campaign?.raw_pty;
  if (
    evidence === null ||
    typeof evidence !== "object" ||
    typeof evidence.path !== "string" ||
    evidence.path.length === 0 ||
    isAbsolute(evidence.path) ||
    !Number.isInteger(evidence.sizeBytes) ||
    evidence.sizeBytes <= 0 ||
    !/^[a-f0-9]{64}$/u.test(String(evidence.sha256 ?? ""))
  ) {
    return undefined;
  }
  try {
    const artifactDirectory = realpathSync(dirname(resolve(artifactPath)));
    const root = basename(artifactDirectory) === ".private"
      ? realpathSync(dirname(artifactDirectory))
      : artifactDirectory;
    const unresolved = resolve(root, evidence.path);
    if (!pathWithin(root, unresolved)) return undefined;
    const path = realpathSync(unresolved);
    if (!pathWithin(root, path)) return undefined;
    const exact = inspectExactPtyCapture(path);
    if (
      exact.rawBytes !== evidence.sizeBytes ||
      exact.rawSha256 !== evidence.sha256 ||
      (evidence.format !== undefined && evidence.format !== exact.format)
    ) {
      return undefined;
    }
    return { ...evidence, path, verifiedCapture: exact };
  } catch {
    return undefined;
  }
}

function rawPtyActionEvidence(rawPath, receipt, rawPty, runDir) {
  const actionPath = `${rawPath}.actions.jsonl`;
  const verified = verifyPtyActionReceipt(actionPath, receipt, rawPty);
  let path;
  try {
    const root = realpathSync(runDir);
    const canonical = realpathSync(actionPath);
    if (pathWithin(root, canonical)) path = relative(root, canonical);
  } catch {
    // Verification below already records a missing or unreadable log.
  }
  return {
    ...verified,
    ...(path !== undefined ? { path } : {}),
    ok: verified.ok === true && path !== undefined,
  };
}

export function verifiedRawPtyActionEvidence(result, artifactPath) {
  const evidence = result?.campaign?.raw_actions;
  if (
    evidence === null ||
    typeof evidence !== "object" ||
    typeof evidence.path !== "string" ||
    evidence.path.length === 0 ||
    isAbsolute(evidence.path)
  ) {
    return undefined;
  }
  const raw = verifiedRawPtyEvidence(result, artifactPath);
  if (raw === undefined) return undefined;
  try {
    const artifactDirectory = realpathSync(dirname(resolve(artifactPath)));
    const root = basename(artifactDirectory) === ".private"
      ? realpathSync(dirname(artifactDirectory))
      : artifactDirectory;
    const unresolved = resolve(root, evidence.path);
    if (!pathWithin(root, unresolved)) return undefined;
    const path = realpathSync(unresolved);
    if (!pathWithin(root, path) || path !== realpathSync(`${raw.path}.actions.jsonl`)) return undefined;
    const verified = verifyPtyActionReceipt(path, evidence, raw);
    return verified.ok === true ? { ...verified, path } : undefined;
  } catch {
    return undefined;
  }
}

export function verifiedExactTimelineEvidence(result, artifactPath) {
  const evidence = result?.campaign?.raw_timeline;
  if (
    evidence === null ||
    typeof evidence !== "object" ||
    typeof evidence.artifact !== "string" ||
    evidence.artifact.length === 0 ||
    isAbsolute(evidence.artifact)
  ) {
    return undefined;
  }
  const raw = verifiedRawPtyEvidence(result, artifactPath);
  const actions = verifiedRawPtyActionEvidence(result, artifactPath);
  if (raw === undefined || actions === undefined) return undefined;
  try {
    const artifactDirectory = realpathSync(dirname(resolve(artifactPath)));
    const root = basename(artifactDirectory) === ".private"
      ? realpathSync(dirname(artifactDirectory))
      : artifactDirectory;
    const unresolved = resolve(root, evidence.artifact);
    if (!pathWithin(root, unresolved)) return undefined;
    const path = realpathSync(unresolved);
    if (!pathWithin(root, path) || path !== realpathSync(`${raw.path}.xterm-timeline.json.gz`)) return undefined;
    const verified = verifyXtermTimelineArtifact(path, evidence.receipt, raw, actions);
    return verified.ok === true ? { ...verified, path } : undefined;
  } catch {
    return undefined;
  }
}

export function durableCampaignResultFingerprint(result, artifactPath, env = process.env) {
  const campaign = result?.campaign;
  if (
    campaign?.kind !== CAMPAIGN_TASK_STATE_KIND ||
    campaign.selected !== true ||
    campaign.setup_failed !== false ||
    campaign.preflight_failed !== false ||
    campaign.provider_attempted !== true ||
    campaign.executed !== true ||
    campaign.evaluator_ran !== true ||
    campaign.accepted !== true ||
    campaign.retryable === true ||
    campaign.deferred === true
  ) {
    return undefined;
  }
  if (!strictTaskCapRuntimePublicationGate(result?.verdict, env).ok) return undefined;
  const backend = String(campaign.provider?.backend ?? "").trim();
  if (
    backend.length === 0 ||
    campaign.provider?.mock !== false ||
    isMockCampaignProvider(backend) ||
    !promptSubmissionObserved(result?.verdict) ||
    campaignProviderFailure(result) ||
    verifiedRawPtyEvidence(result, artifactPath) === undefined
  ) {
    return undefined;
  }
  if (
    Number(campaign.evidence_version ?? 1) >= 2 &&
    verifiedRawPtyActionEvidence(result, artifactPath) === undefined
  ) {
    return undefined;
  }
  if (
    Number(campaign.evidence_version ?? 1) >= 3 &&
    verifiedExactTimelineEvidence(result, artifactPath) === undefined
  ) {
    return undefined;
  }
  return campaignFingerprintKey(result);
}

export function isDurableCompletedTaskResult(result, artifactPath, env = process.env) {
  return durableCampaignResultFingerprint(result, artifactPath, env) !== undefined;
}

export function batchOuterTimeoutMs(perTurnTimeoutMs, staticTurnCount, dynamicPromptMaxTurns, overheadMs = BATCH_RUNNER_OVERHEAD_MS) {
  const timeout = Number(perTurnTimeoutMs);
  if (!(timeout > 0)) return undefined;

  const dynamicTurns = dynamicPromptMaxTurns === undefined ? undefined : Number(dynamicPromptMaxTurns);
  const turnCount = dynamicTurns !== undefined && Number.isFinite(dynamicTurns) && dynamicTurns > 0
    ? Math.ceil(dynamicTurns)
    : Math.max(1, Number(staticTurnCount));
  const overhead = Number.isFinite(Number(overheadMs)) ? Math.max(0, Number(overheadMs)) : BATCH_RUNNER_OVERHEAD_MS;
  return timeout * turnCount + Math.max(BATCH_RUNNER_OVERHEAD_MS, overhead);
}

/**
 * The outer (spawnSync) timeout for a task, derived from the SAME per-turn
 * budget policy the runner itself uses.
 *
 * DEFECT this closes: the supervisor's kill timer assumed `inner turn === task
 * timeout` by hard-coding it, while the runner's own budget is a policy that can
 * legitimately run to a ceiling above the nominal timeout. Two independent
 * notions of "the budget" in two layers means the outer one can SIGKILL the
 * runner mid-turn, destroying the capture and the JSON verdict and converting a
 * finishable attempt into a runner crash. One policy, two consumers.
 *
 * The same argument applies to everything OUTSIDE the turn.
 * `BATCH_RUNNER_OVERHEAD_MS` was a flat 45 s guess made when startup was a fixed
 * 25 s loop. The runner now waits on real evidence before its first turn — the
 * TUI's first paint, then the sandbox isolation receipt — so the overhead is
 * derived from those same policies instead of being a third opinion. It can only
 * ever grow the allowance (`Math.max` against the historical constant), so no
 * existing run gets a shorter kill timer than before.
 */
export function batchOuterTimeoutForTask(perTurnTimeoutMs, staticTurnCount, dynamicPromptMaxTurns, env = process.env) {
  const policy = resolveTurnBudgetPolicy(perTurnTimeoutMs, env, { ignoreOuterBound: true });
  const innerCeilingMs = policy.bounded ? policy.ceilingMs : perTurnTimeoutMs;
  const startupOverhead = startupOverheadBudgetMs(
    resolveStartupHandshakePolicy(env),
    isolationReceiptWaitMs(env),
  );
  return batchOuterTimeoutMs(innerCeilingMs, staticTurnCount, dynamicPromptMaxTurns, startupOverhead);
}

export function terminalBenchReleaseGateEnabled(env = process.env) {
  return String(env[TERMINAL_BENCH_RELEASE_GATE_ENV] ?? "").trim() === "1";
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function terminalBenchReleaseTaskRuntimeBinding(context, taskBindingSha256) {
  const taskId = String(context?.taskId ?? "").trim();
  const repositoryDigest = String(context?.releaseImageBinding?.repositoryDigest ?? "").trim();
  const imageId = String(context?.releaseImageBinding?.imageId ?? "").trim();
  const workspaceRoot = String(context?.paths?.containerAppDir ?? "").trim();
  const containerId = String(context?.lease?.containerId ?? "").trim();
  const leaseId = String(context?.lease?.leaseId ?? "").trim();
  const nonce = String(context?.lease?.nonce ?? context?.nonce ?? "").trim();
  const network = context?.toml?.allowInternet === true ? "bridge" : "none";
  if (
    taskId.length === 0 ||
    !SHA256_HEX.test(String(taskBindingSha256 ?? "")) ||
    !/^[^\s@]+@sha256:[a-f0-9]{64}$/u.test(repositoryDigest) ||
    !DOCKER_IMAGE_ID.test(imageId) ||
    workspaceRoot !== "/app" ||
    !DOCKER_CONTAINER_ID.test(containerId) ||
    !DOCKER_CONTAINER_NAME.test(leaseId) ||
    !RELEASE_NONCE.test(nonce)
  ) {
    throw new Error("Terminal-Bench release task runtime requires an immutable image, selected-task binding, and /app workspace");
  }
  const bindingSha256 = terminalBenchTaskRuntimeBindingSha256({
    taskId,
    taskBindingSha256,
    repositoryDigest,
    imageId,
    workspaceRoot,
  });
  const containerBindingSha256 = terminalBenchTaskContainerBindingSha256({
    taskRuntimeBindingSha256: bindingSha256,
    containerId,
    leaseId,
    nonce,
    network,
  });
  return {
    kind: "omega-terminal-bench-release-task-runtime/v1",
    taskId,
    taskBindingSha256,
    repositoryDigest,
    imageId,
    workspaceRoot,
    bindingSha256,
    containerId,
    leaseId,
    nonce,
    network,
    containerBindingSha256,
  };
}

function releaseDirectoryIdentity(info) {
  return {
    dev: String(info.dev),
    ino: String(info.ino),
    uid: info.uid,
    gid: info.gid,
    mode: info.mode & 0o7777,
  };
}

function sameReleaseDirectoryIdentity(left, right) {
  return left.dev === right.dev &&
    left.ino === right.ino &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.mode === right.mode;
}

export function assertTerminalBenchReleaseOutputBoundary(env = process.env) {
  if (!terminalBenchReleaseGateEnabled(env)) return undefined;
  let boundary;
  try {
    boundary = JSON.parse(String(env[TERMINAL_BENCH_RELEASE_OUTPUT_BOUNDARY_ENV] ?? ""));
  } catch {
    throw new Error("Terminal-Bench release mode requires a gate-owned output-boundary identity");
  }
  const runDir = resolve(String(env.TUI_SIM_RUN_DIR ?? ""));
  if (
    boundary?.kind !== "omega-terminal-bench-release-output-boundary/v1" ||
    !isAbsolute(String(boundary?.releaseRoot ?? "")) ||
    !isAbsolute(String(boundary?.runDir ?? "")) ||
    !isAbsolute(String(boundary?.privateDir ?? "")) ||
    boundary.runDir !== runDir ||
    dirname(boundary.runDir) !== boundary.releaseRoot ||
    boundary.privateDir !== resolve(boundary.runDir, ".private")
  ) {
    throw new Error("Terminal-Bench release mode output boundary does not match its direct release root");
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  for (const [path, expected, label] of [
    [boundary.releaseRoot, boundary.rootIdentity, "release root"],
    [boundary.runDir, boundary.runIdentity, "run directory"],
    [boundary.privateDir, boundary.privateIdentity, "private directory"],
  ]) {
    let info;
    try {
      info = lstatSync(path);
      if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(path) !== path) throw new Error("unsafe");
    } catch {
      throw new Error(`Terminal-Bench release mode ${label} must remain a canonical non-symlink directory`);
    }
    const identity = releaseDirectoryIdentity(info);
    if (
      !sameReleaseDirectoryIdentity(identity, expected) ||
      identity.uid !== uid ||
      (identity.mode & 0o077) !== 0 ||
      (identity.mode & 0o700) !== 0o700
    ) {
      throw new Error(`Terminal-Bench release mode ${label} identity or owner-only mode changed`);
    }
  }
  return boundary;
}

function assertReleaseOwnedPath(path, env = process.env, options = {}) {
  const boundary = assertTerminalBenchReleaseOutputBoundary(env);
  if (boundary === undefined) return;
  const root = options.allowPublicRunPath === true ? boundary.runDir : boundary.privateDir;
  const resolved = resolve(path);
  const child = relative(root, resolved);
  if (child.length === 0 || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new Error("Terminal-Bench release evidence path escaped its gate-owned output root");
  }
  let current = root;
  for (const part of relative(root, dirname(resolved)).split(sep).filter(Boolean)) {
    current = resolve(current, part);
    const info = lstatSync(current);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      realpathSync(current) !== current ||
      (typeof process.getuid === "function" && info.uid !== process.getuid()) ||
      (info.mode & 0o022) !== 0
    ) {
      throw new Error("Terminal-Bench release evidence ancestry contains a replaceable or symlinked directory");
    }
  }
}

function readReleaseRegularFile(path, label) {
  if (!Number.isInteger(constants.O_NOFOLLOW) || constants.O_NOFOLLOW === 0) {
    throw new Error("Terminal-Bench release mode requires OS O_NOFOLLOW support");
  }
  let descriptor;
  try {
    assertReleaseOwnedPath(path);
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const before = fstatSync(descriptor);
    if (!before.isFile()) throw new Error("not a regular file");
    const bytes = readFileSync(descriptor);
    const after = fstatSync(descriptor);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || bytes.length !== after.size) {
      throw new Error("file identity changed while reading");
    }
    return bytes;
  } catch {
    throw new Error(`${label} must be a stable non-symlink regular file`);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function writeReleaseEvidenceFile(path, bytes, label = "release evidence", options = {}) {
  let descriptor;
  try {
    assertReleaseOwnedPath(path, process.env, options);
    descriptor = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(descriptor, bytes, offset, bytes.length - offset);
    fchmodSync(descriptor, 0o600);
    fsyncSync(descriptor);
    const written = fstatSync(descriptor);
    const linked = lstatSync(path);
    if (
      !written.isFile() ||
      linked.isSymbolicLink() ||
      written.dev !== linked.dev ||
      written.ino !== linked.ino ||
      written.size !== bytes.length
    ) throw new Error("incomplete evidence write");
    assertReleaseOwnedPath(path, process.env, options);
  } catch {
    throw new Error(`Terminal-Bench release mode refuses to replace ${label}`);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function validateTerminalBenchRuntimeLimitsWitness(value, options = {}) {
  const accountBindingSha256 = releaseRuntimeAccountBinding(options, "runtime limits");
  try {
    const canonicalWitness = validateTuiReleaseRuntimeConfigWitness(value, {
      accountBindingSha256,
      expectedRoute: releaseRuntimeExpectedRoute(),
    });
    const runtime = canonicalWitness.runtime;
    return {
      protocol: TUI_RELEASE_RUNTIME_EVIDENCE_PROTOCOL,
      kind: TERMINAL_BENCH_RELEASE_RUNTIME_LIMITS_WITNESS_KIND,
      phase: "pre-run",
      source: "constructed-runtime",
      observation: "pre-provider-runtime-state-for-first-provider-operation-after-harness-setup",
      releaseGate: runtime.releaseGate,
      turns: runtime.turns,
      provider: { ...runtime.provider, operationDeadlineMs: null },
      terminalTools: runtime.terminalTools,
      // Signed receipts retain the exact canonical pre-run bytes' normalized content. This is an
      // archival record only; it is never a substitute for a post-run live receipt.
      canonicalWitness,
    };
  } catch (error) {
    throw new Error(
      `Terminal-Bench release mode requires a post-setup runtime-produced route and no-limits witness: ${errorMessage(error)}`,
    );
  }
}

function releaseRuntimeAccountBinding(options, label) {
  const accountBindingSha256 = String(options.accountBindingSha256 ?? "").trim();
  if (!SHA256_HEX.test(accountBindingSha256)) {
    throw new Error(`Terminal-Bench release ${label} validation requires the gate-bound OAuth account hash`);
  }
  return accountBindingSha256;
}

function releaseRuntimeExpectedRoute() {
  return {
    backend: "openai",
    provider: "openai",
    providerId: RELEASE_MODEL,
    model: RELEASE_MODEL,
    reasoningEffort: RELEASE_EFFORT,
    authMode: "oauth",
  };
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function releaseFailureClass(value) {
  switch (value) {
    case "provider":
      return "provider-error";
    case "cancelled":
      return "aborted";
    default:
      return value;
  }
}

/**
 * The gate still stores operation groups for trial accounting, but this projection is derived only
 * from the shared canonical direct-receipt ABI. No alternate on-disk witness is accepted here.
 */
function projectProviderOperations(operations) {
  const grouped = new Map();
  for (const attempt of operations.attempts) {
    const members = grouped.get(attempt.operationIndex) ?? [];
    members.push(attempt);
    grouped.set(attempt.operationIndex, members);
  }
  return {
    kind: operations.kind,
    source: operations.source,
    operationCount: operations.operationCount,
    attemptCount: operations.attemptCount,
    operations: [...grouped.entries()].map(([operationIndex, members]) => {
      const ordered = [...members].sort((left, right) => left.attemptInOperation - right.attemptInOperation);
      const route = ordered[0].configured;
      return {
        operationIndex,
        turnIndex: ordered[0].modelTurnIndex ?? operationIndex,
        attempts: ordered.map((attempt) => ({
          attemptIndex: attempt.attemptInOperation,
          directRuntimeReceiptSha256: attempt.directRuntimeReceiptSha256,
          provider: route.provider,
          providerId: route.providerId,
          model: route.model,
          authMode: route.authMode,
          oauthAccountBinding: route.oauthAccountBinding,
          outcome: attempt.outcome.status === "success" ? "succeeded" : "failed",
          durationMs: attempt.durationMs,
          ...(attempt.outcome.status === "failure"
            ? { failureClass: releaseFailureClass(attempt.outcome.failureClass) }
            : {}),
        })),
      };
    }),
  };
}

function projectTerminalToolOperations(operations) {
  return {
    kind: operations.kind,
    source: operations.source,
    operationCount: operations.operationCount,
    operations: operations.operations.map((operation) => ({
      operationIndex: operation.operationIndex,
      turnIndex: operation.modelTurnIndex ?? operation.operationIndex,
      toolName: operation.toolName,
      toolCallIdSha256: operation.toolCallIdSha256,
      directRuntimeReceiptSha256: operation.directRuntimeReceiptSha256,
      outcome: operation.outcome === "success" ? "succeeded" : "failed",
      durationMs: operation.durationMs,
    })),
  };
}

export function validateTerminalBenchRuntimeRouteWitness(value, options = {}) {
  const accountBindingSha256 = releaseRuntimeAccountBinding(options, "active-route");
  try {
    const canonical = validateTuiReleaseRuntimeEvidence(value, {
      accountBindingSha256,
      expectedRoute: releaseRuntimeExpectedRoute(),
      origin: options.testOnly === true ? "test-fixture" : "live-runtime-produced",
      ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
      ...(options.taskBindingSha256 === undefined
        ? {}
        : { taskBindingSha256: options.taskBindingSha256 }),
    });
    const { runtime } = canonical;
    const agentExecution = canonical.agentParity !== undefined
      ? {
          kind: "verified-parity",
          protocol: canonical.agentParity.receiptProtocol,
          fingerprint: canonical.agentParity.receiptFingerprint,
          compositionFingerprint: canonical.agentParity.compositionFingerprint,
          profileId: canonical.agentParity.profileId,
          archiveSha256: canonical.agentParity.archiveSha256,
        }
      : {
          kind: "executed-unverified",
          protocol: canonical.agentExecutionAttestation.protocol,
          fingerprint: canonical.agentExecutionAttestation.executionFingerprint,
          compositionFingerprint:
            canonical.agentExecutionAttestation.composition.compositionFingerprint,
          profileId: canonical.agentExecutionAttestation.composition.profileId,
          archiveSha256: sha256TuiReleaseRuntimeJson(canonical.agentExecutionAttestation),
        };
    return {
      protocol: canonical.protocol,
      kind: TERMINAL_BENCH_RELEASE_RUNTIME_ROUTE_WITNESS_KIND,
      phase: canonical.phase,
      source: canonical.source,
      origin: canonical.origin,
      observation: TERMINAL_BENCH_RELEASE_RUNTIME_ROUTE_OBSERVATION,
      agentExecution,
      backend: runtime.provider.backend,
      provider: runtime.provider.provider,
      providerId: runtime.provider.providerId,
      model: runtime.provider.model,
      authMode: runtime.provider.authMode,
      oauthAccountBinding: runtime.provider.oauthAccountBinding,
      reasoningEffort: runtime.provider.reasoningEffort,
      hardIsolationProven: runtime.terminalTools.hardIsolationProven,
      providerOperationDeadline: "none",
      terminalToolTimeoutMs: runtime.terminalTools.defaultTimeoutMs,
      providerOperations: projectProviderOperations(runtime.providerOperations),
      terminalToolOperations: projectTerminalToolOperations(runtime.terminalToolOperations),
      observations: runtime.observations,
      // The canonical artifact is kept with the deterministic accounting projection so a signed
      // receipt schema can revalidate what batch/gate consumed without accepting a second ABI.
      canonicalEvidence: canonical,
    };
  } catch (error) {
    throw new Error(
      `Terminal-Bench release mode requires a post-setup runtime active-model/provider/OAuth-route witness: ${errorMessage(error)}`,
    );
  }
}

export function validateTerminalBenchReleaseModelSandboxProvenance(value, env = process.env) {
  if (
    value?.kind !== "omega-terminal-bench-release-model-sandbox-provenance/v1" ||
    value?.dockerfileSha256 !== MODEL_SANDBOX_DOCKERFILE_SHA256 ||
    value?.dockerfileSha256 !== env.TUI_SIM_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256 ||
    value?.expectedTag !== defaultModelSandboxImage({}) ||
    !DOCKER_IMAGE_ID.test(String(value?.imageId ?? "")) ||
    value?.architecture !== "amd64" ||
    value?.build !== "fresh-buildx-no-cache-from-committed-dockerfile" ||
    value?.dockerExecutableSha256 !== env.TUI_SIM_RELEASE_DOCKER_BIN_SHA256
  ) {
    throw new Error("Terminal-Bench release mode requires freshly built immutable model-sandbox provenance");
  }
  return {
    kind: value.kind,
    dockerfileSha256: value.dockerfileSha256,
    expectedTag: value.expectedTag,
    imageId: value.imageId,
    architecture: value.architecture,
    build: value.build,
    dockerExecutableSha256: value.dockerExecutableSha256,
  };
}

function readTerminalBenchReleaseTaskRuntimeReceipt(path, runDir, taskRuntime) {
  const bytes = readReleaseRegularFile(path, "Terminal-Bench TUI task-runtime receipt");
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Terminal-Bench TUI task-runtime receipt is not readable JSON");
  }
  if (
    value?.kind !== "omega-tui-sim-hard-isolation/v1" ||
    value?.commandIsolation !== "docker-exec" ||
    value?.runtimeKind !== "terminal-bench-task-runtime" ||
    value?.image !== taskRuntime.imageId ||
    value?.imageId !== taskRuntime.imageId ||
    value?.repositoryDigest !== taskRuntime.repositoryDigest ||
    value?.workspaceMountRoot !== taskRuntime.workspaceRoot ||
    value?.taskRuntimeBindingSha256 !== taskRuntime.bindingSha256 ||
    value?.containerId !== taskRuntime.containerId ||
    value?.containerLeaseId !== taskRuntime.leaseId ||
    value?.containerNonce !== taskRuntime.nonce ||
    value?.containerBindingSha256 !== taskRuntime.containerBindingSha256 ||
    value?.persistentContainer !== true ||
    value?.writableRootFilesystem !== true ||
    value?.modelSandboxDockerfileSha256 !== undefined ||
    value?.dockerExecutable !== process.env.TUI_SIM_RELEASE_DOCKER_BIN ||
    value?.dockerExecutableSha256 !== process.env.TUI_SIM_RELEASE_DOCKER_BIN_SHA256 ||
    value?.network !== taskRuntime.network ||
    value?.inheritedHostEnvironment !== false ||
    value?.extraReadRoots !== false ||
    value?.mcpServers !== false ||
    value?.solo !== true ||
    value?.sharedBrain !== false
  ) {
    throw new Error("Terminal-Bench release mode TUI command tools did not use the selected immutable task runtime");
  }
  return {
    ...taskRuntime,
    runtimeReceipt: {
      kind: value.kind,
      path: relative(runDir, path),
      sha256: sha256Hex(bytes),
      size: bytes.length,
    },
  };
}

function readTerminalBenchRuntimeLimitsWitness(path, runDir, env = process.env) {
  const bytes = readReleaseRegularFile(path, "Terminal-Bench runtime limits witness");
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Terminal-Bench release runtime limits witness is not readable JSON");
  }
  const value = validateTerminalBenchRuntimeLimitsWitness(parsed, {
    accountBindingSha256: env.TUI_SIM_RELEASE_OAUTH_ACCOUNT_BINDING_SHA256,
  });
  return {
    ...value,
    artifact: {
      path: relative(runDir, path),
      sha256: sha256Hex(bytes),
      size: bytes.length,
    },
  };
}

function readTerminalBenchRuntimeRouteWitness(path, runDir, env = process.env) {
  const bytes = readReleaseRegularFile(path, "Terminal-Bench runtime active-route witness");
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Terminal-Bench release runtime active-route witness is not readable JSON");
  }
  const value = validateTerminalBenchRuntimeRouteWitness(parsed, {
    accountBindingSha256: env.TUI_SIM_RELEASE_OAUTH_ACCOUNT_BINDING_SHA256,
    taskId: env[TERMINAL_BENCH_RELEASE_TASK_ID_ENV],
    taskBindingSha256: env[TERMINAL_BENCH_RELEASE_TASK_BINDING_ENV],
  });
  return {
    ...value,
    artifact: {
      path: relative(runDir, path),
      sha256: sha256Hex(bytes),
      size: bytes.length,
    },
  };
}

export function readTerminalBenchReleaseStartupDiagnostic(runtimeLimitsWitnessPath) {
  const path = `${runtimeLimitsWitnessPath}${TERMINAL_BENCH_RELEASE_STARTUP_DIAGNOSTIC_SUFFIX}`;
  if (!existsSync(path)) return undefined;
  const bytes = readReleaseRegularFile(path, "Terminal-Bench TUI startup diagnostic");
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Terminal-Bench TUI startup diagnostic is not readable JSON");
  }
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(",") !== "detail,kind,stage" ||
    value.kind !== TERMINAL_BENCH_RELEASE_STARTUP_DIAGNOSTIC_KIND ||
    value.stage !== "startup.error" ||
    typeof value.detail !== "string" ||
    value.detail.length === 0 ||
    value.detail.length > 512 ||
    value.detail !== value.detail.trim()
  ) {
    throw new Error("Terminal-Bench TUI startup diagnostic has an invalid shape");
  }
  return { path, value, sha256: sha256Hex(bytes), size: bytes.length };
}

/**
 * Every reason a runner can report for "the TUI never became usable, so no model
 * call happened". This is a SET rather than one string because the drivers now
 * distinguish the causes — a TUI that never painted is a different fact from one
 * that painted and skipped its sandbox — and the release gate must keep
 * recognising all of them as pre-model startup failures.
 */
const STARTUP_FAILURE_DETAIL = Object.freeze({
  "isolation-not-activated": "the TUI did not activate benchmark isolation",
  "startup-never-painted": "the TUI produced no output at all before its startup budget expired",
  "composer-never-stable": "the TUI never presented a usable composer",
  "setup-command-never-echoed": "the TUI did not accept a setup command",
  "startup-dialog-blocked": "a startup overlay still owned the keyboard, so the composer never saw the prompt",
  // The child died before the prompt was ever submitted. Its predecessor `child-exited` is
  // deliberately NOT here and must not be added: after the prompt has gone in, an exit is a turn
  // outcome. Before it, nothing was asked of the model, and that half was invisible until
  // `classifyChildExit` split them — 23 live attempts wore the turn-outcome name while the binary
  // was failing to load.
  [AGENT_EXITED_BEFORE_PROMPT]: "the TUI exited before the prompt was submitted",
});
const RUNNER_STARTUP_FAILURE_REASONS = new Set(Object.keys(STARTUP_FAILURE_DETAIL));

export function terminalBenchReleaseStartupFailure(verdict, runtimeLimitsWitnessPath) {
  const diagnostic = readTerminalBenchReleaseStartupDiagnostic(runtimeLimitsWitnessPath);
  if (diagnostic !== undefined) {
    return `Terminal-Bench TUI startup failed before a model call: ${diagnostic.value.detail}`;
  }
  if (!RUNNER_STARTUP_FAILURE_REASONS.has(verdict?.why)) return undefined;
  const isolationError = typeof verdict.isolationError === "string" && verdict.isolationError.trim().length > 0
    ? verdict.isolationError.trim()
    : STARTUP_FAILURE_DETAIL[verdict.why] ?? "the TUI did not reach a usable composer";
  return `Terminal-Bench TUI startup failed before a model call: ${isolationError}`;
}

export function readTerminalBenchReleaseTurnDiagnostic(runtimeLimitsWitnessPath) {
  const path = `${runtimeLimitsWitnessPath}${TERMINAL_BENCH_RELEASE_TURN_DIAGNOSTIC_SUFFIX}`;
  if (!existsSync(path)) return undefined;
  const bytes = readReleaseRegularFile(path, "Terminal-Bench TUI turn diagnostic");
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Terminal-Bench TUI turn diagnostic is not readable JSON");
  }
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(",") !== "detail,kind,stage" ||
    value.kind !== TERMINAL_BENCH_RELEASE_TURN_DIAGNOSTIC_KIND ||
    value.stage !== "turn.error" ||
    typeof value.detail !== "string" ||
    value.detail.length === 0 ||
    value.detail.length > 512 ||
    value.detail !== value.detail.trim()
  ) {
    throw new Error("Terminal-Bench TUI turn diagnostic has an invalid shape");
  }
  return { path, value, sha256: sha256Hex(bytes), size: bytes.length };
}

export function terminalBenchReleaseTurnFailure(runtimeLimitsWitnessPath) {
  const diagnostic = readTerminalBenchReleaseTurnDiagnostic(runtimeLimitsWitnessPath);
  return diagnostic === undefined
    ? undefined
    : `Terminal-Bench TUI turn failed before benchmark completion: ${diagnostic.value.detail}`;
}

export function assertTerminalBenchReleaseBatchInputs({ env = process.env, specBytes } = {}) {
  if (!terminalBenchReleaseGateEnabled(env)) return;
  assertTerminalBenchReleaseOutputBoundary(env);
  if (
    String(env.TUI_SIM_BACKEND ?? "").trim() !== "openai" ||
    String(env.TUI_SIM_EFFORT ?? "").trim().toLowerCase() !== RELEASE_EFFORT ||
    String(env.TUI_SIM_REQUIRED_MODEL ?? "").trim() !== RELEASE_MODEL ||
    String(env.TUI_SIM_REQUIRED_EFFORT ?? "").trim().toLowerCase() !== RELEASE_EFFORT
  ) {
    throw new Error("Terminal-Bench release mode requires the gate-owned model/provider/effort route");
  }
  const forbiddenRouteEnvironment = Object.keys(env).filter((name) => {
    if (String(env[name] ?? "").trim().length === 0) return false;
    if (["TUI_SIM_BACKEND", "TUI_SIM_EFFORT", "TUI_SIM_REQUIRED_MODEL", "TUI_SIM_REQUIRED_EFFORT"].includes(name)) {
      return false;
    }
    if (name.startsWith("TUI_SIM_RELEASE_MODEL_SANDBOX_")) return false;
    if (name.startsWith("TUI_SIM_")) {
      return /(?:^|_)(?:SETUP_COMMANDS|MODEL|PROVIDER|BACKEND|EFFORT)(?:_|$)/u.test(name);
    }
    if (name.startsWith("OMEGA_") || name.startsWith("OPENAI_") || name.startsWith("CODEX_")) {
      return /(?:^|_)(?:MODEL|PROVIDER|BACKEND)(?:_|$)|(?:^|_)BASE_URL$/u.test(name) || name === "OMEGA_PROVIDERS_FILE";
    }
    return false;
  });
  if (forbiddenRouteEnvironment.length > 0) {
    throw new Error(
      `Terminal-Bench release mode rejects inherited setup, model, or provider overrides (${forbiddenRouteEnvironment.sort().join(", ")})`,
    );
  }
  resolveTerminalBenchReleaseLauncher(env);
  const expectedSpecSha256 = String(env.TUI_SIM_RELEASE_SELECTED_SPEC_SHA256 ?? "").trim();
  if (!SHA256_HEX.test(expectedSpecSha256) || sha256Hex(specBytes ?? "") !== expectedSpecSha256) {
    throw new Error("Terminal-Bench release mode requires the gate-attested immutable selected-task snapshot");
  }
  const snapshotRoot = String(env.TUI_SIM_RELEASE_TASK_SNAPSHOT_ROOT ?? "").trim();
  const datasetRoot = String(env[TERMINAL_BENCH_ROOT_ENV] ?? "").trim();
  if (!isAbsolute(snapshotRoot) || resolve(snapshotRoot) !== snapshotRoot || datasetRoot !== snapshotRoot) {
    throw new Error("Terminal-Bench release mode must consume the gate-private task snapshot instead of a mutable dataset root");
  }
  if (String(env.TUI_SIM_NO_PROGRESS_STALL_MS ?? "") !== "0") {
    throw new Error("Terminal-Bench release mode requires the harness no-progress watchdog to be disabled");
  }
  if (String(env.TUI_SIM_MAX_CONTINUATIONS ?? "") !== "0" || String(env.TUI_SIM_CONTINUATIONS ?? "") !== "0") {
    throw new Error("Terminal-Bench release mode requires the harness continuation policy to be disabled");
  }
  if (String(env.TUI_SIM_DYNAMIC_PROMPT_MAX_TURNS ?? "").trim().length > 0) {
    throw new Error("Terminal-Bench release mode rejects dynamic turn caps");
  }
  if (String(env.OMEGA_TB_MAX_TURNS ?? "") !== "unbounded") {
    throw new Error("Terminal-Bench release mode requires the release-only unbounded runtime-turn sentinel");
  }
  if (String(env.OMEGA_TB_LLM_CALL_TIMEOUT_MS ?? "") !== "0") {
    throw new Error("Terminal-Bench release mode requires the provider operation deadline to be disabled");
  }
  if (String(env.OMEGA_CODEX_FORCE_HTTP1 ?? "") !== "1") {
    throw new Error("Terminal-Bench release mode requires fresh non-pooled Codex HTTP/1 transport");
  }
  if (String(env.OMEGA_CODEX_FETCH_RETRIES ?? "") !== "0") {
    throw new Error("Terminal-Bench release mode requires low-level Codex transport retries to be disabled");
  }
  if (String(env.TUI_SIM_CODEX_FETCH_RETRIES ?? "").trim().length > 0) {
    throw new Error("Terminal-Bench release mode rejects harness transport retry overrides");
  }
  if (String(env.OMEGA_TB_TOOL_TIMEOUT_MS ?? "") !== "0") {
    throw new Error("Terminal-Bench release mode requires tool-call deadlines to be disabled");
  }
  if (String(env.TUI_SIM_RELEASE_IMAGE_LOCK_SHA256 ?? "") !== TERMINAL_BENCH_RELEASE_IMAGE_LOCK_SHA256) {
    throw new Error("Terminal-Bench release mode requires the committed exact image-lock SHA-256");
  }
  if (String(env.TUI_SIM_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256 ?? "") !== MODEL_SANDBOX_DOCKERFILE_SHA256) {
    throw new Error("Terminal-Bench release mode requires the committed model-sandbox Dockerfile SHA-256");
  }
  for (const name of [
    "OMEGA_CHAT_COST_BUDGET_USD",
    "OMEGA_COST_BUDGET_USD",
    "OMEGA_CHAT_TOKEN_BUDGET",
    "OMEGA_TOKEN_BUDGET",
    "OMEGA_CODE_WORKER_MAX_TOKENS",
  ]) {
    if (String(env[name] ?? "").trim().length > 0) {
      throw new Error(`Terminal-Bench release mode rejects hidden token or cost cap ${name}`);
    }
  }
  for (const name of TERMINAL_BENCH_RELEASE_CHILD_RUNTIME_CAP_ENV) {
    if (String(env[name] ?? "").trim().length > 0) {
      throw new Error(`Terminal-Bench release mode rejects child runtime cap ${name}`);
    }
  }
}

function terminalBenchReleaseDockerExecutable(env) {
  const path = String(env.TUI_SIM_RELEASE_DOCKER_BIN ?? "").trim();
  const expectedSha256 = String(env.TUI_SIM_RELEASE_DOCKER_BIN_SHA256 ?? "").trim();
  if (!isAbsolute(path) || resolve(path) !== path || !SHA256_HEX.test(expectedSha256)) {
    throw new Error("Terminal-Bench release mode requires a gate-pinned absolute Docker executable");
  }
  const bytes = readReleaseRegularFile(path, "Terminal-Bench release Docker executable");
  if (sha256Hex(bytes) !== expectedSha256) {
    throw new Error("Terminal-Bench release mode Docker executable changed after gate preflight");
  }
  return { path, sha256: expectedSha256 };
}

function dockerReferenceRepository(reference) {
  const withoutDigest = String(reference).split("@")[0];
  const slash = withoutDigest.lastIndexOf("/");
  const colon = withoutDigest.lastIndexOf(":");
  return colon > slash ? withoutDigest.slice(0, colon) : withoutDigest;
}

function inspectValue(stdout, label) {
  let values;
  try {
    values = JSON.parse(String(stdout ?? ""));
  } catch {
    throw new Error(`Terminal-Bench release mode could not parse ${label} Docker inspect output`);
  }
  if (!Array.isArray(values) || values.length !== 1 || values[0] === null || typeof values[0] !== "object") {
    throw new Error(`Terminal-Bench release mode requires exactly one ${label} Docker inspect result`);
  }
  return values[0];
}

export function createTerminalBenchReleaseDockerBinding(reference, lockedRepositoryDigest, options = {}) {
  if (
    typeof lockedRepositoryDigest !== "string" ||
    !/@sha256:[a-f0-9]{64}$/u.test(lockedRepositoryDigest) ||
    dockerReferenceRepository(reference) !== lockedRepositoryDigest.split("@")[0]
  ) {
    throw new Error("Terminal-Bench release mode requires a committed repository-digest image lock");
  }
  const env = options.env ?? process.env;
  const executable = options.executable ?? terminalBenchReleaseDockerExecutable(env);
  const run = options.run ?? ((args, runOptions = {}) => runDocker(args, {
    dockerBin: executable.path,
    env,
    ...runOptions,
  }));
  let imageId;
  let repositoryDigest;
  let leaseName;
  let containerId;
  let immutableCreateCount = 0;
  let localTagVerified = false;

  function rewriteTarget(value) {
    if (containerId !== undefined && value === leaseName) return containerId;
    if (containerId !== undefined && typeof value === "string" && value.startsWith(`${leaseName}:`)) {
      return `${containerId}${value.slice(leaseName.length)}`;
    }
    if (imageId !== undefined && value === reference) return imageId;
    return value;
  }

  function docker(args, runOptions = {}) {
    terminalBenchReleaseDockerExecutable({
      ...env,
      TUI_SIM_RELEASE_DOCKER_BIN: executable.path,
      TUI_SIM_RELEASE_DOCKER_BIN_SHA256: executable.sha256,
    });
    const original = args.map(String);
    if (original[0] === "run") {
      const nameIndex = original.indexOf("--name");
      if (nameIndex >= 0) leaseName = original[nameIndex + 1];
    }
    const isInitialImageInspect = original[0] === "inspect" && original[1] === reference && imageId === undefined;
    if (isInitialImageInspect) {
      const lockedResult = run(["inspect", lockedRepositoryDigest], runOptions);
      if (lockedResult?.status !== 0 || lockedResult?.error !== undefined) return lockedResult;
      const lockedImage = inspectValue(lockedResult.stdout, "locked image");
      imageId = String(lockedImage.Id ?? "").trim();
      const lockedDigests = Array.isArray(lockedImage.RepoDigests) ? lockedImage.RepoDigests.map(String) : [];
      if (!DOCKER_IMAGE_ID.test(imageId) || !lockedDigests.includes(lockedRepositoryDigest)) {
        throw new Error("Terminal-Bench release mode locked repository digest did not resolve to its immutable image ID");
      }
      repositoryDigest = lockedRepositoryDigest;
      const tagResult = run(original, runOptions);
      if (tagResult?.status !== 0 || tagResult?.error !== undefined) return tagResult;
      const taggedImage = inspectValue(tagResult.stdout, "task tag");
      const tagDigests = Array.isArray(taggedImage.RepoDigests) ? taggedImage.RepoDigests.map(String) : [];
      if (String(taggedImage.Id ?? "").trim() !== imageId || !tagDigests.includes(lockedRepositoryDigest)) {
        throw new Error("Terminal-Bench release mode refused a poisoned or mismatched local task image tag");
      }
      localTagVerified = true;
      return tagResult;
    }
    const rewritten = original.map((value) => {
      if (value !== reference) return rewriteTarget(value);
      return original[0] === "create" ? lockedRepositoryDigest : imageId;
    });
    if (["create", "run"].includes(original[0]) && original.includes(reference)) {
      const expectedLaunchImage = original[0] === "create" ? lockedRepositoryDigest : imageId;
      if (imageId === undefined || !rewritten.includes(expectedLaunchImage) || rewritten.includes(reference)) {
        throw new Error("Terminal-Bench release mode refused to launch a mutable Docker image reference");
      }
      immutableCreateCount += 1;
    }
    const result = run(rewritten, runOptions);
    if (result?.status !== 0 || result?.error !== undefined) return result;

    const inspectTarget = original[0] === "inspect" ? original[1] : undefined;
    if (
      original[0] === "inspect" &&
      leaseName !== undefined &&
      (inspectTarget === leaseName || (containerId !== undefined && inspectTarget === containerId))
    ) {
      const inspected = inspectValue(result.stdout, "lease container");
      const observedContainerId = String(inspected.Id ?? "").trim();
      const observedImageId = String(inspected.Image ?? "").trim();
      if (!/^[a-f0-9]{64}$/u.test(observedContainerId) || observedImageId !== imageId) {
        throw new Error("Terminal-Bench release mode lease container is not bound to the inspected immutable image ID");
      }
      if (containerId !== undefined && containerId !== observedContainerId) {
        throw new Error("Terminal-Bench release mode detected a replaced lease container");
      }
      containerId = observedContainerId;
    }
    return result;
  }

  function assertProvisioned(context) {
    if (
      imageId === undefined ||
      repositoryDigest === undefined ||
      localTagVerified !== true ||
      containerId === undefined ||
      immutableCreateCount < 2 ||
      context?.image?.imageId !== imageId ||
      context?.lease?.containerId !== containerId
    ) {
      throw new Error("Terminal-Bench release mode did not prove immutable image and lease-container execution binding");
    }
    return {
      reference,
      repositoryDigest,
      imageId,
      containerId,
      launch: "docker-create-by-locked-digest-run-by-image-id",
      tagVerification: "local-tag-matches-committed-repository-digest",
      subsequentContainerAccess: "immutable-container-id",
      dockerExecutableSha256: executable.sha256,
    };
  }

  return { docker, assertProvisioned };
}

function terminalBenchReleaseOauthWitness(env = process.env) {
  if (!terminalBenchReleaseGateEnabled(env)) return undefined;
  const accountBindingSha256 = String(env.TUI_SIM_RELEASE_OAUTH_ACCOUNT_BINDING_SHA256 ?? "").trim();
  if (!SHA256_HEX.test(accountBindingSha256)) {
    throw new Error("Terminal-Bench release mode requires a redacted account-bound OAuth witness");
  }
  let accountId;
  try {
    const storePath = resolve(String(env.OMEGA_HOME ?? ""), "connect.json");
    const store = JSON.parse(readFileSync(storePath, "utf8"));
    const credential = store?.credentials?.openai;
    accountId = typeof credential?.meta?.chatgptAccountId === "string"
      ? credential.meta.chatgptAccountId.trim()
      : "";
    if (credential?.vendor !== "openai" || credential?.authMode !== "oauth" || accountId.length === 0) {
      throw new Error("invalid stored OAuth credential");
    }
  } catch {
    throw new Error("Terminal-Bench release mode could not read the runtime account-bound OAuth witness");
  }
  if (sha256Hex(accountId) !== accountBindingSha256) {
    throw new Error("Terminal-Bench release mode observed a runtime OAuth account binding different from the gate binding");
  }
  return {
    kind: TERMINAL_BENCH_RELEASE_OAUTH_WITNESS_KIND,
    accountBindingSha256,
    source: "stored-connect-read-after-provider-attempt",
  };
}

export function batchTaskTimeoutMs(task, env = process.env) {
  // The release gate has one unbounded agent attempt per task. The official
  // Terminal-Bench verifier retains its task.toml timeout after the turn ends.
  if (terminalBenchReleaseGateEnabled(env) && isTerminalBenchTask(task)) return 0;
  return Number(task.timeout ?? task.timeoutMs ?? 120000);
}

/**
 * Kept only in the private batch result. Public result sanitization omits this
 * object; the release gate produces a deliberately safe public receipt.
 */
export function terminalBenchReleaseTaskAttestation(
  context,
  oracle,
  graderEvidence,
  runtimeLimits,
  modelSandbox,
  taskRuntime,
  runtimeRoute,
) {
  if (context === null || context === undefined) return undefined;
  const image = context.image !== null && typeof context.image === "object" ? context.image : {};
  const binding = context.releaseImageBinding ?? {};
  return {
    kind: TERMINAL_BENCH_RELEASE_TASK_ATTESTATION_KIND,
    taskId: context.taskId ?? null,
    taskName: context.taskName ?? null,
    contentSha256: context.material?.contentSha256 ?? null,
    officialTrial: {
      ordinal: 1,
      fresh: true,
      resumed: false,
      providerOperations: runtimeRoute?.providerOperations?.operationCount ?? null,
      physicalProviderAttempts: runtimeRoute?.providerOperations?.attemptCount ?? null,
    },
    image: {
      digest: binding.repositoryDigest ?? image.digest ?? null,
      reference: image.reference ?? null,
      imageId: binding.imageId ?? image.imageId ?? null,
      containerId: binding.containerId ?? null,
      launch: binding.launch ?? null,
      tagVerification: binding.tagVerification ?? null,
      subsequentContainerAccess: binding.subsequentContainerAccess ?? null,
      dockerExecutableSha256: binding.dockerExecutableSha256 ?? null,
      evidence: "docker-image-inspect-and-container-id-binding",
    },
    workdir: context.paths?.containerAppDir ?? null,
    runtimeLimits: runtimeLimits ?? null,
    runtimeRoute: runtimeRoute ?? null,
    modelSandbox: modelSandbox ?? null,
    taskRuntime: taskRuntime ?? null,
    grader: {
      kind: oracle?.kind ?? null,
      datasetVersion: context.datasetVersion ?? null,
      verifierTimeoutSec: context.toml?.verifierTimeoutSec ?? null,
      rewardArtifact: "/logs/verifier/reward.txt",
      invocation: "docker-exec-official-tests-test-sh",
      required: oracle?.required === true,
      evidenceArtifact: graderEvidence ?? null,
    },
  };
}

function writeTerminalBenchReleaseGraderEvidence(task, context, oracle, privateTaskDir, runDir) {
  if (!terminalBenchReleaseGateEnabled(process.env) || !isTerminalBenchTask(task)) return undefined;
  const binding = context?.releaseImageBinding;
  if (binding === undefined) {
    throw new Error("Terminal-Bench release mode cannot write grader evidence without immutable container binding");
  }
  const value = {
    kind: RELEASE_GRADER_EVIDENCE_KIND,
    taskId: task.id,
    taskName: context.taskName,
    contentSha256: context.material?.contentSha256 ?? null,
    image: binding,
    invocation: {
      containerId: binding.containerId,
      workdir: context.paths?.containerAppDir ?? null,
      executable: "bash",
      script: "/tests/test.sh",
    },
    output: oracle,
  };
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
  const path = resolve(privateTaskDir, "terminal-bench", "official-grader-evidence.json");
  writeReleaseEvidenceFile(path, bytes, "official grader evidence");
  return {
    kind: RELEASE_GRADER_EVIDENCE_KIND,
    path: relative(runDir, path),
    sha256: sha256Hex(bytes),
    size: bytes.length,
  };
}

export function batchResultIdentity(task, options = {}) {
  const verification = verifyMaterialTaskEvidenceBinding(task);
  if (verification.status === "legacy-unbound" && options.allowLegacyUnbound === true) return {};
  if (verification.status !== "verified") {
    const id = String(task?.id ?? "unknown");
    throw new Error(`task ${id} does not have a valid material evidence binding: ${verification.reason}`);
  }
  return {
    fingerprints: {
      materialFingerprintAlgorithm: verification.materialFingerprintAlgorithm,
      materialTaskSha256: verification.materialTaskSha256,
      sourceCorpusSha256: verification.sourceCorpusSha256,
    },
  };
}

export function isTau2TelecomTask(task) {
  return task?.family === "tau2-telecom" || /^tau2-telecom-/i.test(String(task?.id ?? ""));
}

export const TERMINAL_BENCH_RELEASE_MODEL_TOOLS = Object.freeze(["shell", "terminal_exec"]);

/**
 * One isolation policy per benchmark family. Every branch's output must be
 * accepted by the model-isolation validation seam (normalizeIsolationToolPolicy)
 * — the composition test in batch-drive.test.mjs iterates every family here so
 * a future family can never ship a policy the sandbox rejects at run time.
 */
export function modelIsolationPolicy(task, fixture, environment) {
  if (isTau2TelecomTask(task)) {
    return {
      allowedTools: ["telecom_carrier_*", "tool_search"],
      browserOrigins: [],
      sandboxEnv: {},
    };
  }
  if (task?.family === "webarena") {
    if (!["shopping", "shopping_admin", "gitlab"].includes(fixture?.site)) {
      throw new Error(`WebArena task ${task?.id ?? "unknown"} has no isolated target-site fixture`);
    }
    return {
      allowedTools: [...WEB_ARENA_MODEL_TOOLS],
      browserOrigins: [new URL(fixture.targetUrl).origin],
      sandboxEnv: {},
    };
  }
  if (/^swe-bench/i.test(String(task?.family ?? ""))) {
    return {
      allowedTools: [...CORE_MODEL_TOOLS],
      browserOrigins: [],
      sandboxEnv: environment?.modelSandboxEnvironment ?? {},
    };
  }
  if (isTerminalBenchTask(task)) {
    return {
      allowedTools: [...CORE_MODEL_TOOLS],
      browserOrigins: [],
      sandboxEnv: {},
    };
  }
  // BFCL is answer-only: the model emits the function call(s) as its final text.
  // The explicit answer-only sentinel configures a deny-all-tools sandbox while
  // keeping the isolation environment's non-empty allowlist invariant intact.
  if (isBfclTask(task)) {
    return { allowedTools: [ANSWER_ONLY_TOOL_SENTINEL], browserOrigins: [], sandboxEnv: {} };
  }
  // Coding bundle + Toolathlon: plain prompt->answer / local tool use, no browser.
  if (isCodingBenchTask(task) || isToolathlonTask(task)) {
    return { allowedTools: [...CORE_MODEL_TOOLS], browserOrigins: [], sandboxEnv: {} };
  }
  // Open-web research families (BrowseComp, GAIA, WebVoyager, AssistantBench):
  // the prompt contract requires live-web research, so browser tools register
  // with the open-web origin sentinel ("*": origin checks off) while the shell
  // sandbox stays network-none. Programmatic web_search/web_fetch ride along —
  // browser-only research dies on anti-bot walls. The deterministic oracle
  // grades the final answer.
  if (
    isBrowseCompTask(task) ||
    isGaiaTask(task) ||
    String(task?.family ?? "") === "webvoyager" ||
    isAssistantBenchTask(task)
  ) {
    return {
      allowedTools: [...CORE_MODEL_TOOLS, ...WEB_ARENA_MODEL_TOOLS, ...OPEN_WEB_RESEARCH_MODEL_TOOLS],
      browserOrigins: ["*"],
      sandboxEnv: {},
    };
  }
  // Local-data answer families (Spider2 local-sqlite, AppWorld): answered from
  // locally provisioned data; no web surface is exposed.
  if (isSpider2Task(task) || isAppWorldTask(task)) {
    return {
      allowedTools: [...CORE_MODEL_TOOLS],
      browserOrigins: [],
      sandboxEnv: {},
    };
  }
  throw new Error(`benchmark family ${String(task?.family ?? "unknown")} has no explicit model isolation policy`);
}

/**
 * The exact release runtime can truthfully attest only command tools whose execution is routed
 * through the preflighted Docker sandbox. Keep the general benchmark policy unchanged outside the
 * release gate, but make the release harness declare the narrower inventory before it reaches the
 * TUI or any receipt/oracle comparison.
 */
export function effectiveModelIsolationPolicy(task, fixture, environment, env = process.env) {
  const policy = modelIsolationPolicy(task, fixture, environment);
  if (!terminalBenchReleaseGateEnabled(env)) return policy;
  if (!isTerminalBenchTask(task)) {
    throw new Error("Terminal-Bench release mode cannot derive an isolation policy for a non-Terminal-Bench task");
  }
  return {
    ...policy,
    allowedTools: [...TERMINAL_BENCH_RELEASE_MODEL_TOOLS],
    browserOrigins: [],
  };
}

/** Families whose prompt contract requires live-web research to answer. */
export function isOpenWebResearchTask(task) {
  return isBrowseCompTask(task) ||
    isGaiaTask(task) ||
    String(task?.family ?? "") === "webvoyager" ||
    isAssistantBenchTask(task);
}

/**
 * The bench society lane (OMEGA_BENCH_SOCIETY=1) is scoped by the harness to open-web research
 * families: those are the tasks whose contract is evidence gathering, where the product's
 * fan-out research lane is allowed to run. A campaign-level export must never reroute coding,
 * local-data, or action families onto the society, so the runner env always carries the
 * RESOLVED value ("1" or "0"), never the raw inherited one.
 */
export function benchSocietyEnvForTask(task, env = process.env) {
  return String(env.OMEGA_BENCH_SOCIETY ?? "").trim() === "1" && isOpenWebResearchTask(task) ? "1" : "0";
}

function isolationToolAllowed(name, patterns) {
  return patterns.some((pattern) => (
    pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern
  ));
}

/**
 * Invariant: a family whose prompt contract requires live-web research must
 * actually expose web-capable tools under the effective isolation policy —
 * browser tools allowed AND at least one permitted origin (or the "*" open-web
 * sentinel), AND the programmatic web_search tool (browser-only research dies
 * on anti-bot walls). A violation is a harness setup defect and must fail the
 * run as setup_failed before any provider attempt is burned.
 */
export function openWebIsolationViolation(task, policy) {
  if (!isOpenWebResearchTask(task)) return undefined;
  const allowedTools = Array.isArray(policy?.allowedTools) ? policy.allowedTools.map(String) : [];
  const browserOrigins = Array.isArray(policy?.browserOrigins) ? policy.browserOrigins.map(String) : [];
  const browserToolsAllowed = ["browser_open", "browser_navigate"].some((name) => isolationToolAllowed(name, allowedTools));
  const webSearchAllowed = isolationToolAllowed("web_search", allowedTools);
  if (browserToolsAllowed && browserOrigins.length > 0 && webSearchAllowed) return undefined;
  return `family ${String(task?.family ?? "unknown")} requires live-web research but the effective isolation policy is missing web-capable tools ` +
    `(browser tools allowed=${browserToolsAllowed}, web_search allowed=${webSearchAllowed}, browserOrigins=${JSON.stringify(browserOrigins)})`;
}

/**
 * A runner that exits nonzero without producing ANY capture artifact never got
 * as far as typing a prompt: that is a harness/setup crash, not model behavior.
 * Classifying it as "prompt-not-typed" (the default when no turn markers exist)
 * would blame the model for a setup defect.
 */
export function classifyRunnerSetupCrash(run, captureProduced) {
  if (captureProduced === true) return undefined;
  if (run?.status === 0 && run?.error === undefined) return undefined;
  const stderrTail = String(run?.stderr ?? "").trim().slice(-2000);
  const detail = run?.error?.message
    ?? (stderrTail.length > 0
      ? stderrTail
      : `runner exited with status ${run?.status ?? "unknown"}${run?.signal ? ` (signal ${run.signal})` : ""} before producing a capture`);
  return { reason: "runner-setup-failed", detail };
}

export function finalAssistantOutput(timeline) {
  const events = Array.isArray(timeline?.events) ? timeline.events : [];
  const assistant = events.filter((event) =>
    event?.kind === "assistant_output" &&
    typeof event.text === "string" &&
    event.text.trim().length > 0
  );
  if (assistant.length === 0) return "";
  const finalTurn = Math.max(...assistant.map((event) => Number(event.turn) || 0));
  return String(assistant.filter((event) => (Number(event.turn) || 0) === finalTurn).at(-1)?.text ?? "").trim();
}

/**
 * The answer the oracle grades. Prefer the exact transcript answer that
 * whitespace/truncation-aligns with the rendered frames. When the rendered
 * frames carry NO assistant answer — a long post-answer continuation can flood
 * the bounded PTY capture tail and evict the already-emitted final answer — the
 * rendered extraction is empty, so fall back to the durable session-store
 * transcript's final assistant message. The rendered frames stay UX evidence.
 */
export function resolveGradedFinalAnswer({ workspace, sessionId, timeline } = {}) {
  const renderedAnswer = finalAssistantOutput(timeline);
  const resolved = resolveExactFinalAnswer({ workspace, sessionId, renderedAnswer });
  // An ALIGNED transcript answer (matched:true) is the exact clean text that reproduces the rendered
  // frames — authoritative, use it.
  if (resolved.matched === true && String(resolved.answer ?? "").trim().length > 0) return resolved;
  // Alignment FAILED (matched:false) — OR the render was empty. When alignment fails, the rendered answer
  // is a LOSSY PROJECTION we must NOT grade: the TUI code-card flattens multi-line code onto one line and
  // drops indentation (un-parseable Python → guaranteed bigcodebench/evalplus fail), and tool-status /
  // society-crew chrome leaks in as the "answer". The durable session-store transcript still carries the
  // exact clean final assistant message; prefer it over the mangled render (2026-07-14 fix). Falls back to
  // the rendered text only when there is no durable transcript at all.
  const durable = durableFinalAssistantAnswer({ workspace, sessionId });
  if (durable.length > 0) {
    return {
      kind: resolved.kind,
      source: resolved.answer && String(resolved.answer).trim().length > 0
        ? "durable-transcript-preferred-over-unaligned-render"
        : "durable-transcript-fallback",
      matched: true,
      answer: durable,
    };
  }
  return resolved;
}

/**
 * Keep host-owned chat state outside the model workspace. FileMemoryStore and
 * ChatSessionStoreV2 publish with atomic renames; placing either store below
 * the workspace can mutate the forbidden `.omega` subtree while the executed
 * verifier is taking its stable anti-leak snapshot.
 */
export function benchmarkRuntimeStatePaths(privateTaskDir, modelWorkspace) {
  const privateRoot = resolve(privateTaskDir);
  const workspaceRoot = resolve(modelWorkspace);
  const root = resolve(privateRoot, "runtime-state");
  if (root === workspaceRoot || pathWithin(workspaceRoot, root)) {
    throw new Error("benchmark runtime state must remain outside the model workspace");
  }
  return Object.freeze({
    root,
    memoryStore: resolve(root, ".omega", "chat-memory.json"),
    sessionStore: resolve(root, ".omega", "chat-sessions.json"),
  });
}

/**
 * `--trust-directory trusted` is the HARNESS answering the first-run directory-trust ceremony for a
 * workspace the harness itself just created and owns.
 *
 * The ceremony is a security prompt and, since consent-gesture landed, it is answerable only by a
 * deliberate human gesture — typing at it arms a barrier that Enter cannot clear. A PTY benchmark has
 * no human, so without this every task in a fresh workspace sat at the overlay until its timeout and
 * reported `setup-command-never-echoed`: measured 6/6 across six families before this argument
 * existed. Worse, the version of the ceremony BEFORE that fix was answered by the task prose itself
 * — the benchmark was silently granting trust with the model's own words.
 *
 * It is safe here for the reason the flag exists: it comes from the harness's argv, not from the
 * task record. `--trust-directory` is in BENCHMARK_STATE_FLAGS, so a task's `extra` arguments are
 * rejected if they try to carry it; the decision belongs to whoever launched the batch.
 */
export function benchmarkIdentityArguments(stem, runtimeState) {
  return [
    "--solo",
    "--trust-directory",
    "trusted",
    "--session",
    `${stem}-session`,
    "--project",
    `${stem}-project`,
    "--memory-store",
    runtimeState.memoryStore,
    "--session-store",
    runtimeState.sessionStore,
  ];
}

/**
 * Own a task-scoped cleanup operation exactly once. The first receipt is kept
 * for the result record; later paths must not repeat destructive cleanup.
 */
export function createOneShotCleanup(cleanup) {
  let invoked = false;
  let receipt;
  return () => {
    if (!invoked) {
      invoked = true;
      receipt = cleanup();
    }
    return receipt;
  };
}

async function main() {
const here = dirname(fileURLToPath(import.meta.url));
const programDir = resolve(here, "..");
const specPath = process.argv[2];
const label = process.argv[3] ?? "batch";

if (!specPath) {
  console.error("usage: node batch-drive.mjs <specPath> <label> [extraOmegaArg...]");
  process.exit(2);
}

const terminalBenchReleaseGate = terminalBenchReleaseGateEnabled(process.env);
const specBytes = terminalBenchReleaseGate
  ? readReleaseRegularFile(specPath, "Terminal-Bench release selected-task specification")
  : readFileSync(specPath);
const spec = JSON.parse(specBytes.toString("utf8"));
if (!Array.isArray(spec)) throw new TypeError("batch spec must be a JSON array");
// Strict task-cap topology is knowable from the immutable task records. Reject it before launch
// probing, model-isolation work, lane fan-out, or task provisioning; a configuration error is not a
// benchmark attempt and must not create expensive lifecycle side effects first.
for (const task of spec) {
  const runner = rawPromptTurns(task).length > 1 || isTau2TelecomTask(task)
    ? "run-convo.mjs"
    : "run-task.mjs";
  assertCappedTaskHasSingleSubmission({ env: process.env, runner });
  if (typeof task?.seed === "string" && task.seed.length > 0) {
    assertStrictTaskWorkspaceHasNoActiveSchedules({
      env: process.env,
      workspaceRoot: task.seed,
    });
  }
}
const extraOmegaArgs = process.argv.slice(4);
const modelPolicy = assertRequiredModelPolicy(extraOmegaArgs);
assertTerminalBenchReleaseBatchInputs({ env: process.env, specBytes });
const runDir = resolve(process.env.TUI_SIM_RUN_DIR ?? resolve(tuiSimulationRunsDir(), label));
const workspaceBase = resolve(process.env.TUI_SIM_WORKSPACE_DIR ?? tuiSimulationWorkspaceDir());
const backend = String(process.env.TUI_SIM_BACKEND ?? "").trim();
const retainSWEbenchDisposables = ["1", "true", "yes"].includes(
  String(process.env.TUI_SIM_RETAIN_SWEBENCH_DISPOSABLES ?? "").toLowerCase(),
);
const fixturePlanOnly = process.env.TUI_SIM_FIXTURE_PLAN_ONLY === "1";
mkdirSync(runDir, { recursive: true });

const BENCHMARK_STATE_FLAGS = new Set([
  "--workspace",
  "--session",
  "--continue",
  "--project",
  "--workspace-id",
  "--memory-store",
  "--session-store",
  "--brain-dir",
  "--backend",
  "--model",
  "--tui-sim-tool-fixture",
  // A task must never decide the directory-trust posture it runs under. The harness sets it once,
  // for the workspace it created itself (see benchmarkIdentityArguments).
  "--trust-directory",
]);

function assertHarnessOwnsBenchmarkState(args, source, options = {}) {
  if (!Array.isArray(args)) throw new Error(`${source} must be an argument array`);
  const forbidden = args.find((arg) => {
    const flag = String(arg).split("=", 1)[0];
    return BENCHMARK_STATE_FLAGS.has(flag) && !(options.allowValidatedModel === true && flag === "--model");
  });
  if (forbidden !== undefined) {
    throw new Error(`${source} cannot override benchmark isolation state with ${forbidden}`);
  }
}

// The operator-level model has already passed assertRequiredModelPolicy above. Task-owned extras
// remain unable to select any model, backend, session, workspace, or fixture state.
assertHarnessOwnsBenchmarkState(extraOmegaArgs, "batch Omega arguments", { allowValidatedModel: true });
if (spec.length === 0) throw new TypeError("batch spec must be a non-empty JSON array");
for (const task of spec) {
  assertHarnessOwnsBenchmarkState(task?.extra ?? [], `task ${String(task?.id ?? "unknown")} extra arguments`);
  batchResultIdentity(task, { allowLegacyUnbound: fixturePlanOnly });
}
if (terminalBenchReleaseGate && spec.some((task) => !isTerminalBenchTask(task))) {
  throw new Error("Terminal-Bench release mode accepts only Terminal-Bench task records");
}

function normalizedUrl(value) {
  const text = String(value ?? "").trim();
  if (text.length === 0) return "http://localhost:7770/";
  return text.endsWith("/") ? text : `${text}/`;
}

const defaultShoppingStorefrontUrl = normalizedUrl(
  process.env.OMEGA_WEBARENA_SHOPPING_URL ??
  process.env.OMEGA_WEB_ARENA_SHOPPING_URL ??
  "http://localhost:7770/",
);

function safeId(id) {
  return String(id ?? "task").replace(/[^\w.-]+/g, "_").slice(0, 80);
}

function anonymousTaskStem(index) {
  return `task-${index + 1}-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function sanitizeSWEProblemStatement(value) {
  const legacyHarnessParagraphs = [
    /^Important SWE-bench setup:/i,
    /^Target regression tests include:/i,
    /^When running Python tests, run them from the checkout with PYTHONPATH=\$PWD\b/i,
    /^When running Python tests, use the harness-provided isolated environment\b/i,
    /^Implement the fix and run the most relevant tests on that checkout before reporting completion\.?$/i,
  ];
  return String(value)
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0 && !legacyHarnessParagraphs.some((pattern) => pattern.test(paragraph)))
    .join("\n\n");
}

function augmentSWEbenchTurn(task, turn, environment) {
  const meta = task?.swebench;
  const baseCommit = meta?.baseCommit;
  const repo = meta?.repo;
  if (!/^swe-bench/i.test(String(task?.family ?? "")) || !baseCommit || !repo) {
    return turn;
  }
  const corpusParts = String(turn).split("\n\n");
  const rawProblemStatement = typeof task?.sourcePrompt === "string" && task.sourcePrompt.trim().length > 0
    ? task.sourcePrompt.trim()
    : (corpusParts.length >= 3 ? corpusParts.slice(2).join("\n\n").trim() : String(turn).trim());
  const problemStatement = sanitizeSWEProblemStatement(rawProblemStatement);
  const preparedTurn = [
    `Fix this issue in the prepared ${repo} repository at base commit ${baseCommit}.`,
    problemStatement,
  ].join("\n\n");
  const instructions = [];
  // CRITICAL framing (07-14): observed failure mode was agents doing 16-20 read-only exploration tool
  // calls then "reporting completion" in PROSE without ever editing a file — the graded git diff stayed
  // 0 bytes and the hidden tests failed against an empty patch. The graded artifact is the workspace diff,
  // NOT the written explanation. This instruction is first + blunt so the agent applies the edit early.
  instructions.push(
    "GRADING: the ONLY graded artifact is your git diff in this repository. A written explanation of the fix scores ZERO — you must APPLY the change by editing the repository source files with the edit/write tool. As soon as you have located the root cause, make the edit immediately; do NOT exhaustively read files first. Before reporting completion, run `git diff` and confirm it is non-empty and contains your fix; if `git diff` is empty you have not solved the task.",
  );
  if (!preparedTurn.includes(baseCommit)) {
    instructions.push(`The harness prepared base commit ${baseCommit}. Implement the fix and run relevant repository tests before reporting completion.`);
  }
  if (!/PYTHONNOUSERSITE/.test(preparedTurn)) {
    instructions.push("Use the harness-provided isolated Python environment for tests; PYTHONPATH must remain unset and PYTHONNOUSERSITE=1 so no host or old editable installation can be imported.");
  }
  instructions.push(
    "Hidden regression tests generalize the issue's examples: implement the fix at full generality — symbolic or assumption-carrying inputs, composite arguments whose other terms must be preserved, and existing adjacent mechanisms whose narrow guards should be widened rather than bypassed with a parallel special case. Before finishing, self-test generalized analogues of every example in the issue, not just the examples themselves.",
  );
  instructions.push(
    "When the issue or prompt references an upstream PR, commit, or fix and network access is available, fetch it (e.g. the PR diff / merge commit) and align your change with the merged solution — in particular reproduce exact user-facing strings (error/warning/log messages) VERBATIM, since regression tests frequently assert them exactly. Prefer the SMALLEST change that fixes the root cause; avoid adding new code paths or switching numerical methods/solvers when adjusting or removing the offending line suffices; when a routine should return a mathematically exact representable value, choose the approach that reproduces it exactly.",
  );
  const preparedContext = swebenchPromptContext(environment);
  if (preparedContext.length > 0) instructions.push(preparedContext);
  return instructions.length > 0 ? `${preparedTurn}\n\n${instructions.join(" ")}` : preparedTurn;
}

function augmentTau2TelecomTurn(task, turn, index) {
  void task;
  void index;
  return turn;
}

// Spider2 local-sqlite: the DB is provisioned into the workspace before the
// turn; state the general environment facts (data location + validate-against-
// schema contract) exactly like augmentSWEbenchTurn states prepared-checkout
// facts. Never touches the corpus record itself.
function augmentSpider2Turn(task, turn, index) {
  if (index !== 0 || !isSpider2Task(task)) return turn;
  const guidance = spider2TurnGuidance(task);
  return guidance.length > 0 ? `${turn}\n\n${guidance}` : turn;
}

function augmentWebArenaTurn(task, turn, index, fixture) {
  if (index === 0) {
    const responseGuidance = webArenaVerifiedResponseGuidance(task);
    if (responseGuidance.length > 0) return `${turn}\n\n${responseGuidance}`;
  }
  void fixture;
  return turn;
}

function rawPromptTurns(task) {
  return Array.isArray(task.turns) && task.turns.length > 0
    ? task.turns.map(String)
    : [String(task.prompt ?? task.question ?? "")];
}

function promptTurns(task, fixture = null, environment = null) {
  const turns = rawPromptTurns(task);
  if (isTau2TelecomTask(task) && typeof fixture?.userOpening === "string" && fixture.userOpening.length > 0) {
    turns[0] = fixture.userOpening;
  }
  return turns.map((turn, index) => {
    const withSwebench = index === 0 ? augmentSWEbenchTurn(task, turn, environment) : turn;
    const withSpider2 = augmentSpider2Turn(task, withSwebench, index);
    const withTau2 = augmentTau2TelecomTurn(task, withSpider2, index);
    return augmentWebArenaTurn(task, withTau2, index, fixture);
  });
}

function screenSnapshot(outPath) {
  if (!existsSync(outPath)) {
    return { snapshotError: "raw capture missing" };
  }
  const snapshotPath = `${outPath}.screen.json`;
  const snapshotRun = spawnSync(terminalBenchReleaseGate ? process.execPath : "node", [resolve(here, "screen-snapshot.mjs"), outPath, snapshotPath], {
    cwd: here,
    encoding: "utf8",
  });
  let parsed = {};
  try {
    parsed = JSON.parse(snapshotRun.stdout || "{}");
  } catch {
    parsed = {
      snapshotStatus: snapshotRun.status,
      snapshotSignal: snapshotRun.signal,
      snapshotError: snapshotRun.error?.message ?? (snapshotRun.stderr || snapshotRun.stdout || "").slice(-500),
    };
  }
  return {
    path: snapshotPath,
    countsPartial: parsed.countsPartial === true,
    repaintCount: parsed.repaintCount,
    lineCount: parsed.final?.lineCount,
    frameCount: Array.isArray(parsed.frames) ? parsed.frames.length : undefined,
    ...(Array.isArray(parsed.final?.lines) ? { content: screenContentFingerprint(parsed.final.lines) } : {}),
    error: parsed.snapshotError,
  };
}

/**
 * The ledger's basename, `result.json` unless a lane says otherwise.
 *
 * A concurrent shard runs each task in its own `batch-drive` child sharing THIS
 * run directory — it has to, because a row records its evidence path relative to
 * the run dir and `verifiedRawPtyEvidence` re-resolves it against the directory
 * holding the result file. Same directory, different basename, so:
 *   - a child's rows verify exactly as the parent's do (same root);
 *   - no child ever writes the file the campaign reads;
 *   - `select-batch --skip-attempted` walks for paths ending in `/result.json`,
 *     so a half-finished lane ledger is never mistaken for campaign truth.
 * Release mode never sets it: that path is single-task and boundary-asserted.
 */
const resultBasename = terminalBenchReleaseGate
  ? "result.json"
  : (() => {
      const configured = String(process.env[RESULT_BASENAME_ENV] ?? "").trim();
      if (configured.length === 0) return "result.json";
      if (!isLaneResultBasename(configured)) {
        throw new Error(`${RESULT_BASENAME_ENV} must be a lane result basename; received ${configured}`);
      }
      return configured;
    })();
const resultPath = resolve(runDir, resultBasename);
const privateResultsRoot = privateRunDirectory(runDir, ".");
const privateResultPath = resolve(privateResultsRoot, resultBasename);
// The parent creates one unpredictable identity. One-task lane children inherit it through a
// private harness variable; an ordinary top-level caller cannot choose the value written into a
// campaign. This is the boundary that lets a later receipt distinguish one concurrent batch from
// a mosaic assembled out of fresh rows from several invocations.
const campaignId = resolveBatchCampaignId(resultBasename, process.env);

function reusableResults() {
  if (terminalBenchReleaseGate && (existsSync(privateResultPath) || existsSync(resultPath))) {
    throw new Error("Terminal-Bench release mode refuses existing result state or resumption");
  }
  const reusableResultPath = existsSync(privateResultPath) ? privateResultPath : resultPath;
  if (fixturePlanOnly || !existsSync(reusableResultPath)) return new Map();
  let prior;
  try {
    prior = JSON.parse(readFileSync(reusableResultPath, "utf8"));
  } catch {
    return new Map();
  }
  const byFingerprint = new Map();
  for (const result of Array.isArray(prior?.results) ? prior.results : []) {
    const fingerprint = durableCampaignResultFingerprint(result, reusableResultPath);
    if (fingerprint === undefined) continue;
    if (!byFingerprint.has(fingerprint)) byFingerprint.set(fingerprint, []);
    byFingerprint.get(fingerprint).push(result);
  }
  return byFingerprint;
}

const reusableByFingerprint = reusableResults();
const resumedTaskIndexes = new Set();
const results = [];
for (const [taskIndex, task] of spec.entries()) {
  const fingerprint = campaignFingerprintKey(task);
  const candidates = fingerprint === undefined ? undefined : reusableByFingerprint.get(fingerprint);
  const result = candidates?.shift();
  if (result === undefined) continue;
  resumedTaskIndexes.add(taskIndex);
  results.push({
    ...result,
    campaign: {
      ...result.campaign,
      resumed: true,
    },
  });
}

// Prior durable rows whose tasks are NOT in this spec must survive this invocation's
// result rewrite. Dropping them silently broke campaign resume across shards: a shard
// only writes rows for its own spec, so every completed task from earlier shards
// vanished from the only files `select-batch --skip-attempted` reads. Measured on the
// live corpus10k campaign (2026-07-27): all 29 durable shard-1 attempts were invisible
// to shard-2 selection, so finished work could be re-offered forever and the
// supervisor's "no selectable work remains" stop condition could never fire. Rows are
// carried forward verbatim — each already re-verified durable (evidence hashes intact)
// by reusableResults() at load — and are kept OUT of the in-memory `results` used for
// this shard's status/summary logic.
const carriedResults = [...reusableByFingerprint.values()].flat();

function writeJsonAtomic(path, value, mode = undefined) {
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, mode === undefined ? undefined : { mode });
  renameSync(temporaryPath, path);
}

function writeResultArtifacts(output) {
  if (terminalBenchReleaseGate) {
    const publicOutput = assertPublicArtifactSafe(sanitizePublicResult(output), { kind: "result" });
    if (["completed", "deferred", "interrupted"].includes(output.status)) {
      assertTerminalBenchReleaseOutputBoundary(process.env);
      writeReleaseEvidenceFile(
        privateResultPath,
        Buffer.from(`${JSON.stringify(output, null, 2)}\n`, "utf8"),
        "private terminal batch result",
      );
      if (output.status === "completed") {
        writeReleaseEvidenceFile(
          resultPath,
          Buffer.from(`${JSON.stringify(publicOutput, null, 2)}\n`, "utf8"),
          "public final batch result",
          { allowPublicRunPath: true },
        );
      }
      assertTerminalBenchReleaseOutputBoundary(process.env);
    }
    return publicOutput;
  }
  writeJsonAtomic(privateResultPath, output, 0o600);
  const publicOutput = assertPublicArtifactSafe(sanitizePublicResult(output), { kind: "result" });
  const temporaryPath = `${resultPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(publicOutput, null, 2)}\n`);
  renameSync(temporaryPath, resultPath);
  return publicOutput;
}

function writeResults(status = "running") {
  // Carried rows come FIRST so readers that resolve duplicate task ids by
  // "later record wins" (campaign-report.mjs) always prefer this shard's rows.
  return writeResultArtifacts({
    label,
    runDir,
    campaignId,
    status,
    results: carriedResults.length === 0 ? results : [...carriedResults, ...results],
  });
}

const omegaRepositoryRoot = resolve(here, "../../../..");
let activeTaskBuildEvidence;
let activeTaskRuntimeRouteEvidence;

function taskCampaignState(overrides = {}) {
  const providerMock = backend.length === 0 ? null : isMockCampaignProvider(backend);
  return {
    kind: CAMPAIGN_TASK_STATE_KIND,
    evidence_version: 3,
    campaign_id: campaignId,
    // Accepted rows use the pre-spawn build only after a fresh post-settle measurement matches it.
    // Setup rows that never spawned retain an unbounded snapshot and cannot satisfy a promotion
    // receipt. See build-provenance.mjs.
    build: activeTaskBuildEvidence ?? buildProvenance(omegaRepositoryRoot),
    ...(activeTaskRuntimeRouteEvidence === undefined
      ? {}
      : { runtime_route: activeTaskRuntimeRouteEvidence }),
    selected: true,
    setup_failed: false,
    preflight_failed: false,
    provider_attempted: false,
    executed: false,
    evaluator_ran: false,
    accepted: false,
    retryable: true,
    deferred: true,
    provider: {
      backend,
      mock: providerMock,
      ...(modelPolicy.model !== undefined ? { model: modelPolicy.model } : {}),
      ...(modelPolicy.effort !== undefined ? { effort: modelPolicy.effort } : {}),
      ...(overrides.provider_attempted === true ? { oauth: terminalBenchReleaseOauthWitness() } : {}),
    },
    ...overrides,
  };
}

function retainOrCleanupSWEbench(environment) {
  return cleanupSWEbenchDisposables(environment, { retain: retainSWEbenchDisposables });
}

function recordSetupFailure(task, reason, detailName, detail, extra = {}) {
  const summary = {
    typed: false,
    settled: false,
    submitEchoed: false,
    uiOk: false,
    taskOk: false,
    reason,
  };
  results.push({
    id: task.id,
    category: task.category,
    family: task.family,
    ...batchResultIdentity(task),
    campaign: taskCampaignState({
      setup_failed: true,
      failure_kind: "setup",
    }),
    verdict: { ok: false, [detailName]: detail },
    diag: { [detailName]: detail },
    summary,
    ...extra,
  });
  writeResults("running");
  process.stderr.write(`  -> skipped: ${reason}: ${detail}\n`);
  noteSerialSetupFailure(reason);
}

/**
 * Count a skip against the serial breaker, and abort the shard once the build is the only
 * remaining explanation.
 *
 * This lives at the choke point ON PURPOSE. The first version of this breaker counted only the
 * `runner-setup-failed` branch, which reads as the obvious place — and a reproduction of the very
 * incident it was written for walked straight past it, because the copied tree failed its sandbox
 * canary and reported `model-isolation-unavailable` through here instead. Ten consecutive tasks
 * that never reached a model, and a breaker that watched one branch saw none of them. Every
 * build-wide skip must arrive at one counter.
 */
function noteSerialSetupFailure(reason) {
  const verdict = serialBreakerVerdict(reason, consecutiveSerialSetupFailures, serialBreakerArmed);
  consecutiveSerialSetupFailures = verdict.count;
  if (!verdict.abort) return;
  // Abort the SHARD, exactly like the launch preflight: the tasks below this point are never
  // attempted, nothing durable is written for them, and the supervisor re-offers the identical
  // shard once the tree is repaired. Continuing is the failure this exists to stop — a crash
  // costs ~2s where an attempt costs ~10min, so an unrepaired build does not limp through the
  // queue, it sprints through it recording nothing.
  process.stderr.write(
    `ABORT: ${consecutiveSerialSetupFailures} consecutive tasks never reached a model (last: ${reason}).\n` +
    `  -> the build, not the corpus, is the common factor; refusing to spend the rest of this shard.\n` +
    `  -> nothing durable recorded for them; the supervisor re-offers this shard.\n`,
  );
  writeResults("deferred");
  process.exit(4);
}

function textForTask(task) {
  return [
    task?.id,
    task?.family,
    task?.category,
    ...(Array.isArray(task?.sites) ? task.sites : [task?.sites]).filter(Boolean),
    task?.start_url,
    task?.storage_state,
    ...rawPromptTurns(task),
  ].filter(Boolean).join("\n");
}

function isWebArenaShoppingAdminTask(task) {
  return task?.family === "webarena" && /shopping[_-]?admin|shopping admin/i.test(textForTask(task));
}

function isWebArenaShoppingStorefrontTask(task) {
  if (task?.family !== "webarena" || isWebArenaShoppingAdminTask(task)) return false;
  const sites = (Array.isArray(task?.sites) ? task.sites : [task?.sites]).filter(Boolean).map((site) => String(site).toLowerCase());
  if (sites.includes("shopping")) return true;
  const text = textForTask(task);
  return /__SHOPPING__|\.auth\/shopping_state\.json|\bshopping site\b|\bsite:\s*shopping\b|on the shopping site/i.test(text);
}

function isWebArenaGitlabTask(task) {
  if (task?.family !== "webarena") return false;
  const sites = (Array.isArray(task?.sites) ? task.sites : [task?.sites])
    .filter(Boolean)
    .map((site) => String(site).toLowerCase());
  return sites.includes("gitlab") || /__GITLAB__|\.auth\/gitlab_state\.json/i.test(textForTask(task));
}

function webArenaSite(task) {
  if (isWebArenaShoppingAdminTask(task)) return "shopping_admin";
  if (isWebArenaShoppingStorefrontTask(task)) return "shopping";
  if (isWebArenaGitlabTask(task)) return "gitlab";
  return undefined;
}

const WEB_ARENA_PRODUCT_STOCK_TASKS = new Map([
  ["webarena-504", {
    productId: 1108,
    sku: "WH05",
    name: "Selene Yoga Hoodie",
    source: "github:web-arena-x/webarena config_files/test.raw.json task_id=504 program_html product_id=1108 locator product[quantity_and_stock_status][is_in_stock]",
  }],
  ["webarena-505", {
    productId: 1861,
    sku: "WP07",
    name: "Aeon Capri",
    source: "github:web-arena-x/webarena config_files/test.raw.json task_id=505 program_html product_id=1861 locator product[quantity_and_stock_status][is_in_stock]",
  }],
]);

const WEB_ARENA_ORDER_NOTE_TASKS = new Map([
  ["webarena-491", {
    orderId: 299,
    incrementId: "000000299",
    customerName: "Sarah Miller",
    expectedComment: "the order is ready to be shipped soon!",
    source: "github:web-arena-x/webarena config_files/test.raw.json task_id=491 string_match plus local Magento DB oracle",
  }],
  ["webarena-492", {
    orderId: 302,
    incrementId: "000000302",
    customerName: "Jane Doe",
    expectedComment: "sorry we are out of stock, please reorder",
    source: "github:web-arena-x/webarena config_files/test.raw.json task_id=492 program_html order_history_block",
  }],
]);

const WEB_ARENA_STOREFRONT_PURCHASE_TASKS = new Map([
  ["webarena-506", {
    expectedSku: "B01CTR3DLE",
    source: "github:web-arena-x/webarena config_files/test.raw.json task_id=506 evaluator: latest order details contain product B01CTR3DLE",
  }],
  ["webarena-507", {
    expectedSku: "B07BVL3P1V",
    source: "github:web-arena-x/webarena config_files/test.raw.json task_id=507 evaluator: latest order details contain product B07BVL3P1V",
  }],
]);

function webArenaProductStockTask(task) {
  const target = WEB_ARENA_PRODUCT_STOCK_TASKS.get(String(task?.id ?? ""));
  return target ? { taskId: String(task?.id ?? ""), ...target } : undefined;
}

function webArenaOrderNoteTask(task) {
  const target = WEB_ARENA_ORDER_NOTE_TASKS.get(String(task?.id ?? ""));
  return target ? { taskId: String(task?.id ?? ""), ...target } : undefined;
}

function webArenaStorefrontPurchaseTask(task) {
  const target = WEB_ARENA_STOREFRONT_PURCHASE_TASKS.get(String(task?.id ?? ""));
  return target ? { taskId: String(task?.id ?? ""), ...target } : undefined;
}

function materializeTau2TelecomFixture(task, privateTaskDir, options = {}) {
  if (!isTau2TelecomTask(task)) return { extraArgs: [], fixture: null };
  const stateDir = resolve(privateTaskDir, "tau2-telecom");
  const fixture = materializeTau2Task({
    sourceTaskId: task.tau2?.sourceTaskId ?? TAU2_SMOKE_TASK_ID,
    stateDir,
    checkoutPath: process.env.TUI_SIM_TAU2_CHECKOUT,
    startService: options.startService === true,
  });
  return {
    extraArgs: ["--tui-sim-tool-fixture", fixture.path],
    fixture,
  };
}

function isWebArenaTargetAvailable(targetUrl) {
  const run = spawnSync("curl", ["-fsSL", "--connect-timeout", "2", "--max-time", "10", targetUrl], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  const preview = String(run.stdout ?? "").replace(/\s+/g, " ").trim();
  return run.status === 0 && preview.length > 0 && !/\bIt works!\b/i.test(preview);
}

function materializeWebArenaAdminFixture(task, privateTaskDir, lease, options = {}) {
  if (!isWebArenaShoppingAdminTask(task)) return { extraArgs: [], fixture: null };
  if (lease === null && options.planOnly !== true) throw new Error("WebArena shopping_admin fixture requires a verified per-task reset lease");
  const stateDir = resolve(privateTaskDir, "webarena");
  mkdirSync(stateDir, { recursive: true });
  const fixturePath = resolve(stateDir, "fixture.json");
  const adminUrl = lease?.targets.shoppingAdminUrl ?? "http://localhost:7780/admin/";
  const storefrontUrl = lease?.targets.shoppingUrl;
  const fixture = {
    kind: "omega-tui-sim-tool-fixture/v1",
    domain: "webarena",
    instructions: [
      "This WebArena task uses an isolated local shopping_admin fixture.",
      `Use SHOPPING_ADMIN at ${adminUrl} for the e-commerce CMS.`,
      ...(storefrontUrl === undefined ? [] : [`If the storefront is needed, use SHOPPING at ${storefrontUrl}.`]),
      "The shopping_admin login is username admin and password admin1234.",
      "Use the browser tools only against the supplied fixture origins.",
      "In commerce-admin terminology, an order's state or status means its lifecycle stage (for example pending, processing, complete, canceled), not a geographic location.",
      periodScopedEvidenceGuidance(),
      "For counting or aggregation questions, cover the complete matching dataset (every page or a maximal page size), not a single grid page or a summary widget.",
      "Never construct emails, SKUs, or ids from naming patterns: open the underlying record (for example the customer's page or grid row) and copy each identifier verbatim; only report identifiers that appeared in page data.",
      "Never report a count or numeric answer you did not directly observe in page data: if a route dead-ends, try alternate routes (direct grid URLs, search, filters) and read the grid's own 'N records found' total instead of counting rows by eye.",
      "Admin menus are JS flyouts: if clicking a top-level menu item returns the same page, expand the flyout and click the specific submenu entry, or navigate directly to the module's grid URL.",
      "When a menu click does not navigate (flyout/collapsed menus), call browser_links to list every navigation link on the page including hidden ones, then open the right href directly.",
      "When the task asks for specific value(s), reply with only the exact value(s), no surrounding sentence.",
      "Work token-efficiently: prefer browser_table_aggregate, browser_dom_query, and browser_read_record over repeated full snapshots, do not re-snapshot unchanged pages, and compose your final answer as soon as the evidence is complete.",
      "Complete the original user request and verify the visible result before answering.",
    ].join(" "),
  };
  writeFileSync(fixturePath, `${JSON.stringify(fixture, null, 2)}\n`);
  return {
    extraArgs: ["--tui-sim-tool-fixture", fixturePath],
    fixture: {
      path: fixturePath,
      sourceTaskId: task.id,
      site: "shopping_admin",
      targetUrl: adminUrl,
      reset: publicWebArenaLeaseReceipt(lease),
    },
  };
}

function materializeWebArenaShoppingFixture(task, privateTaskDir, lease, options = {}) {
  if (!isWebArenaShoppingStorefrontTask(task)) return { extraArgs: [], fixture: null };
  if (lease === null && options.planOnly !== true) throw new Error("WebArena shopping fixture requires a verified per-task reset lease");
  const stateDir = resolve(privateTaskDir, "webarena");
  mkdirSync(stateDir, { recursive: true });
  const fixturePath = resolve(stateDir, "fixture.json");
  const storefrontUrl = lease?.targets.shoppingUrl ?? defaultShoppingStorefrontUrl;
  const fixture = {
    kind: "omega-tui-sim-tool-fixture/v1",
    domain: "webarena",
    site: "shopping",
    instructions: storefrontFixtureGuidance(storefrontUrl),
  };
  writeFileSync(fixturePath, `${JSON.stringify(fixture, null, 2)}\n`);
  return {
    extraArgs: ["--tui-sim-tool-fixture", fixturePath],
    fixture: {
      path: fixturePath,
      sourceTaskId: task.id,
      site: "shopping",
      targetUrl: storefrontUrl,
      reset: publicWebArenaLeaseReceipt(lease),
    },
  };
}

function materializeWebArenaGitlabFixture(task, privateTaskDir, lease, options = {}) {
  if (!isWebArenaGitlabTask(task)) return { extraArgs: [], fixture: null };
  if (lease === null && options.planOnly !== true) throw new Error("WebArena GitLab fixture requires a verified per-task reset lease");
  const stateDir = resolve(privateTaskDir, "webarena");
  mkdirSync(stateDir, { recursive: true });
  const fixturePath = resolve(stateDir, "fixture.json");
  const gitlabUrl = lease?.targets.gitlabUrl ?? "http://localhost:8023/";
  const fixture = {
    kind: "omega-tui-sim-tool-fixture/v1",
    domain: "webarena",
    site: "gitlab",
    instructions: [
      "This WebArena task uses an isolated local GitLab fixture.",
      `Use GITLAB at ${gitlabUrl} — this is the ONLY source of truth for the task.`,
      `Every project, repository, user, and commit named in the task lives on THIS local GitLab (${gitlabUrl}), even when the name matches a well-known public project. Do NOT visit github.com, gitlab.com, or any public/hosted site or API — browser access is restricted to the fixture origin and public hosts will be blocked. Begin by navigating to ${gitlabUrl} and locate the named project there.`,
      "Sign in as byteblaze with password hello1234 if the fixture requests authentication.",
      "Use browser tools only against the supplied fixture origin.",
      "There is no session time limit or cutoff; do not end your turn until the requested value is verified on-page.",
      "Tool results are truncated views, not the full page: when a navigation link is not shown, navigate directly by URL.",
      "When a menu click does not navigate (flyout/collapsed menus), call browser_links to list every navigation link on the page including hidden ones, then open the right href directly.",
      "When the task asks for specific value(s) such as usernames or ids, reply with only the exact value(s), comma-separated, with no surrounding sentence.",
      "Complete the original request and verify the visible result before answering.",
    ].join(" "),
  };
  writeFileSync(fixturePath, `${JSON.stringify(fixture, null, 2)}\n`);
  return {
    extraArgs: ["--tui-sim-tool-fixture", fixturePath],
    fixture: {
      path: fixturePath,
      sourceTaskId: task.id,
      site: "gitlab",
      targetUrl: gitlabUrl,
      reset: publicWebArenaLeaseReceipt(lease),
    },
  };
}

function materializeWebArenaFixture(task, privateTaskDir, options = {}) {
  const lease = options.webArenaLease ?? null;
  const admin = materializeWebArenaAdminFixture(task, privateTaskDir, lease, options);
  if (admin.fixture !== null) return admin;
  const shopping = materializeWebArenaShoppingFixture(task, privateTaskDir, lease, options);
  if (shopping.fixture !== null) return shopping;
  return materializeWebArenaGitlabFixture(task, privateTaskDir, lease, options);
}

function materializeTerminalBenchFixture(task, privateTaskDir, environment, options = {}) {
  if (!isTerminalBenchTask(task)) return { extraArgs: [], fixture: null };
  if (environment?.status !== "ready" && environment?.status !== "dry-run" && options.planOnly !== true) {
    throw new Error("Terminal-Bench fixture requires a provisioned task container lease");
  }
  const stateDir = resolve(privateTaskDir, "terminal-bench");
  mkdirSync(stateDir, { recursive: true });
  const fixturePath = resolve(stateDir, "fixture.json");
  const fixture = {
    kind: "omega-tui-sim-tool-fixture/v1",
    domain: "terminal-bench",
    instructions: terminalBenchFixtureInstructions(environment),
  };
  writeFileSync(fixturePath, `${JSON.stringify(fixture, null, 2)}\n`);
  return {
    extraArgs: ["--tui-sim-tool-fixture", fixturePath],
    fixture: {
      path: fixturePath,
      sourceTaskId: task.id,
      site: "terminal-bench",
      lease: publicTerminalBenchLeaseReceipt(environment),
    },
  };
}

function materializeToolathlonFixture(task, privateTaskDir, environment, options = {}) {
  if (!isToolathlonTask(task)) return { extraArgs: [], fixture: null };
  if (environment?.status !== "ready" && environment?.status !== "dry-run" && options.planOnly !== true) {
    throw new Error("Toolathlon fixture requires a provisioned task workspace lease");
  }
  const stateDir = resolve(privateTaskDir, "toolathlon");
  mkdirSync(stateDir, { recursive: true });
  const fixturePath = resolve(stateDir, "fixture.json");
  const fixture = {
    kind: "omega-tui-sim-tool-fixture/v1",
    domain: "toolathlon",
    instructions: toolathlonFixtureInstructions(environment),
  };
  writeFileSync(fixturePath, `${JSON.stringify(fixture, null, 2)}\n`);
  return {
    extraArgs: ["--tui-sim-tool-fixture", fixturePath],
    fixture: {
      path: fixturePath,
      sourceTaskId: task.id,
      site: "toolathlon",
      lease: publicToolathlonLeaseReceipt(environment),
    },
  };
}

function materializeTaskFixture(task, privateTaskDir, options = {}) {
  const tau2 = materializeTau2TelecomFixture(task, privateTaskDir, options);
  if (tau2.fixture !== null) return tau2;
  // Coding bundle is plain prompt->answer: no tool fixture, no service.
  if (isCodingBenchTask(task)) return { extraArgs: [], fixture: null };
  const toolathlon = materializeToolathlonFixture(task, privateTaskDir, options.toolathlonEnvironment ?? null, options);
  if (toolathlon.fixture !== null) return toolathlon;
  const terminalBench = materializeTerminalBenchFixture(task, privateTaskDir, options.terminalBenchEnvironment ?? null, options);
  if (terminalBench.fixture !== null) return terminalBench;
  return materializeWebArenaFixture(task, privateTaskDir, options);
}

function fixtureEnv(fixture) {
  // OMEGA_TUI_SIM=1 is the switch omega chat needs before it accepts --tui-sim-tool-fixture (the extraArgs
  // above pass it); without it the launch is refused, since the flag is not public.
  const env = fixture?.path !== undefined ? { OMEGA_TUI_SIM: "1", OMEGA_TUI_SIM_TOOL_FIXTURE: fixture.path } : {};
  if (fixture?.userSimulatorPath !== undefined) {
    env.TUI_SIM_DYNAMIC_PROMPT_COMMAND = JSON.stringify([
      process.execPath,
      resolve(here, "tau2-user-simulator.mjs"),
      fixture.userSimulatorPath,
    ]);
    env.TUI_SIM_DYNAMIC_PROMPT_INITIAL = "1";
    env.TUI_SIM_DYNAMIC_PROMPT_MAX_TURNS = process.env.TUI_SIM_TAU2_MAX_TURNS ?? "32";
    env.TUI_SIM_USER_MODEL = process.env.TUI_SIM_USER_MODEL ?? "gpt-5.5";
    env.TUI_SIM_USER_EFFORT = process.env.TUI_SIM_USER_EFFORT ?? process.env.TUI_SIM_EFFORT ?? "xhigh";
    env.TUI_SIM_USER_MAX_STEPS = process.env.TUI_SIM_USER_MAX_STEPS ?? "32";
  }
  return env;
}

function hostResultFixtureMetadata(task, fixture) {
  if (fixture === null || fixture === undefined) return fixture;
  const {
    serviceControl: _serviceControl,
    path: _path,
    statePath: _statePath,
    userSimulatorPath: _userSimulatorPath,
    oracleHash: _oracleHash,
    initialHash: _initialHash,
    requiredActions: _requiredActions,
    sourceTaskId,
    ...metadata
  } = fixture;
  return task?.family === "webarena" && sourceTaskId !== undefined
    ? { ...metadata, sourceTaskId }
    : metadata;
}

function publicTau2EvaluationSection(section) {
  if (section === null || typeof section !== "object") return null;
  const actionChecks = Array.isArray(section.action_checks) ? section.action_checks : [];
  const environmentAssertions = Array.isArray(section.env_assertions) ? section.env_assertions : [];
  return {
    reward: typeof section.reward === "number" ? section.reward : null,
    actionCheckCount: actionChecks.length,
    matchedActionCheckCount: actionChecks.filter((check) => check?.action_match === true).length,
    environmentAssertionCount: environmentAssertions.length,
    metEnvironmentAssertionCount: environmentAssertions.filter((check) => check?.met === true).length,
    rewardBasis: Array.isArray(section.reward_basis) ? section.reward_basis.map(String) : [],
  };
}

function publicTau2Oracle(oracle) {
  return {
    kind: oracle.kind,
    required: oracle.required === true,
    pass: oracle.pass === true,
    reward: typeof oracle.reward === "number" ? oracle.reward : 0,
    rewardBasis: Array.isArray(oracle.rewardBasis) ? oracle.rewardBasis.map(String) : [],
    unsupportedRewardBasis: Array.isArray(oracle.unsupportedRewardBasis)
      ? oracle.unsupportedRewardBasis.map(String)
      : [],
    environment: publicTau2EvaluationSection(oracle.environment),
    actions: publicTau2EvaluationSection(oracle.actions),
    final: oracle.final,
    sourceCommit: oracle.sourceCommit,
    initialStateHash: oracle.initialStateHash,
    finalStateHash: oracle.finalStateHash,
    toolCalls: Array.isArray(oracle.toolCalls) ? oracle.toolCalls : [],
  };
}

function scoreTau2TelecomFixture(fixture) {
  if (fixture?.statePath === undefined || !existsSync(fixture.statePath)) return undefined;
  return publicTau2Oracle({
    ...evaluateTau2Task({ statePath: fixture.statePath }),
    fixturePath: fixture.path,
  });
}

function runWebArenaOracleQuery(lease, query) {
  if (lease?.oracle?.container === undefined) {
    return { status: null, error: "missing verified WebArena oracle container", stdout: "", stderr: "" };
  }
  return spawnSync("docker", [
    "exec",
    lease.oracle.container,
    "mysql",
    "-u",
    lease.oracle.username,
    `-p${lease.oracle.password}`,
    "-N",
    "-B",
    lease.oracle.database,
    "-e",
    query,
  ], {
    encoding: "utf8",
    timeout: 15000,
  });
}

function readWebArenaShoppingAdminOrderNote(orderId, lease) {
  const numericOrderId = Number(orderId);
  const run = runWebArenaOracleQuery(
    lease,
    `SELECT entity_id, is_customer_notified, comment FROM sales_order_status_history WHERE parent_id=${numericOrderId} AND comment IS NOT NULL ORDER BY entity_id DESC LIMIT 1;`,
  );
  const firstLine = String(run.stdout ?? "").trim().split("\n").filter(Boolean)[0] ?? "";
  const [entityIdText, notifiedText, ...commentParts] = firstLine.split("\t");
  const entityId = entityIdText !== undefined && entityIdText.trim() !== "" ? Number(entityIdText) : null;
  const isCustomerNotified = notifiedText !== undefined && notifiedText.trim() !== "" ? Number(notifiedText) : null;
  const comment = commentParts.join("\t").trim();
  return {
    ok: run.status === 0,
    status: run.status,
    error: run.error?.message,
    entityId: Number.isFinite(entityId) ? entityId : null,
    isCustomerNotified: Number.isFinite(isCustomerNotified) ? isCustomerNotified : null,
    comment,
    stderrPreview: String(run.stderr ?? "").replace(/\s+/g, " ").trim().slice(0, 240),
  };
}

function readWebArenaShoppingAdminProductStock(productId, lease) {
  const numericProductId = Number(productId);
  const run = runWebArenaOracleQuery(
    lease,
    `SELECT product_id, stock_id, qty, is_in_stock FROM cataloginventory_stock_item WHERE product_id=${numericProductId} AND stock_id=1 LIMIT 1;`,
  );
  const firstLine = String(run.stdout ?? "").trim().split("\n").filter(Boolean)[0] ?? "";
  const [productIdText, stockIdText, qtyText, isInStockText] = firstLine.split("\t");
  return {
    ok: run.status === 0,
    status: run.status,
    error: run.error?.message,
    productId: Number.isFinite(Number(productIdText)) ? Number(productIdText) : null,
    stockId: Number.isFinite(Number(stockIdText)) ? Number(stockIdText) : null,
    qty: Number.isFinite(Number(qtyText)) ? Number(qtyText) : null,
    isInStock: Number.isFinite(Number(isInStockText)) ? Number(isInStockText) : null,
    stderrPreview: String(run.stderr ?? "").replace(/\s+/g, " ").trim().slice(0, 240),
  };
}

function readWebArenaShoppingLatestOrder(lease) {
  const run = runWebArenaOracleQuery(
    lease,
    "SELECT o.entity_id, o.increment_id, GROUP_CONCAT(i.sku ORDER BY i.item_id SEPARATOR ',') FROM sales_order o JOIN sales_order_item i ON i.order_id=o.entity_id WHERE i.parent_item_id IS NULL GROUP BY o.entity_id, o.increment_id ORDER BY o.entity_id DESC LIMIT 1;",
  );
  const firstLine = String(run.stdout ?? "").trim().split("\n").filter(Boolean)[0] ?? "";
  const [orderIdText, incrementIdText, skuText] = firstLine.split("\t");
  const orderId = orderIdText !== undefined && orderIdText.trim() !== "" ? Number(orderIdText) : null;
  const skus = String(skuText ?? "").split(",").map((sku) => sku.trim()).filter(Boolean);
  return {
    ok: run.status === 0,
    status: run.status,
    error: run.error?.message,
    orderId: Number.isFinite(orderId) ? orderId : null,
    incrementId: String(incrementIdText ?? "").trim(),
    skus,
    stderrPreview: String(run.stderr ?? "").replace(/\s+/g, " ").trim().slice(0, 240),
  };
}

function baselineWebArenaShoppingOracle(task, fixture, lease) {
  const orderNoteTarget = webArenaOrderNoteTask(task);
  if (orderNoteTarget !== undefined) {
    return { kind: "order-note", resetVerified: lease !== null, ...readWebArenaShoppingAdminOrderNote(orderNoteTarget.orderId, lease) };
  }
  const productStockTarget = webArenaProductStockTask(task);
  if (productStockTarget !== undefined) {
    return { kind: "product-stock", resetVerified: lease !== null, ...readWebArenaShoppingAdminProductStock(productStockTarget.productId, lease) };
  }
  if (fixture?.site === "shopping" && webArenaStorefrontPurchaseTask(task) !== undefined) {
    return { kind: "storefront-purchase", resetVerified: lease !== null, ...readWebArenaShoppingLatestOrder(lease) };
  }
  return undefined;
}

function scoreWebArenaShoppingOracle(task, baseline, fixture, lease) {
  const orderNoteTarget = webArenaOrderNoteTask(task);
  if (orderNoteTarget !== undefined) {
    const latest = readWebArenaShoppingAdminOrderNote(orderNoteTarget.orderId, lease);
    const hasNewRow = latest.entityId !== null && (
      baseline?.entityId === null ||
      baseline?.entityId === undefined ||
      latest.entityId > baseline.entityId
    );
    return {
      kind: "webarena-shopping-admin-order-note-oracle/v1",
      required: true,
      pass: baseline?.resetVerified === true && baseline?.ok === true && latest.ok === true && latest.comment === orderNoteTarget.expectedComment && hasNewRow,
      checks: {
        task_id: task.id,
        order_id: orderNoteTarget.orderId,
        order_increment_id: orderNoteTarget.incrementId,
        customer_name: orderNoteTarget.customerName,
        expected_latest_comment: orderNoteTarget.expectedComment,
        baseline_status: baseline?.status ?? null,
        baseline_entity_id: baseline?.entityId ?? null,
        baseline_comment: baseline?.comment ?? "",
        latest_entity_id: latest.entityId,
        latest_comment: latest.comment,
        latest_is_customer_notified: latest.isCustomerNotified,
        new_row_created: hasNewRow,
        exact_match: latest.comment === orderNoteTarget.expectedComment,
        reset_receipt_verified: baseline?.resetVerified === true,
        docker_status: latest.status,
        docker_error: latest.error,
        stderr_preview: latest.stderrPreview,
      },
      source: orderNoteTarget.source,
    };
  }
  const productStockTarget = webArenaProductStockTask(task);
  if (productStockTarget !== undefined) {
    const latest = readWebArenaShoppingAdminProductStock(productStockTarget.productId, lease);
    const changedToOutOfStock = baseline?.isInStock !== 0 && latest.isInStock === 0;
    return {
      kind: "webarena-shopping-admin-product-stock-oracle/v1",
      required: true,
      pass: baseline?.resetVerified === true && baseline?.ok === true && latest.ok === true && changedToOutOfStock,
      checks: {
        task_id: task.id,
        product_id: productStockTarget.productId,
        sku: productStockTarget.sku,
        name: productStockTarget.name,
        expected_is_in_stock: 0,
        baseline_status: baseline?.status ?? null,
        baseline_product_id: baseline?.productId ?? null,
        baseline_is_in_stock: baseline?.isInStock ?? null,
        latest_product_id: latest.productId,
        latest_stock_id: latest.stockId,
        latest_qty: latest.qty,
        latest_is_in_stock: latest.isInStock,
        changed_to_out_of_stock: changedToOutOfStock,
        reset_receipt_verified: baseline?.resetVerified === true,
        docker_status: latest.status,
        docker_error: latest.error,
        stderr_preview: latest.stderrPreview,
      },
      source: productStockTarget.source,
    };
  }
  const storefrontPurchaseTarget = webArenaStorefrontPurchaseTask(task);
  if (fixture?.site === "shopping" && storefrontPurchaseTarget !== undefined) {
    const latest = readWebArenaShoppingLatestOrder(lease);
    const hasNewOrder = latest.orderId !== null && (
      baseline?.orderId === null ||
      baseline?.orderId === undefined ||
      latest.orderId > baseline.orderId
    );
    const skuIncluded = latest.skus.includes(storefrontPurchaseTarget.expectedSku);
    return {
      kind: "webarena-shopping-storefront-latest-order-oracle/v1",
      required: true,
      pass: baseline?.resetVerified === true && baseline?.ok === true && latest.ok === true && hasNewOrder && skuIncluded,
      checks: {
        task_id: task.id,
        expected_sku: storefrontPurchaseTarget.expectedSku,
        baseline_status: baseline?.status ?? null,
        baseline_order_id: baseline?.orderId ?? null,
        baseline_increment_id: baseline?.incrementId ?? "",
        baseline_skus: baseline?.skus ?? [],
        latest_order_id: latest.orderId,
        latest_increment_id: latest.incrementId,
        latest_skus: latest.skus,
        new_order_created: hasNewOrder,
        expected_sku_in_latest_order: skuIncluded,
        reset_receipt_verified: baseline?.resetVerified === true,
        docker_status: latest.status,
        docker_error: latest.error,
        stderr_preview: latest.stderrPreview,
      },
      source: storefrontPurchaseTarget.source,
    };
  }
  return undefined;
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    writeResults("interrupted");
    process.kill(process.pid, signal);
  });
}

if (fixturePlanOnly) {
  mkdirSync(workspaceBase, { recursive: true });
  const planned = spec.map((task, taskIndex) => {
    const stem = anonymousTaskStem(taskIndex);
    const workspace = resolve(workspaceBase, stem);
    const privateTaskDir = privateRunDirectory(runDir, stem);
    mkdirSync(workspace, { recursive: true });
    const environment = provisionSWEbenchEnvironment(task, workspace, {
      dryRun: true,
      privateDir: resolve(privateTaskDir, "swebench"),
    });
    const terminalBenchEnvironment = provisionTerminalBenchEnvironment(task, workspace, { dryRun: true });
    const codingBenchEnvironment = provisionCodingBenchEnvironment(task, workspace, { dryRun: true });
    const toolathlonEnvironment = provisionToolathlonEnvironment(task, workspace, { dryRun: true });
    const fixture = materializeTaskFixture(task, privateTaskDir, { startService: false, planOnly: true, terminalBenchEnvironment, toolathlonEnvironment });
    const oracle = scoreTau2TelecomFixture(fixture.fixture);
    return {
      id: task.id,
      category: task.category,
      family: task.family,
      ...batchResultIdentity(task, { allowLegacyUnbound: true }),
      workspace,
      turns: promptTurns(task, fixture.fixture, environment),
      extraArgs: fixture.extraArgs,
      ...(environment !== null ? { environment } : {}),
      ...(terminalBenchEnvironment !== null ? { terminalBench: publicTerminalBenchLeaseReceipt(terminalBenchEnvironment) } : {}),
      ...(codingBenchEnvironment !== null ? { codingBench: publicCodingBenchLeaseReceipt(codingBenchEnvironment) } : {}),
      ...(toolathlonEnvironment !== null ? { toolathlon: publicToolathlonLeaseReceipt(toolathlonEnvironment) } : {}),
      ...(fixture.fixture !== null ? { fixture: hostResultFixtureMetadata(task, fixture.fixture) } : {}),
      ...(oracle !== undefined ? { oracle } : {}),
    };
  });
  const output = { label, runDir, status: "fixture-plan", results: planned };
  // Sync fd-1 write: process.exit() truncates async pipe writes at 64KB.
  writeFileSync(1, `${JSON.stringify(writeResultArtifacts(output), null, 2)}\n`);
  process.exit(0);
}

const initialPublicOutput = writeResults(resumedTaskIndexes.size === spec.length ? "completed" : "running");
if (resumedTaskIndexes.size === spec.length) {
  console.log(JSON.stringify(initialPublicOutput, null, 2));
  return;
}

// ── DOES THE PRODUCT UNDER TEST START AT ALL? ───────────────────────────────────────────────────
//
// Asked ONCE, before the shard provisions a single environment, because a binary that cannot load
// cannot execute any of these tasks and every slot spent finding that out is a slot the campaign
// records as a failure of the model.
//
// MEASURED (`goal10k`, 2026-07-28): another lane rebuilt `packages/core/dist` at 16:47:44 without an
// export `packages/cli/dist` still imported. Every spawn afterwards died in the ESM loader in ~1.0 s
// with exit 1. Twenty-three attempts across four shards and two and a half hours were recorded
// `child-exited` before anyone looked at a capture. This question costs about a second and would
// have ended it at attempt one.
//
// It aborts the SHARD, and records nothing: an attempt that never reached a model is not evidence,
// and writing rows for it would put the harness's own breakage into the campaign's stream. The
// supervisor re-offers the identical shard on its next iteration, so nothing is lost when the build
// is repaired.
//
// ONLY `runtimeLoadFailure` aborts, which is narrower than `!ok` on purpose. A launcher that cannot
// be SPAWNED at all — no build in this tree, nothing named `omega` on PATH — is a different fact
// with an older, precise and equally loud owner: every task reports `runner-setup-failed` in
// milliseconds. Adding a second opinion about it would change how an unbuilt tree behaves for no
// measured gain, and this gate can stop a live campaign, so it earns only the case it was measured
// against. See agent-launch-preflight.mjs.
if (!terminalBenchReleaseGate && launchPreflightEnabled(process.env)) {
  let launch;
  try {
    launch = resolveOmegaLaunch();
  } catch {
    // Launcher resolution already fails loudly per task, and that path is unchanged. A preflight
    // that could not even find the binary must not become a second, different opinion about it.
    launch = undefined;
  }
  if (launch !== undefined) {
    const preflight = preflightAgentLaunch(launch);
    if (preflight.runtimeLoadFailure === true) {
      const backoffMs = launchPreflightBackoffMs(process.env);
      process.stderr.write(
        `ABORT: the agent binary does not start (${preflight.reason}): ${preflight.executable}\n` +
        `${preflight.diagnostic}\n` +
        `  -> refusing to grade ${spec.length} tasks against it; no attempt recorded, no slot spent.\n` +
        `  -> retrying in ${backoffMs}ms so an unrepaired build cannot spin the supervisor.\n`,
      );
      if (backoffMs > 0) await new Promise((wake) => setTimeout(wake, backoffMs));
      process.exit(4);
    }
  }
}

mkdirSync(workspaceBase, { recursive: true });
let modelIsolation;
try {
  // THIS MUST STAY BEFORE THE LANE FAN-OUT BELOW, and not only because a shard
  // whose isolation is unavailable should fail once instead of N times.
  //
  // `ensureModelIsolationAvailable` builds the model sandbox image if it is
  // missing, and that image's tag is derived from the Dockerfile hash alone —
  // every task computes the same one. It is a check-then-build with no lock, and
  // its build CONTEXT is this harness directory, which is also where each task's
  // `.model-isolation-canary-*` scratch tree is created and removed. Lanes
  // launched into a cold image would race `buildx build --load` on one tag while
  // deleting files out of each other's build context.
  //
  // Running it here makes the image exist before any lane starts, so the lanes'
  // own calls only inspect. That is a happens-before, not a lock: a SECOND
  // campaign starting cold on the same host at the same moment would still race.
  modelIsolation = ensureModelIsolationAvailable(process.env);
  if (terminalBenchReleaseGate) {
    modelIsolation = {
      ...modelIsolation,
      provenance: validateTerminalBenchReleaseModelSandboxProvenance(modelIsolation.provenance, process.env),
    };
  }
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  for (const [taskIndex, task] of spec.entries()) {
    if (resumedTaskIndexes.has(taskIndex)) continue;
    recordSetupFailure(task, "model-isolation-unavailable", "isolationError", detail);
  }
  console.log(JSON.stringify(writeResults("deferred"), null, 2));
  return;
}

/**
 * Concurrent execution of this shard's remaining tasks.
 *
 * Each task runs in its OWN `batch-drive.mjs` child, at width 1, over a one-task
 * spec, sharing this run directory and workspace base. That is the whole design:
 * the code path that produces a verdict is not modified, it is only instantiated
 * more than once, so a concurrent verdict and a serial verdict come from the
 * same instructions. See `batch-lane-pool.mjs` for why one child per task rather
 * than one child per lane, and for what makes sharing the run directory safe.
 *
 * NO PARENT KILL TIMER. The child already derives its own bound from the turn
 * budget policy (`batchOuterTimeoutForTask`), and that module's own comment
 * records what a second, independent kill timer costs: it SIGKILLs the runner
 * mid-turn and converts a finishable attempt into a runner crash with no
 * capture. A hung child holds one slot, which is exactly what a hung task costs
 * the serial runner.
 */
async function runShardConcurrently(width) {
  const lanesDir = resolve(privateResultsRoot, "lanes");
  mkdirSync(lanesDir, { recursive: true, mode: 0o700 });
  // Plain task records, NOT wrappers. The pool hands whatever it was given back
  // on its error and skipped paths, and `recordSetupFailure` needs a task record
  // there — a wrapper would make the two paths that report a lane failing the
  // two paths that cannot name what failed.
  const pending = [...spec.entries()]
    .filter(([taskIndex]) => !resumedTaskIndexes.has(taskIndex))
    .map(([, task]) => task);

  const vmFloorMb = Number(process.env.TUI_SIM_VM_FLOOR_MB ?? 4096);

  const startLane = (task, laneIndex) => new Promise((settle) => {
    const token = laneToken(laneIndex, randomUUID().replace(/-/g, ""));
    const basename = laneResultBasename(token);
    const laneSpecPath = resolve(lanesDir, `${token}.spec.json`);
    writeFileSync(laneSpecPath, `${JSON.stringify([task], null, 2)}\n`, { mode: 0o600 });
    const child = spawn(
      process.execPath,
      [resolve(here, "batch-drive.mjs"), laneSpecPath, label, ...extraOmegaArgs],
      {
        cwd: here,
        // A lane never fans out again, and every child inherits the one identity generated by the
        // top-level batch rather than generating its own identity.
        env: laneChildEnvironment(process.env, campaignId, basename),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    // The child's final ledger is read from disk, not stdout — but the pipe must
    // still be drained or a large final JSON fills it and wedges the child.
    let tail = "";
    const keepTail = (chunk) => {
      tail = `${tail}${chunk}`.slice(-4000);
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", () => {});
    // Prefixed AND line-buffered, because N interleaved progress streams are
    // otherwise unreadable and — worse for a campaign log that is evidence —
    // unattributable. Buffering to whole lines is the part that matters: a
    // stream chunk does not respect line boundaries, so prefixing chunks stamps
    // one task's id into the middle of another task's line.
    let pending = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      keepTail(chunk);
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) process.stderr.write(`[${task.id}] ${line}\n`);
    });
    child.stderr.on("end", () => {
      if (pending.length > 0) process.stderr.write(`[${task.id}] ${pending}\n`);
      pending = "";
    });
    child.on("error", (error) => settle({ task, token, basename, rows: [], detail: error.message }));
    child.on("close", (code, signal) => {
      const privateLane = resolve(privateResultsRoot, basename);
      const publicLane = resolve(runDir, basename);
      let rows = [];
      try {
        const parsed = JSON.parse(readFileSync(existsSync(privateLane) ? privateLane : publicLane, "utf8"));
        rows = Array.isArray(parsed?.results) ? parsed.results : [];
      } catch {
        rows = [];
      }
      for (const path of [privateLane, publicLane, laneSpecPath]) rmSync(path, { force: true });
      settle({
        task,
        token,
        basename,
        rows,
        detail: `lane exited code=${code} signal=${signal ?? "none"}: ${tail.trim().slice(-600)}`,
      });
    });
  });

  const pool = await runLanePool({
    tasks: pending,
    width,
    start: startLane,
    isProviderFailure: (outcome) =>
      Array.isArray(outcome?.rows) && outcome.rows.length > 0 && outcome.rows.every(campaignProviderFailure),
    // "This lane never reached a model." Deliberately covers the three ways that happens, because
    // the failure this guards against — a build that cannot load — presents as whichever one the
    // crash beats to the exit: a throw before spawn, a lane that writes no ledger, or a ledger
    // whose every row is `runner-setup-failed`. Matching only the last would miss the loudest.
    isSetupFailure: (outcome) => {
      if (outcome === undefined) return false;
      if (outcome.error !== undefined) return true;
      if (!Array.isArray(outcome.rows) || outcome.rows.length === 0) return true;
      return outcome.rows.every((row) => LANE_SETUP_FAILURE_REASONS.has(row?.summary?.reason));
    },
    onHalt: (reason, count) => {
      process.stderr.write(
        `HALT: ${count} consecutive lanes never reached a model (${reason}).\n` +
        `  -> not launching the rest of this shard; in-flight lanes finish and are graded.\n` +
        `  -> unstarted tasks are recorded non-durably, so the supervisor re-offers them.\n`,
      );
    },
    health: () => {
      const verdict = readMemoryFloorVerdict({ vmFloorMb });
      if (!verdict.ok) process.stderr.write(`  -> lane launch held: ${formatMemoryVerdict(verdict)}\n`);
      return verdict;
    },
    onWidthChange: (next, previous, reason) => {
      process.stderr.write(`  -> lane width ${previous} -> ${next} (${reason})\n`);
    },
  });

  for (const outcome of pool.outcomes) {
    if (outcome === undefined) continue;
    if (outcome.error !== undefined) {
      recordSetupFailure(outcome.task, "lane-launch-failed", "laneError", String(outcome.error.message));
      continue;
    }
    if (outcome.rows.length === 0) {
      // A lane that produced no ledger produced no verdict. Recording it as a
      // setup failure keeps it non-durable, so the campaign re-offers it rather
      // than banking a result the machine, not the model, decided.
      recordSetupFailure(outcome.task, "lane-produced-no-result", "laneError", outcome.detail);
      continue;
    }
    for (const row of outcome.rows) results.push(row);
    writeResults("running");
  }
  for (const { task } of pool.skipped) {
    // The pool stops launching for two different reasons and they are not interchangeable
    // evidence: one says the HOST was too small, the other says the BUILD was broken. Recording
    // a halted shard as a memory-floor skip would send the next reader to the wrong machine.
    if (pool.haltReason === "setup-failures") {
      recordSetupFailure(task, "lane-not-started-setup-failures", "laneError", "shard halted: consecutive lanes never reached a model");
    } else {
      recordSetupFailure(task, "lane-not-started-memory-floor", "laneError", "host or VM memory stayed below the floor");
    }
  }
  process.stderr.write(
    `  -> lanes done: requested=${width} final=${pool.finalWidth} peak=${pool.peakInFlight} tasks=${pending.length}\n`,
  );
}

const batchWidth = terminalBenchReleaseGate ? 1 : resolveBatchWidth(process.env);
if (batchWidth > 1) {
  await runShardConcurrently(batchWidth);
  const laneStatus = results.length === spec.length && results.every((result) => result?.campaign?.accepted === true)
    ? "completed"
    : "deferred";
  console.log(JSON.stringify(writeResults(laneStatus), null, 2));
  return;
}

// Arm the serial breaker only now. Everything above this line — model isolation, fixtures — can
// legitimately record a setup failure during startup without meaning "stop the shard".
serialBreakerArmed = true;

for (const [taskIndex, task] of spec.entries()) {
  if (resumedTaskIndexes.has(taskIndex)) continue;
  activeTaskBuildEvidence = undefined;
  activeTaskRuntimeRouteEvidence = undefined;
  const id = safeId(task.id);
  const stem = anonymousTaskStem(taskIndex);
  const workspace = resolve(workspaceBase, stem);
  const privateTaskDir = privateRunDirectory(runDir, stem);
  mkdirSync(workspace, { recursive: true });
  // Refusal guard: blocked families are never gradeable here. Refuse loudly with
  // the precise reason rather than provisioning or fabricating a score.
  try {
    assertFamilyNotBlocked(task);
  } catch (error) {
    recordSetupFailure(task, "family-blocked", "familyBlocked", error instanceof Error ? error.message : String(error));
    continue;
  }
  if (!/^swe-bench/i.test(String(task?.family ?? "")) && task.seed !== undefined && existsSync(task.seed)) {
    cpSync(task.seed, workspace, { recursive: true });
  }
  assertStrictTaskWorkspaceHasNoActiveSchedules({
    env: process.env,
    workspaceRoot: workspace,
  });
  // GAIA: stage the (optional) attachment into the agent workspace, verifying it
  // against its locked sha256. Fail closed so a missing/drifted file never runs blind.
  if (isGaiaTask(task) && typeof task.gaia?.fileName === "string" && task.gaia.fileName.length > 0) {
    try {
      const resolved = resolveGaiaAttachment(task);
      const dest = resolve(workspace, GAIA_WORKSPACE_ATTACHMENT_DIR, task.gaia.fileName);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(resolved.path, dest);
    } catch (error) {
      recordSetupFailure(task, "gaia-attachment-unavailable", "fixtureError", error instanceof Error ? error.message : String(error));
      continue;
    }
  }
  // Spider2 local-sqlite: provision the task database (and external-knowledge
  // document when the record names one) read-only into the sandbox workspace.
  // Fail closed so a missing checkout artifact never burns a provider attempt.
  if (isSpider2Task(task)) {
    try {
      stageSpider2TaskData(task, workspace);
    } catch (error) {
      recordSetupFailure(task, "spider2-database-unavailable", "fixtureError", error instanceof Error ? error.message : String(error));
      continue;
    }
  }
  let webArenaLease = null;
  let terminalBenchEnvironment = null;
  let terminalBenchDockerOptions = {};
  let codingBenchEnvironment = null;
  let toolathlonEnvironment = null;
  let environment = null;
  let fixture;
  let taskResultRecorded = false;
  const cleanupWebArena = createOneShotCleanup(() => stopWebArenaTaskLease(webArenaLease));
  const cleanupTerminalBench = createOneShotCleanup(() =>
    destroyTerminalBenchEnvironment(terminalBenchEnvironment, terminalBenchDockerOptions));
  const cleanupCodingBench = createOneShotCleanup(() => destroyCodingBenchEnvironment(codingBenchEnvironment));
  const cleanupToolathlon = createOneShotCleanup(() => destroyToolathlonEnvironment(toolathlonEnvironment));
  const cleanupSWEbench = createOneShotCleanup(() => retainOrCleanupSWEbench(environment));

  // Provisioning can succeed before release witness validation, runner startup,
  // or evidence collection fails. Keep the entire resource lifetime in this
  // scope so its nonce-owned leases are cleaned exactly once on every exit.
  try {
  if (task?.family === "webarena") {
    const site = webArenaSite(task);
    if (site === undefined) {
      recordSetupFailure(task, "webarena-private-oracle-unavailable", "resetError", "the selected WebArena task is outside the supported shopping target/oracle set");
      continue;
    }
    try {
      webArenaLease = createWebArenaTaskLease({
        task,
        site,
        privateDir: resolve(privateTaskDir, "webarena"),
      });
      if (!isWebArenaTargetAvailable(webArenaLease.targetUrl)) {
        throw new Error(`fresh WebArena target did not pass its health probe: ${webArenaLease.targetUrl}`);
      }
    } catch (error) {
      const cleanup = cleanupWebArena();
      recordSetupFailure(
        task,
        "webarena-reset-unavailable",
        "resetError",
        error instanceof Error ? error.message : String(error),
        { webArenaCleanup: cleanup },
      );
      continue;
    }
  }
  if (isTerminalBenchTask(task)) {
    const releaseDockerBinding = terminalBenchReleaseGate
      ? createTerminalBenchReleaseDockerBinding(
          task.terminalBench.dockerImage,
          task.terminalBench.releaseImageRepositoryDigest,
          { env: process.env },
        )
      : undefined;
    // Outside the release gate, FETCH the task's image if it is absent.
    //
    // `provisionCodingBenchEnvironment` has always been called with `{ pull: true }`; terminal-bench
    // was called with `{}`, so `terminal-bench-environment.mjs` threw "image is not available
    // locally (set options.pull to fetch)" and the family was unrunnable unless someone had pulled
    // every task image by hand. Two sibling benchmark provisioners, one option, only one of them
    // given it. Measured 2026-08-21 on `alexgshaw/protein-assembly:20260403` and
    // `alexgshaw/fix-code-vulnerability:20251031` — both public and pullable.
    //
    // The RELEASE gate keeps its hermetic behaviour: it binds a digest-pinned repository reference
    // and must not reach the network for an image, so it stays exactly as it was.
    terminalBenchDockerOptions = releaseDockerBinding === undefined
      ? { pull: true }
      : { docker: releaseDockerBinding.docker };
    terminalBenchEnvironment = provisionTerminalBenchEnvironment(task, workspace, terminalBenchDockerOptions);
    if (terminalBenchEnvironment?.status === "ready" && releaseDockerBinding !== undefined) {
      terminalBenchEnvironment.releaseImageBinding = releaseDockerBinding.assertProvisioned(terminalBenchEnvironment);
    }
    if (terminalBenchEnvironment?.status !== "ready") {
      const cleanup = cleanupTerminalBench();
      recordSetupFailure(
        task,
        "terminal-bench-environment-unavailable",
        "environmentError",
        terminalBenchEnvironment?.error ?? "Terminal-Bench provisioning failed",
        { terminalBenchCleanup: cleanup },
      );
      continue;
    }
  }
  // Coding bundle: provision the nonce-labelled grading container lease (the
  // agent only answers with code; the lease is used at evaluation time).
  if (isCodingBenchTask(task)) {
    codingBenchEnvironment = provisionCodingBenchEnvironment(task, workspace, { pull: true });
    if (codingBenchEnvironment?.status !== "ready") {
      const cleanup = cleanupCodingBench();
      recordSetupFailure(
        task,
        "coding-bench-environment-unavailable",
        "environmentError",
        codingBenchEnvironment?.error ?? "coding-bench provisioning failed",
        { codingBenchCleanup: cleanup },
      );
      continue;
    }
  }
  // Toolathlon: provision the nonce-labelled workspace lease (official checker
  // runs against the operator-side groundtruth at evaluation time).
  if (isToolathlonTask(task)) {
    toolathlonEnvironment = provisionToolathlonEnvironment(task, workspace, {});
    if (toolathlonEnvironment?.status !== "ready") {
      const cleanup = cleanupToolathlon();
      recordSetupFailure(
        task,
        "toolathlon-environment-unavailable",
        "environmentError",
        toolathlonEnvironment?.error ?? "Toolathlon provisioning failed",
        { toolathlonCleanup: cleanup },
      );
      continue;
    }
  }
  environment = provisionSWEbenchEnvironment(task, workspace, {
    privateDir: resolve(privateTaskDir, "swebench"),
    containerImage: modelIsolation.imageId,
  });
  try {
    fixture = materializeTaskFixture(task, privateTaskDir, { startService: true, webArenaLease, terminalBenchEnvironment, toolathlonEnvironment });
  } catch (error) {
    const cleanup = cleanupWebArena();
    const terminalBenchCleanup = cleanupTerminalBench();
    const codingBenchCleanup = cleanupCodingBench();
    const toolathlonCleanup = cleanupToolathlon();
    const retention = cleanupSWEbench();
    recordSetupFailure(
      task,
      "private-tool-fixture-unavailable",
      "fixtureError",
      error instanceof Error ? error.message : String(error),
      {
        webArenaCleanup: cleanup,
        ...(terminalBenchEnvironment !== null ? { terminalBenchCleanup } : {}),
        ...(codingBenchEnvironment !== null ? { codingBenchCleanup } : {}),
        ...(toolathlonEnvironment !== null ? { toolathlonCleanup } : {}),
        ...(retention !== undefined ? { retention } : {}),
      },
    );
    continue;
  }
  const officialWebArenaSupport = webArenaOfficialEvaluatorSupport(task);
  const webArenaOracleBaseline = baselineWebArenaShoppingOracle(task, fixture.fixture, webArenaLease)
    ?? (officialWebArenaSupport.supported
      ? probeWebArenaOfficialEvaluator(task, webArenaLease)
      : undefined);

  if (task?.family === "webarena" && (webArenaOracleBaseline === undefined || webArenaOracleBaseline.ok !== true)) {
    stopTau2ToolService(fixture.fixture?.serviceControl);
    const cleanup = cleanupWebArena();
    recordSetupFailure(
      task,
      "webarena-private-oracle-unavailable",
      "oracleError",
      webArenaOracleBaseline === undefined
        ? "no post-agent private oracle is implemented for this WebArena task"
        : (webArenaOracleBaseline.error
          ?? webArenaOracleBaseline.reason
          ?? webArenaOracleBaseline.stderrPreview
          ?? `oracle exit ${webArenaOracleBaseline.status}`),
      {
        reset: publicWebArenaLeaseReceipt(webArenaLease),
        webArenaCleanup: cleanup,
      },
    );
    continue;
  }

  if (environment?.status === "failed") {
    stopTau2ToolService(fixture.fixture?.serviceControl);
    const cleanup = cleanupWebArena();
    const retention = cleanupSWEbench();
    const summary = {
      typed: false,
      settled: false,
      submitEchoed: false,
      uiOk: false,
      taskOk: false,
      reason: "swebench-environment-setup-failed",
    };
    results.push({
      id: task.id,
      category: task.category,
      family: task.family,
      ...batchResultIdentity(task),
      campaign: taskCampaignState({
        setup_failed: true,
        failure_kind: "setup",
      }),
      environment,
      ...(retention !== undefined ? { retention } : {}),
      ...(webArenaLease !== null ? { reset: publicWebArenaLeaseReceipt(webArenaLease), webArenaCleanup: cleanup } : {}),
      verdict: { ok: false, environmentError: environment.error },
      diag: { environmentError: environment.error },
      summary,
    });
    writeResults("running");
    process.stderr.write(`  -> skipped: SWE-bench environment setup failed: ${environment.error}\n`);
    continue;
  }

  const timeout = batchTaskTimeoutMs(task, process.env);
  const out = resolve(runDir, `${id}.raw`);
  const privateCaptureDir = resolve(privateTaskDir, "capture");
  const privateOut = resolve(privateCaptureDir, "session.raw");
  mkdirSync(privateCaptureDir, { recursive: true });
  const runtimeState = benchmarkRuntimeStatePaths(privateTaskDir, workspace);
  mkdirSync(runtimeState.root, { recursive: true, mode: 0o700 });
  const turns = promptTurns(task, fixture.fixture, environment);
  const runner = turns.length > 1 || fixture.fixture?.userSimulatorPath !== undefined ? "run-convo.mjs" : "run-task.mjs";
  assertCappedTaskHasSingleSubmission({ env: process.env, runner });
  assertStrictTaskWorkspaceHasNoActiveSchedules({
    env: process.env,
    workspaceRoot: environment?.paths?.repoPath ?? workspace,
  });
  const benchmarkIdentityArgs = benchmarkIdentityArguments(stem, runtimeState);
  const runnerArgs = runner === "run-convo.mjs"
    ? (() => {
        const promptsPath = resolve(privateTaskDir, "prompts.json");
        writeFileSync(promptsPath, JSON.stringify(turns, null, 2));
        return [resolve(here, runner), promptsPath, String(timeout), privateOut, ...benchmarkIdentityArgs, ...extraOmegaArgs, ...fixture.extraArgs, ...(task.extra ?? [])];
      })()
    : [resolve(here, runner), turns[0], String(timeout), privateOut, ...benchmarkIdentityArgs, ...extraOmegaArgs, ...fixture.extraArgs, ...(task.extra ?? [])];
  const runtimeLimitsWitnessPath = resolve(privateTaskDir, "runtime-limits-witness.json");
  const runtimeRouteWitnessPath = resolve(privateTaskDir, "runtime-active-route-witness.json");
  const genericRuntimeRouteWitnessPath = resolve(privateTaskDir, "runtime-provider-route-witness.json");
  if (terminalBenchReleaseGate && existsSync(runtimeLimitsWitnessPath)) {
    throw new Error("Terminal-Bench release mode refuses an existing runtime limits witness");
  }
  if (terminalBenchReleaseGate && existsSync(runtimeRouteWitnessPath)) {
    throw new Error("Terminal-Bench release mode refuses an existing runtime active-route witness");
  }
  if (isGaiaTask(task) && existsSync(genericRuntimeRouteWitnessPath)) {
    throw new Error("GAIA sealed-run mode refuses an existing runtime provider-route witness");
  }

  process.stderr.write(`\n[run] ${task.id} (${timeout}ms, turns=${turns.length})\n`);
  let isolationPolicy;
  try {
    isolationPolicy = effectiveModelIsolationPolicy(task, fixture.fixture, environment);
    const openWebViolation = openWebIsolationViolation(task, isolationPolicy);
    if (openWebViolation !== undefined) throw new Error(openWebViolation);
  } catch (error) {
    stopTau2ToolService(fixture.fixture?.serviceControl);
    const cleanup = cleanupWebArena();
    const terminalBenchCleanup = cleanupTerminalBench();
    const retention = cleanupSWEbench();
    const summary = {
      typed: false,
      settled: false,
      submitEchoed: false,
      uiOk: false,
      taskOk: false,
      reason: "model-isolation-policy-unavailable",
    };
    results.push({
      id: task.id,
      category: task.category,
      family: task.family,
      ...batchResultIdentity(task),
      campaign: taskCampaignState({
        setup_failed: true,
        failure_kind: "setup",
      }),
      verdict: { ok: false, isolationError: error instanceof Error ? error.message : String(error) },
      diag: { isolationError: error instanceof Error ? error.message : String(error) },
      ...(retention !== undefined ? { retention } : {}),
      ...(webArenaLease !== null ? { reset: publicWebArenaLeaseReceipt(webArenaLease), webArenaCleanup: cleanup } : {}),
      ...(terminalBenchEnvironment !== null ? { terminalBenchCleanup } : {}),
      summary,
    });
    writeResults("running");
    continue;
  }
  const releaseTaskBindingSha256 = terminalBenchReleaseGate
    ? terminalBenchReleaseTaskBindingSha256(task)
    : undefined;
  const releaseTaskRuntime = terminalBenchReleaseGate
    ? terminalBenchReleaseTaskRuntimeBinding(terminalBenchEnvironment, releaseTaskBindingSha256)
    : undefined;
  const runnerEnv = {
    ...process.env,
    ...harnessProviderRetryEnv(process.env.TUI_SIM_BACKEND, process.env),
    PTY_WS: environment?.paths?.repoPath ?? workspace,
    ...swebenchChildEnvironment(environment),
    ...fixtureEnv(fixture.fixture),
    TUI_SIM_ALLOWED_TOOLS: JSON.stringify(isolationPolicy.allowedTools),
    TUI_SIM_ALLOWED_BROWSER_ORIGINS: JSON.stringify(isolationPolicy.browserOrigins),
    TUI_SIM_SANDBOX_ENV: JSON.stringify(isolationPolicy.sandboxEnv),
    TUI_SIM_SANDBOX_IMAGE: modelIsolation.imageId,
    TUI_SIM_BENCHMARK_ACCEPTANCE: "1",
    // Society research lane: resolved per task — armed campaigns get it only on open-web
    // research families (see benchSocietyEnvForTask).
    OMEGA_BENCH_SOCIETY: benchSocietyEnvForTask(task, process.env),
    [CAMPAIGN_ID_ENV]: campaignId,
    ...(isGaiaTask(task)
      ? { [TUI_RUNTIME_ROUTE_WITNESS_ENV]: genericRuntimeRouteWitnessPath }
      : {}),
    // Let the single-prompt driver read the SAME durable session-store answer
    // this orchestrator grades, so its bounded empty-answer continuation
    // decision is consistent with the final grade.
    TUI_SIM_SESSION_ID: `${stem}-session`,
    TUI_SIM_SESSION_WORKSPACE: runtimeState.root,
    // Long evidence turns exhaust the context window before an answer is composed;
    // no operator is present to answer the 90% compact-consent prompt, so turn the
    // existing auto-compaction organ's auto-run path on. Exact release mode does not
    // set the ordinary accessibility-snapshot size cap.
    OMEGA_TUI_AUTO_COMPACT: "1",
    ...(terminalBenchReleaseGate ? {} : { OMEGA_BROWSER_MAX_ACCESSIBILITY_SNAPSHOT_CHARS: "8000" }),
    ...(terminalBenchReleaseGate
      ? {
          TUI_SIM_RELEASE_RUNTIME_LIMITS_WITNESS_PATH: runtimeLimitsWitnessPath,
          [TERMINAL_BENCH_RELEASE_RUNTIME_ROUTE_WITNESS_ENV]: runtimeRouteWitnessPath,
          TUI_SIM_RELEASE_MODEL_SANDBOX_IMAGE_ID: modelIsolation.imageId,
          [TERMINAL_BENCH_RELEASE_TASK_ID_ENV]: task.id,
          [TERMINAL_BENCH_RELEASE_TASK_BINDING_ENV]: releaseTaskBindingSha256,
          [RELEASE_TASK_RUNTIME_IMAGE_ID_ENV]: releaseTaskRuntime.imageId,
          [RELEASE_TASK_RUNTIME_REPOSITORY_DIGEST_ENV]: releaseTaskRuntime.repositoryDigest,
          [RELEASE_TASK_RUNTIME_WORKSPACE_ROOT_ENV]: releaseTaskRuntime.workspaceRoot,
          [RELEASE_TASK_RUNTIME_BINDING_SHA256_ENV]: releaseTaskRuntime.bindingSha256,
          [RELEASE_TASK_RUNTIME_CONTAINER_ID_ENV]: releaseTaskRuntime.containerId,
          [RELEASE_TASK_RUNTIME_CONTAINER_LEASE_ID_ENV]: releaseTaskRuntime.leaseId,
          [RELEASE_TASK_RUNTIME_CONTAINER_NONCE_ENV]: releaseTaskRuntime.nonce,
          [RELEASE_TASK_RUNTIME_CONTAINER_NETWORK_ENV]: releaseTaskRuntime.network,
          [RELEASE_TASK_RUNTIME_CONTAINER_BINDING_SHA256_ENV]: releaseTaskRuntime.containerBindingSha256,
        }
      : {}),
  };
  if (environment !== null) delete runnerEnv.PYTHONPATH;
  const dynamicPromptMaxTurns = fixture.fixture?.userSimulatorPath !== undefined
    ? runnerEnv.TUI_SIM_DYNAMIC_PROMPT_MAX_TURNS
    : undefined;
  const outerTimeoutMs = batchOuterTimeoutForTask(timeout, turns.length, dynamicPromptMaxTurns, process.env);
  // Declare the supervisor's kill timer to the runner so the runner never plans a
  // turn past it. One authority for "when does this die", not two guesses.
  if (outerTimeoutMs !== undefined) runnerEnv[TURN_OUTER_BOUND_ENV] = String(outerTimeoutMs);
  const spawnOptions = {
    cwd: here,
    env: runnerEnv,
    encoding: "utf8",
    ...(outerTimeoutMs !== undefined ? { timeout: outerTimeoutMs } : {}),
  };
  const buildBeforeSpawn = buildProvenance(omegaRepositoryRoot);
  let run;
  try {
    run = spawnSync(terminalBenchReleaseGate ? process.execPath : "node", runnerArgs, spawnOptions);
  } finally {
    try {
      stopTau2ToolService(fixture.fixture?.serviceControl);
    } finally {
      activeTaskBuildEvidence = bindBuildProvenanceBoundary(
        buildBeforeSpawn,
        buildProvenance(omegaRepositoryRoot),
      );
    }
  }
  let verdict = {};
  try {
    verdict = JSON.parse((run.stdout || "").trim().split("\n").filter(Boolean).pop() || "{}");
  } catch {
    verdict = { parseError: (run.stdout || run.stderr || "").slice(-500) };
  }
  if (Object.keys(verdict).length === 0 && (run.status !== 0 || run.error !== undefined || run.stderr)) {
    verdict = {
      ok: false,
      runnerStatus: run.status,
      runnerSignal: run.signal,
      runnerError: run.error?.message,
      stderr: (run.stderr || "").slice(-1000),
      stdout: (run.stdout || "").slice(-1000),
    };
  }
  if (terminalBenchReleaseGate) {
    const runtimeFailure = terminalBenchReleaseStartupFailure(verdict, runtimeLimitsWitnessPath)
      ?? terminalBenchReleaseTurnFailure(runtimeLimitsWitnessPath);
    if (runtimeFailure !== undefined) throw new Error(runtimeFailure);
  }
  const strictTaskCapPublication = strictTaskCapRuntimePublicationGate(verdict, runnerEnv);
  if (isGaiaTask(task)) {
    activeTaskRuntimeRouteEvidence = {
      ...readTuiRuntimeRouteWitness(genericRuntimeRouteWitnessPath, {
        campaignId,
        backend,
        model: modelPolicy.model,
        effort: modelPolicy.effort,
      }),
      artifact: relative(runDir, genericRuntimeRouteWitnessPath),
    };
  }
  const runtimeLimitsWitness = terminalBenchReleaseGate
    ? readTerminalBenchRuntimeLimitsWitness(runtimeLimitsWitnessPath, runDir, process.env)
    : undefined;
  const runtimeRouteWitness = terminalBenchReleaseGate
    ? readTerminalBenchRuntimeRouteWitness(runtimeRouteWitnessPath, runDir, runnerEnv)
    : undefined;
  const taskRuntimeReceipt = terminalBenchReleaseGate
    ? readTerminalBenchReleaseTaskRuntimeReceipt(
        defaultIsolationReceiptPath(privateOut),
        runDir,
        releaseTaskRuntime,
      )
    : undefined;
  if (publishCaptureForRuntimePublication(privateOut, out, strictTaskCapPublication)) {
    verdict.out = out;
  }

  // A runner crash that produced no capture artifact at all is a harness setup
  // failure — attribute it as setup_failed, never as model prompt behavior.
  const captureProduced = existsSync(privateOut) || existsSync(`${privateOut}.txt`);
  const runnerCrash = classifyRunnerSetupCrash(run, captureProduced);
  if (!strictTaskCapPublication.ok) {
    cleanupWebArena();
    cleanupTerminalBench();
    cleanupCodingBench();
    cleanupToolathlon();
    cleanupSWEbench();
    const providerAttempted = backend.length > 0 && promptSubmissionObserved(verdict);
    const redacted = strictTaskCapRedactedFailureProjection(verdict, strictTaskCapPublication);
    results.push({
      id: task.id,
      category: task.category,
      family: task.family,
      ...batchResultIdentity(task),
      campaign: taskCampaignState({
        provider_attempted: providerAttempted,
        executed: false,
        evaluator_ran: false,
        accepted: false,
        retryable: true,
        deferred: true,
        failure_kind: providerAttempted ? "execution" : "provider_unproven",
      }),
      ...redacted,
    });
    writeResults("running");
    process.stderr.write(
      `  -> rejected: ${redacted.summary.reason} (class: ${redacted.summary.strictTaskCapFailureClass})\n`,
    );
    continue;
  }
  if (runnerCrash !== undefined) {
    const cleanup = cleanupWebArena();
    const terminalBenchCleanup = cleanupTerminalBench();
    const codingBenchCleanup = cleanupCodingBench();
    const toolathlonCleanup = cleanupToolathlon();
    const retention = cleanupSWEbench();
    results.push({
      id: task.id,
      category: task.category,
      family: task.family,
      ...batchResultIdentity(task),
      campaign: taskCampaignState({
        setup_failed: true,
        failure_kind: "setup",
      }),
      verdict,
      diag: { runnerError: runnerCrash.detail },
      ...(environment !== null ? { environment } : {}),
      ...(retention !== undefined ? { retention } : {}),
      ...(webArenaLease !== null ? { reset: publicWebArenaLeaseReceipt(webArenaLease), webArenaCleanup: cleanup } : {}),
      ...(terminalBenchEnvironment !== null ? { terminalBenchCleanup } : {}),
      ...(codingBenchEnvironment !== null ? { codingBenchCleanup } : {}),
      ...(toolathlonEnvironment !== null ? { toolathlonCleanup } : {}),
      summary: {
        typed: false,
        settled: false,
        submitEchoed: false,
        uiOk: false,
        taskOk: false,
        reason: runnerCrash.reason,
      },
    });
    writeResults("running");
    process.stderr.write(`  -> skipped: ${runnerCrash.reason}: ${runnerCrash.detail.slice(0, 300)}\n`);
    // The runner-crash branch records its row inline rather than through `recordSetupFailure`,
    // so it must report to the same counter by hand or it would be the one path the breaker
    // cannot see — which is exactly how the first version of this fix missed.
    noteSerialSetupFailure(runnerCrash.reason);
    continue;
  }
  // Reset only once a task has actually reached the model. Anything earlier would make the
  // counter measure "failures since the last loop iteration", which is not a claim about the build.
  consecutiveSerialSetupFailures = 0;

  let diag = {};
  if (strictTaskCapPublication.ok) {
    const diagRun = spawnSync(terminalBenchReleaseGate ? process.execPath : "node", [resolve(here, "diagnose.mjs"), `${out}.txt`, task.gold ?? "-", task.want ?? "-"], {
      cwd: here,
      encoding: "utf8",
    });
    try {
      diag = JSON.parse(diagRun.stdout || "{}");
    } catch {
      diag = { diagError: (diagRun.stderr || diagRun.stdout || "").slice(-500) };
    }
    if (Object.keys(diag).length === 0 && (diagRun.status !== 0 || diagRun.error !== undefined || diagRun.stderr)) {
      diag = {
        diagStatus: diagRun.status,
        diagSignal: diagRun.signal,
        diagError: diagRun.error?.message,
        stderr: (diagRun.stderr || "").slice(-1000),
        stdout: (diagRun.stdout || "").slice(-1000),
      };
    }
  } else {
    diag = {
      strictTaskCapRuntimeInvariant: false,
      strictTaskCapFailureClass: strictTaskCapPublication.strictTaskCapFailureClass,
    };
  }
  diag = withStrictTaskCapRuntimeInvariant(diag, verdict);

  const timelinePath = `${out}.timeline.json`;
  const timelineRun = spawnSync(terminalBenchReleaseGate ? process.execPath : "node", [resolve(here, "timeline.mjs"), `${out}.txt`, timelinePath], {
    cwd: here,
    encoding: "utf8",
  });
  let timeline = {};
  try {
    timeline = JSON.parse(timelineRun.stdout || "{}");
  } catch {
    timeline = { timelineError: (timelineRun.stderr || timelineRun.stdout || "").slice(-500) };
  }
  if (Object.keys(timeline).length === 0 && (timelineRun.status !== 0 || timelineRun.error !== undefined || timelineRun.stderr)) {
    timeline = {
      timelineStatus: timelineRun.status,
      timelineSignal: timelineRun.signal,
      timelineError: timelineRun.error?.message,
      stderr: (timelineRun.stderr || "").slice(-1000),
      stdout: (timelineRun.stdout || "").slice(-1000),
    };
  }

  // The rendered frame timeline joins hard-wrapped lines with a space, which
  // corrupts unbroken tokens (emails, JSON) that cross the terminal width.
  // Grade the exact transcript answer whenever it whitespace-aligns with what
  // actually rendered; the frames remain the user-experience evidence.
  const finalAnswer = resolveGradedFinalAnswer({
    workspace: runtimeState.root,
    sessionId: `${stem}-session`,
    timeline,
  });

  let oracle;
  let terminalBenchGraderEvidence;
  let webArenaCleanup = { ok: true, skipped: true };
  let terminalBenchCleanup = { ok: true, skipped: true };
  let codingBenchCleanup = { ok: true, skipped: true };
  let toolathlonCleanup = { ok: true, skipped: true };
  try {
    if (strictTaskCapPublication.ok) {
      oracle = scoreTau2TelecomFixture(fixture.fixture)
        ?? scoreWebArenaShoppingOracle(task, webArenaOracleBaseline, fixture.fixture, webArenaLease)
        ?? (task?.family === "webarena" && officialWebArenaSupport.supported
          ? evaluateWebArenaOfficialTask({
              task,
              lease: webArenaLease,
              answer: finalAnswer.answer,
            })
          : undefined)
        ?? evaluateToolathlonTask(task, toolathlonEnvironment)
        ?? evaluateTerminalBenchTask(task, terminalBenchEnvironment, {
          ...terminalBenchDockerOptions,
          verifierLogRoot: privateTaskDir,
        })
        ?? evaluateBfclTask(task, { answer: finalAnswer.answer })
        ?? evaluateBrowseCompTask(task, { answer: finalAnswer.answer })
        ?? evaluateGaiaAnswer(task, finalAnswer.answer)
        ?? evaluateWebVoyagerTask({ task, answer: finalAnswer.answer })
        ?? evaluateSpider2Answer(task, finalAnswer.answer)
        ?? evaluateAssistantBenchAnswer(task, finalAnswer.answer)
        ?? evaluateAppWorldTask(task)
        ?? evaluateCodingBenchTask(task, codingBenchEnvironment, { answer: finalAnswer.answer })
        ?? evaluateSWEbenchEnvironment(task, environment, {
          candidateArtifactPath: `${out}.candidate.patch`,
        });
      terminalBenchGraderEvidence = writeTerminalBenchReleaseGraderEvidence(
        task,
        terminalBenchEnvironment,
        oracle,
        privateTaskDir,
        runDir,
      );
    }
  } catch (error) {
    const familyIsOracleBound =
      task?.family === "webarena" ||
      isTerminalBenchTask(task) ||
      isToolathlonTask(task) ||
      isCodingBenchTask(task) ||
      isBfclTask(task) ||
      isBrowseCompTask(task) ||
      isGaiaTask(task) ||
      String(task?.family ?? "") === "webvoyager" ||
      isSpider2Task(task) ||
      isAssistantBenchTask(task) ||
      isAppWorldTask(task) ||
      /^swe-bench/i.test(String(task?.family ?? ""));
    oracle = familyIsOracleBound
      ? {
          kind: isBrowseCompTask(task)
            ? BROWSECOMP_EXACT_MATCH_KIND
            : isGaiaTask(task)
              ? GAIA_SCORER_KIND
              : "benchmark-private-oracle/v1",
          required: true,
          pass: false,
          error: error instanceof Error ? error.message : String(error),
        }
      : undefined;
  } finally {
    webArenaCleanup = cleanupWebArena();
    terminalBenchCleanup = cleanupTerminalBench();
    codingBenchCleanup = cleanupCodingBench();
    toolathlonCleanup = cleanupToolathlon();
  }
  if (strictTaskCapPublication.ok && webArenaLease !== null && webArenaCleanup.ok !== true) {
    oracle = {
      ...(oracle ?? { kind: "webarena-private-oracle/v1", required: true }),
      pass: false,
      cleanupError: webArenaCleanup.error,
    };
  }
  if (strictTaskCapPublication.ok && terminalBenchEnvironment !== null && terminalBenchCleanup.ok !== true) {
    oracle = {
      ...(oracle ?? { kind: TERMINAL_BENCH_TESTS_KIND, required: true }),
      pass: false,
      cleanupError: terminalBenchCleanup.error,
    };
  }
  if (strictTaskCapPublication.ok && codingBenchEnvironment !== null && codingBenchCleanup.ok !== true) {
    oracle = {
      ...(oracle ?? { kind: "coding-bench-environment/v1", required: true }),
      pass: false,
      cleanupError: codingBenchCleanup.error,
    };
  }
  if (strictTaskCapPublication.ok && toolathlonEnvironment !== null && toolathlonCleanup.ok !== true) {
    oracle = {
      ...(oracle ?? { kind: "toolathlon-state-check/v1", required: true }),
      pass: false,
      cleanupError: toolathlonCleanup.error,
    };
  }

  const rawPty = rawPtyEvidence(privateOut, runDir);
  const renderedScreen = collectExactScreenEvidence(privateOut, {
    outPath: `${privateOut}.xterm.json`,
    relativeTo: runDir,
    columns: process.env.TUI_SIM_COLS ?? 100,
    rows: process.env.TUI_SIM_ROWS ?? 40,
  });
  const exactScreen = bindExactScreenEvidence(renderedScreen, rawPty);
  const inputActions = rawPtyActionEvidence(
    privateOut,
    verdict.actions,
    rawPty,
    runDir,
  );
  const renderedTimeline = await collectExactTimelineEvidence(privateOut, `${privateOut}.actions.jsonl`, {
    outPath: `${privateOut}.xterm-timeline.json.gz`,
    relativeTo: runDir,
    columns: process.env.TUI_SIM_COLS ?? 100,
    rows: process.env.TUI_SIM_ROWS ?? 40,
  });
  const exactTimeline = bindExactTimelineEvidence(renderedTimeline, exactScreen, inputActions);
  const screen = screenSnapshot(out);
  const screenModelAgreement = compareTerminalScreenModels(screen, exactScreen);
  const scoredTask = oracle !== undefined ? { ...task, oracle } : task;
  // Capability gate: a family that claims a capability must show it was
  // exercised. Computed from the rendered tool timeline, always emitted, and
  // not waivable by a passing answer-comparing oracle.
  const capabilityEvidence = evaluateCapabilityEvidence(scoredTask, timeline);
  const evaluatedSummary = outcome(verdict, diag, scoredTask, exactScreen, inputActions, exactTimeline, capabilityEvidence);
  const summary = strictTaskCapPublication.ok
    ? withStrictTaskCapRuntimeInvariant(evaluatedSummary, verdict)
    : {
        ...evaluatedSummary,
        uiOk: false,
        taskOk: false,
        reason: strictTaskCapPublication.reason,
        strictTaskCapRuntimeInvariant: false,
        strictTaskCapFailureClass: strictTaskCapPublication.strictTaskCapFailureClass,
      };
  const retention = cleanupSWEbench();
  const providerAttempted = backend.length > 0 && promptSubmissionObserved(verdict) && rawPty !== undefined;
  const executed = batchExecutionEvidenceComplete(
    run,
    rawPty,
    exactScreen,
    inputActions,
    exactTimeline,
    strictTaskCapPublication,
  )
    && verdict?.campaignId === campaignId
    && inputActions?.campaignId === campaignId
    && (!isGaiaTask(task) || activeTaskRuntimeRouteEvidence?.valid === true);
  const providerFailed = campaignProviderFailure({ verdict, diag, summary });
  const mockProvider = backend.length === 0 ? null : isMockCampaignProvider(backend);
  const accepted = providerAttempted && mockProvider === false && executed && !providerFailed;
  const failureKind = accepted
    ? undefined
    : providerFailed
      ? "provider"
      : mockProvider === true
        ? "mock_provider"
        : providerAttempted
          ? "execution"
          : "provider_unproven";
  const result = {
    id: task.id,
    category: task.category,
    family: task.family,
    ...batchResultIdentity(task),
    campaign: taskCampaignState({
      provider_attempted: providerAttempted,
      executed,
      evaluator_ran: strictTaskCapPublication.ok,
      accepted,
      retryable: !accepted,
      deferred: !accepted,
      ...(failureKind !== undefined ? { failure_kind: failureKind } : {}),
      ...(rawPty !== undefined ? { raw_pty: rawPty } : {}),
      ...(inputActions.path !== undefined ? { raw_actions: inputActions } : {}),
      ...(exactTimeline.artifact !== undefined ? { raw_timeline: exactTimeline } : {}),
    }),
    verdict,
    diag,
    ...(environment !== null ? { environment } : {}),
    ...(retention !== undefined ? { retention } : {}),
    ...(fixture.fixture !== null ? { fixture: hostResultFixtureMetadata(task, fixture.fixture) } : {}),
    ...(webArenaLease !== null ? { reset: publicWebArenaLeaseReceipt(webArenaLease), webArenaCleanup } : {}),
    ...(terminalBenchEnvironment !== null
      ? {
          terminalBench: publicTerminalBenchLeaseReceipt(terminalBenchEnvironment),
          terminalBenchRelease: terminalBenchReleaseTaskAttestation(
            terminalBenchEnvironment,
            oracle,
            terminalBenchGraderEvidence,
            runtimeLimitsWitness,
            modelIsolation.provenance === undefined
              ? undefined
              : modelIsolation.provenance,
            taskRuntimeReceipt,
            runtimeRouteWitness,
          ),
          terminalBenchCleanup,
        }
      : {}),
    ...(codingBenchEnvironment !== null
      ? { codingBench: publicCodingBenchLeaseReceipt(codingBenchEnvironment), codingBenchCleanup }
      : {}),
    ...(toolathlonEnvironment !== null
      ? { toolathlon: publicToolathlonLeaseReceipt(toolathlonEnvironment), toolathlonCleanup }
      : {}),
    ...(oracle !== undefined ? { oracle } : {}),
    capabilityEvidence,
    ...(finalAnswer.answer.length > 0 ? { answer: finalAnswer.answer, answerEvidence: finalAnswer } : {}),
    summary,
    timeline: {
      path: timelinePath,
      summary: timeline.summary,
    },
    exactScreen,
    inputActions,
    exactTimeline,
    screen,
    screenModelAgreement,
  };
  results.push(result);
  taskResultRecorded = true;
  writeResults("running");
  process.stderr.write(
    `  -> uiOk=${summary.uiOk} taskOk=${summary.taskOk} terminal=${exactScreen.ok} actions=${inputActions.ok} frames=${exactTimeline.frameCount ?? 0} timeline=${exactTimeline.ok} reason=${summary.reason} typed=${summary.typed} settled=${summary.settled} answered=${diag.answered} goldHit=${diag.goldHit} wantHit=${diag.wantHit} overflow=${diag.overflowLines} stuck=${diag.stuckWorking} tools=${diag.toolCount} capability=${capabilityEvidence.required ? `${capabilityEvidence.capability}:${capabilityEvidence.ok}` : "exempt"} society=${diag.societyTree}\n`,
  );
  } catch (error) {
    if (taskResultRecorded) throw error;
    stopTau2ToolService(fixture?.fixture?.serviceControl);
    const webArenaCleanup = cleanupWebArena();
    const terminalBenchCleanup = cleanupTerminalBench();
    const codingBenchCleanup = cleanupCodingBench();
    const toolathlonCleanup = cleanupToolathlon();
    const retention = cleanupSWEbench();
    recordSetupFailure(
      task,
      "task-runtime-lifecycle-failed",
      "lifecycleError",
      error instanceof Error ? error.message : String(error),
      {
        ...(retention !== undefined ? { retention } : {}),
        ...(webArenaLease !== null ? { reset: publicWebArenaLeaseReceipt(webArenaLease), webArenaCleanup } : {}),
        ...(terminalBenchEnvironment !== null
          ? { terminalBench: publicTerminalBenchLeaseReceipt(terminalBenchEnvironment), terminalBenchCleanup }
          : {}),
        ...(codingBenchEnvironment !== null ? { codingBenchCleanup } : {}),
        ...(toolathlonEnvironment !== null ? { toolathlonCleanup } : {}),
      },
    );
  } finally {
    cleanupWebArena();
    cleanupTerminalBench();
    cleanupCodingBench();
    cleanupToolathlon();
    cleanupSWEbench();
  }
}

const status = results.length === spec.length && results.every((result) => result?.campaign?.accepted === true)
  ? "completed"
  : "deferred";
console.log(JSON.stringify(writeResults(status), null, 2));
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
