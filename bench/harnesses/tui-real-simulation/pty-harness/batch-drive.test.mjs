import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { resolveTurnBudgetPolicy } from "./turn-budget.mjs";
import { isolationReceiptWaitMs } from "./model-isolation.mjs";
import { resolveStartupHandshakePolicy, startupOverheadBudgetMs } from "./startup-handshake.mjs";
import { LANE_SETUP_FAILURE_REASONS, serialBreakerVerdict } from "./batch-drive.mjs";

const STRICT_TASK_TOOL_CAP_FIXTURE = "163";

// The overhead the runner may legitimately spend OUTSIDE its turn, derived from
// the same policies the runner itself resolves. Asserting this rather than a
// literal keeps the two layers provably in agreement: the moment a startup wait
// grows, the kill timer grows with it.
const startupOverheadFor = (env) =>
  startupOverheadBudgetMs(resolveStartupHandshakePolicy(env), isolationReceiptWaitMs(env));
import {
  batchOuterTimeoutMs,
  batchOuterTimeoutForTask,
  benchmarkIdentityArguments,
  benchmarkRuntimeStatePaths,
  batchExecutionEvidenceComplete,
  batchResultIdentity,
  benchSocietyEnvForTask,
  bindExactScreenEvidence,
  campaignFingerprintKey,
  CAMPAIGN_TASK_STATE_KIND,
  classifyRunnerSetupCrash,
  createOneShotCleanup,
  durableCampaignResultFingerprint,
  effectiveModelIsolationPolicy,
  laneChildEnvironment,
  modelIsolationPolicy,
  openWebIsolationViolation,
  publishCaptureForRuntimePublication,
  readTuiRuntimeRouteWitness,
  readTerminalBenchReleaseStartupDiagnostic,
  readTerminalBenchReleaseTurnDiagnostic,
  resolveGradedFinalAnswer,
  resolveBatchCampaignId,
  strictTaskCapRedactedFailureProjection,
  strictTaskCapRuntimePublicationGate,
  withStrictTaskCapRuntimeInvariant,
  terminalBenchReleaseStartupFailure,
  terminalBenchReleaseTurnFailure,
  validateTerminalBenchRuntimeRouteWitness,
  TERMINAL_BENCH_RELEASE_STARTUP_DIAGNOSTIC_KIND,
  TERMINAL_BENCH_RELEASE_STARTUP_DIAGNOSTIC_SUFFIX,
  TERMINAL_BENCH_RELEASE_TURN_DIAGNOSTIC_KIND,
  TERMINAL_BENCH_RELEASE_TURN_DIAGNOSTIC_SUFFIX,
  TERMINAL_BENCH_RELEASE_GATE_ENV,
  TERMINAL_BENCH_RELEASE_MODEL_TOOLS,
  TUI_RUNTIME_ROUTE_WITNESS_KIND,
  OPEN_WEB_RESEARCH_MODEL_TOOLS,
  WEB_ARENA_MODEL_TOOLS,
} from "./batch-drive.mjs";
import { CAMPAIGN_ID_ENV } from "./campaign-integrity.mjs";
import { createNonPromotableRuntimeEvidenceFixture } from "./terminal-bench-release-runtime-evidence-fixture.mjs";
import {
  ANSWER_ONLY_TOOL_SENTINEL,
  CORE_MODEL_TOOLS,
  normalizeIsolationToolPolicy,
  parseIsolationListEnv,
} from "./model-isolation.mjs";
import { materialTaskEvidenceFingerprints, sha256Hex } from "./corpus-task-fingerprint.mjs";
import { createPtyCaptureWriter } from "./pty-capture-writer.mjs";
import { createPtyActionRecorder } from "./pty-action-log.mjs";
import { RELEASE_MODEL } from "./release-model-policy.mjs";
import { renderExactPtyTimelineWithXterm, writeXtermTimelineArtifact } from "./xterm-timeline.mjs";

const batchDrive = resolve(import.meta.dirname, "batch-drive.mjs");

test("width greater than one gives every lane the parent campaign UUID", () => {
  const campaignId = "123e4567-e89b-42d3-a456-426614174000";
  let generated = 0;
  const parent = resolveBatchCampaignId("result.json", {}, () => {
    generated += 1;
    return campaignId;
  });
  const first = laneChildEnvironment({ KEEP: "yes" }, parent, "result.lane-1.json");
  const second = laneChildEnvironment({ KEEP: "yes" }, parent, "result.lane-2.json");

  assert.equal(generated, 1);
  assert.equal(first[CAMPAIGN_ID_ENV], campaignId);
  assert.equal(second[CAMPAIGN_ID_ENV], campaignId);
  assert.equal(resolveBatchCampaignId(first.TUI_SIM_RESULT_BASENAME, first), campaignId);
  assert.equal(resolveBatchCampaignId(second.TUI_SIM_RESULT_BASENAME, second), campaignId);
  assert.equal(first.TUI_SIM_BATCH_WIDTH, "1");
  assert.equal(first.KEEP, "yes");
});

test("GAIA route evidence is read from the runtime-owned provider dispatch witness", (t) => {
  const root = realpathSync(mkdtempSync(resolve(tmpdir(), "omega-runtime-route-")));
  const witnessPath = resolve(root, "runtime-provider-route-witness.json");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const campaignId = "123e4567-e89b-42d3-a456-426614174000";
  writeFileSync(witnessPath, `${JSON.stringify({
    kind: TUI_RUNTIME_ROUTE_WITNESS_KIND,
    phase: "pre-provider",
    source: "live-controller-constructed-route",
    campaignId,
    route: {
      backend: "codex",
      provider: "openai",
      providerId: "openai",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      providerSource: "explicit",
      authMode: "oauth",
    },
  })}\n`, { mode: 0o600 });

  const route = readTuiRuntimeRouteWitness(witnessPath, {
    campaignId,
    backend: "codex",
    model: "gpt-5.6-sol",
    effort: "high",
  });
  assert.equal(route.valid, true);
  assert.equal(route.campaignId, campaignId);
  assert.equal(route.provider, "openai");
  assert.match(route.sha256, /^[a-f0-9]{64}$/u);
  assert.equal(readTuiRuntimeRouteWitness(witnessPath, {
    campaignId,
    backend: "codex",
    model: "different-model",
    effort: "high",
  }).valid, false);
  // The gate stays strict on the requested backend itself: a campaign that declared the RESOLVED
  // vendor name must not validate against a witness attesting the requested alias.
  assert.equal(readTuiRuntimeRouteWitness(witnessPath, {
    campaignId,
    backend: "openai",
    model: "gpt-5.6-sol",
    effort: "high",
  }).valid, false);
  // A campaign that never declared a model/effort has nothing to bind those fields against: the
  // witness still attests the fully-resolved identity, and validity rests on the campaign id and
  // the requested backend. Declaring EITHER field re-arms its strict equality check.
  assert.equal(readTuiRuntimeRouteWitness(witnessPath, {
    campaignId,
    backend: "codex",
  }).valid, true);
  assert.equal(readTuiRuntimeRouteWitness(witnessPath, {
    campaignId,
    backend: "codex",
    model: "different-model",
  }).valid, false);
  assert.equal(readTuiRuntimeRouteWitness(witnessPath, {
    campaignId,
    backend: "codex",
    effort: "low",
  }).valid, false);
});

function boundTask(id = "campaign-task") {
  const task = {
    id,
    family: "fixture",
    category: "research",
    prompt: `Return the public observation for ${id}.`,
  };
  return {
    ...task,
    fingerprints: materialTaskEvidenceFingerprints(task, "ab".repeat(32)),
  };
}

function durableResult(task, rawName, rawBytes) {
  return {
    id: task.id,
    ...batchResultIdentity(task),
    campaign: {
      kind: CAMPAIGN_TASK_STATE_KIND,
      selected: true,
      setup_failed: false,
      preflight_failed: false,
      provider_attempted: true,
      executed: true,
      evaluator_ran: true,
      accepted: true,
      retryable: false,
      deferred: false,
      provider: { backend: "codex", mock: false },
      raw_pty: {
        path: rawName,
        sizeBytes: Buffer.byteLength(rawBytes),
        sha256: sha256Hex(rawBytes),
      },
    },
    verdict: { ok: true, submitEchoed: true },
    diag: { providerError: false, answered: true },
    summary: { taskOk: false, reason: "task-failed" },
  };
}

test("dynamic Tau2 outer timeout uses the configured maximum turn count", () => {
  assert.equal(batchOuterTimeoutMs(120_000, 1, "32"), 120_000 * 32 + 45_000);
});

test("static conversations use their prompt count for the outer timeout", () => {
  assert.equal(batchOuterTimeoutMs(2_000, 3), 2_000 * 3 + 45_000);
});

test("the outer kill timer covers the runner's whole per-turn budget ceiling", () => {
  // REGRESSION. The runner's per-turn budget is a policy that may run past the
  // nominal task timeout (it slides forward while the terminal is still painting
  // new content, up to a hard ceiling). The supervisor previously hard-coded
  // `inner === nominal`, so spawnSync would SIGKILL the runner mid-turn, destroy
  // the capture and the JSON verdict, and turn a finishable attempt into a
  // runner crash. The two layers must read ONE policy.
  const env = { TUI_SIM_TURN_BUDGET_CEILING_FACTOR: "1.5" };
  const overhead = startupOverheadFor(env);
  assert.equal(batchOuterTimeoutForTask(230_000, 1, undefined, env), 345_000 + overhead);
  assert.ok(batchOuterTimeoutForTask(230_000, 1, undefined, env) > 230_000 + 45_000);
  // Extension disabled (ceiling factor 1) reproduces the historical TURN sizing
  // exactly; only the out-of-turn overhead differs, and only upward.
  assert.equal(
    batchOuterTimeoutForTask(230_000, 1, undefined, { TUI_SIM_TURN_BUDGET_CEILING_FACTOR: "1" }),
    batchOuterTimeoutMs(230_000, 1, undefined, overhead),
  );
  // An unbounded task stays unbounded.
  assert.equal(batchOuterTimeoutForTask(0, 1, "32", env), undefined);
  // Multi-turn conversations scale by the ceiling too.
  assert.equal(batchOuterTimeoutForTask(120_000, 1, "32", env), 180_000 * 32 + overhead);
});

test("benchmark runtime memory and sessions stay outside the model workspace", () => {
  const paths = benchmarkRuntimeStatePaths(
    "/release/run/.private/task-1",
    "/release/run/workspaces/task-1",
  );
  assert.deepEqual(paths, {
    root: "/release/run/.private/task-1/runtime-state",
    memoryStore: "/release/run/.private/task-1/runtime-state/.omega/chat-memory.json",
    sessionStore: "/release/run/.private/task-1/runtime-state/.omega/chat-sessions.json",
  });
  assert.throws(
    () => benchmarkRuntimeStatePaths(
      "/release/run/workspaces/task-1/private",
      "/release/run/workspaces/task-1",
    ),
    /outside the model workspace/,
  );
  assert.deepEqual(benchmarkIdentityArguments("task-1", paths), [
    "--solo",
    // The harness answers the first-run directory-trust ceremony for the workspace it created. A PTY
    // run has no human to make the gesture the ceremony requires, and without this every task in a
    // fresh workspace times out at the overlay with `setup-command-never-echoed`.
    "--trust-directory",
    "trusted",
    "--session",
    "task-1-session",
    "--project",
    "task-1-project",
    "--memory-store",
    paths.memoryStore,
    "--session-store",
    paths.sessionStore,
  ]);
});

test("non-positive per-turn timeout leaves the runner without an outer timeout", () => {
  assert.equal(batchOuterTimeoutMs(0, 1, "32"), undefined);
  assert.equal(batchOuterTimeoutMs(-1, 1, "32"), undefined);
});

test("release route accepts an isolated execution attestation without calling it verified parity", () => {
  const accountBindingSha256 = "a".repeat(64);
  const taskId = "attested-task";
  const taskBindingSha256 = "b".repeat(64);
  const route = validateTerminalBenchRuntimeRouteWitness(
    createNonPromotableRuntimeEvidenceFixture({
      accountBindingSha256,
      taskId,
      taskBindingSha256,
      executionAttestation: true,
    }),
    { accountBindingSha256, taskId, taskBindingSha256, testOnly: true },
  );

  assert.equal(route.agentExecution.kind, "executed-unverified");
  assert.equal(route.agentExecution.protocol, "omega-alpha-parity-execution-attestation/v2");
  assert.match(route.agentExecution.fingerprint, /^[a-f0-9]{64}$/u);
  assert.equal(route.canonicalEvidence.agentParity, undefined);
  assert.equal(
    route.canonicalEvidence.agentExecutionAttestation.verifier.result.status,
    "unverified",
  );
});

test("release route preserves an explicit empty public requirement-evidence state", () => {
  const accountBindingSha256 = "a".repeat(64);
  const taskId = "attested-empty-task";
  const taskBindingSha256 = "b".repeat(64);
  const route = validateTerminalBenchRuntimeRouteWitness(
    createNonPromotableRuntimeEvidenceFixture({
      accountBindingSha256,
      taskId,
      taskBindingSha256,
      executionAttestation: true,
      emptyExecutionRequirementEvidence: true,
    }),
    { accountBindingSha256, taskId, taskBindingSha256, testOnly: true },
  );

  assert.equal(route.agentExecution.kind, "executed-unverified");
  assert.equal(route.agentExecution.protocol, "omega-alpha-parity-execution-attestation/v2");
  assert.equal(
    route.canonicalEvidence.agentExecutionAttestation.verifier.result.withheldReason,
    "no_public_requirement_evidence",
  );
  assert.deepEqual(
    route.canonicalEvidence.agentExecutionAttestation.verifier.result.requirementEvidence,
    [],
  );
});

test("release route keeps organ operations without inflating completed main turns", () => {
  const accountBindingSha256 = "a".repeat(64);
  const taskId = "attested-organ-task";
  const taskBindingSha256 = "b".repeat(64);
  const route = validateTerminalBenchRuntimeRouteWitness(
    createNonPromotableRuntimeEvidenceFixture({
      accountBindingSha256,
      taskId,
      taskBindingSha256,
      operationCount: 2,
      organOperationCount: 1,
      executionAttestation: true,
    }),
    { accountBindingSha256, taskId, taskBindingSha256, testOnly: true },
  );

  assert.equal(route.canonicalEvidence.runtime.providerOperations.operationCount, 3);
  assert.equal(route.canonicalEvidence.runtime.observations.completedModelTurns, 2);
  assert.deepEqual(
    route.canonicalEvidence.runtime.providerOperations.attempts.map((attempt) => attempt.role),
    ["main-turn", "main-turn", "main-turn", "organ"],
  );
});

test("release route rejects a forged execution-attestation fingerprint", () => {
  const accountBindingSha256 = "a".repeat(64);
  const taskId = "attested-task";
  const taskBindingSha256 = "b".repeat(64);
  const evidence = createNonPromotableRuntimeEvidenceFixture({
    accountBindingSha256,
    taskId,
    taskBindingSha256,
    executionAttestation: true,
  });
  evidence.agentExecutionAttestation.executionFingerprint = "f".repeat(64);

  assert.throws(
    () => validateTerminalBenchRuntimeRouteWitness(evidence, {
      accountBindingSha256,
      taskId,
      taskBindingSha256,
      testOnly: true,
    }),
    /execution attestation|fingerprint|runtime active-route witness/i,
  );
});

test("release startup failure reports the private redacted controller cause before missing witnesses", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-release-startup-failure-"));
  const privateDir = resolve(root, ".private");
  mkdirSync(privateDir, { mode: 0o700 });
  const runtimeWitness = resolve(privateDir, "runtime-limits.json");
  const diagnosticPath = `${runtimeWitness}${TERMINAL_BENCH_RELEASE_STARTUP_DIAGNOSTIC_SUFFIX}`;
  writeFileSync(diagnosticPath, `${JSON.stringify({
    kind: TERMINAL_BENCH_RELEASE_STARTUP_DIAGNOSTIC_KIND,
    stage: "startup.error",
    detail: "Error: Docker hard-isolation preflight failed",
  })}\n`, { mode: 0o600 });
  try {
    assert.equal(readTerminalBenchReleaseStartupDiagnostic(runtimeWitness)?.value.detail,
      "Error: Docker hard-isolation preflight failed",
    );
    assert.equal(terminalBenchReleaseStartupFailure({
      why: "isolation-not-activated",
      isolationError: "generic missing receipt",
    }, runtimeWitness),
      "Terminal-Bench TUI startup failed before a model call: Error: Docker hard-isolation preflight failed",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("release startup failure falls back to the runner isolation reason without a diagnostic", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-release-startup-fallback-"));
  try {
    const runtimeWitness = resolve(root, "runtime-limits.json");
    assert.equal(terminalBenchReleaseStartupFailure({
      why: "isolation-not-activated",
      isolationError: "Omega did not activate benchmark Docker isolation",
    }, runtimeWitness),
      "Terminal-Bench TUI startup failed before a model call: Omega did not activate benchmark Docker isolation",
    );
    assert.equal(terminalBenchReleaseStartupFailure({ why: "timeout" }, runtimeWitness), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("release witness failure after Terminal-Bench lease creation cleans the owned lease once", () => {
  const lease = {
    leaseId: "omega-terminal-bench-task-lease",
    nonce: "lease-nonce",
  };
  const cleanupCalls = [];
  const cleanupTerminalBench = createOneShotCleanup(() => {
    cleanupCalls.push(lease);
    return { ok: true, leaseId: lease.leaseId, destroyedAt: "2026-07-22T00:00:00.000Z" };
  });
  let recordedCleanup;

  try {
    // This is the state immediately after successful persistent lease creation.
    assert.equal(lease.leaseId, "omega-terminal-bench-task-lease");
    throw new Error("Terminal-Bench release mode requires a runtime limits witness");
  } catch (error) {
    assert.match(String(error), /runtime limits witness/u);
    recordedCleanup = cleanupTerminalBench();
  } finally {
    // The task-lifecycle finally must be safe after the failure handler records
    // the cleanup receipt as part of the deferred result evidence.
    cleanupTerminalBench();
  }

  assert.deepEqual(cleanupCalls, [lease]);
  assert.deepEqual(recordedCleanup, {
    ok: true,
    leaseId: lease.leaseId,
    destroyedAt: "2026-07-22T00:00:00.000Z",
  });
  assert.strictEqual(cleanupTerminalBench(), recordedCleanup);
});

test("release turn failure reports the private redacted controller cause before missing witnesses", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-release-turn-failure-"));
  const privateDir = resolve(root, ".private");
  mkdirSync(privateDir, { mode: 0o700 });
  const runtimeWitness = resolve(privateDir, "runtime-limits.json");
  const diagnosticPath = `${runtimeWitness}${TERMINAL_BENCH_RELEASE_TURN_DIAGNOSTIC_SUFFIX}`;
  writeFileSync(diagnosticPath, `${JSON.stringify({
    kind: TERMINAL_BENCH_RELEASE_TURN_DIAGNOSTIC_KIND,
    stage: "turn.error",
    detail: "Error: provider route failed",
  })}\n`, { mode: 0o600 });
  try {
    assert.equal(readTerminalBenchReleaseTurnDiagnostic(runtimeWitness)?.value.detail,
      "Error: provider route failed",
    );
    assert.equal(terminalBenchReleaseTurnFailure(runtimeWitness),
      "Terminal-Bench TUI turn failed before benchmark completion: Error: provider route failed",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("WebArena isolation exposes both bounded browser data-query tools", () => {
  assert.ok(WEB_ARENA_MODEL_TOOLS.includes("browser_table_aggregate"));
  assert.ok(WEB_ARENA_MODEL_TOOLS.includes("browser_dom_query"));
  assert.equal(WEB_ARENA_MODEL_TOOLS.includes("terminal_exec"), false);
});

test("batch execution requires exact terminal evidence bound to the accepted raw PTY bytes", () => {
  const rawPty = {
    sizeBytes: 1234,
    sha256: "a".repeat(64),
  };
  const rendered = {
    ok: true,
    capture: {
      rawBytes: 1234,
      rawSha256: "a".repeat(64),
    },
  };
  const bound = bindExactScreenEvidence(rendered, rawPty);
  const inputActions = { ok: true };
  const exactTimeline = { ok: true };
  assert.equal(bound.captureBound, true);
  assert.equal(bound.ok, true);
  assert.equal(batchExecutionEvidenceComplete({ status: 0 }, rawPty, bound, inputActions, exactTimeline), true);
  assert.equal(batchExecutionEvidenceComplete(
    { status: 0 },
    rawPty,
    bound,
    inputActions,
    exactTimeline,
    { ok: false, reason: "strict-task-cap-runtime-violation" },
  ), false);

  const wrongCapture = bindExactScreenEvidence({
    ...rendered,
    capture: { ...rendered.capture, rawSha256: "b".repeat(64) },
  }, rawPty);
  assert.equal(wrongCapture.captureBound, false);
  assert.equal(wrongCapture.ok, false);
  assert.equal(batchExecutionEvidenceComplete({ status: 0 }, rawPty, wrongCapture, inputActions, exactTimeline), false);
  assert.equal(batchExecutionEvidenceComplete({ status: 0 }, rawPty, { ok: false }, inputActions, exactTimeline), false);
  assert.equal(batchExecutionEvidenceComplete({ status: 0 }, rawPty, undefined, inputActions, exactTimeline), false);
  assert.equal(batchExecutionEvidenceComplete({ status: 0 }, rawPty, bound, { ok: false }, exactTimeline), false);
  assert.equal(batchExecutionEvidenceComplete({ status: 0 }, rawPty, bound, undefined, exactTimeline), false);
  assert.equal(batchExecutionEvidenceComplete({ status: 0 }, rawPty, bound, inputActions, { ok: false }), false);
  assert.equal(batchExecutionEvidenceComplete({ status: 0 }, rawPty, bound, inputActions, undefined), false);
  assert.equal(batchExecutionEvidenceComplete({ status: 1 }, rawPty, bound, inputActions, exactTimeline), false);
  assert.equal(batchExecutionEvidenceComplete({ status: 0, error: new Error("runner failed") }, rawPty, bound, inputActions, exactTimeline), false);
});

test("batch results copy only verified material identity and reject payload drift", () => {
  const sourceCorpusSha256 = "ab".repeat(32);
  const task = {
    id: "bound-task",
    family: "fixture",
    category: "research",
    turns: ["Return the public result."],
    evaluator: { answer: "EVALUATOR_ONLY_SECRET" },
  };
  const boundTask = {
    ...task,
    fingerprints: materialTaskEvidenceFingerprints(task, sourceCorpusSha256),
  };

  assert.deepEqual(batchResultIdentity(boundTask), { fingerprints: boundTask.fingerprints });
  assert.equal(JSON.stringify(batchResultIdentity(boundTask)).includes("EVALUATOR_ONLY_SECRET"), false);
  assert.throws(
    () => batchResultIdentity({ ...boundTask, turns: ["A stale replacement payload."] }),
    /material-task-fingerprint-mismatch/u,
  );
  assert.throws(() => batchResultIdentity(task), /missing-fingerprints/u);
  assert.deepEqual(batchResultIdentity(task, { allowLegacyUnbound: true }), {});
});

test("benchmark-owned arguments cannot override provider or model selection", () => {
  const source = readFileSync(batchDrive, "utf8");
  assert.match(source, /"--backend"/u);
  assert.match(source, /"--model"/u);
  assert.match(source, /String\(arg\)\.split\("="/u);
});

test("validated operator model reaches the batch while task-owned model overrides stay blocked", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-batch-model-policy-"));
  try {
    const specPath = resolve(root, "spec.json");
    const task = boundTask("model-policy-task");
    writeFileSync(specPath, `${JSON.stringify([task], null, 2)}\n`);
    const env = {
      ...process.env,
      TUI_SIM_BACKEND: "codex",
      TUI_SIM_EFFORT: "xhigh",
      TUI_SIM_REQUIRED_MODEL: RELEASE_MODEL,
      TUI_SIM_REQUIRED_EFFORT: "xhigh",
      TUI_SIM_FIXTURE_PLAN_ONLY: "1",
      TUI_SIM_RUN_DIR: resolve(root, "run"),
      TUI_SIM_WORKSPACE_DIR: resolve(root, "workspaces"),
    };
    const allowed = spawnSync(process.execPath, [batchDrive, specPath, "policy", "--model", RELEASE_MODEL], {
      encoding: "utf8",
      env,
    });
    assert.equal(allowed.status, 0, allowed.stderr || allowed.stdout);
    assert.equal(JSON.parse(allowed.stdout).status, "fixture-plan");

    const overridePayload = {
      id: "task-model-override",
      family: "fixture",
      category: "research",
      prompt: "Return a public observation.",
      extra: ["--model", "different-model"],
    };
    const overrideTask = {
      ...overridePayload,
      fingerprints: materialTaskEvidenceFingerprints(overridePayload, "ab".repeat(32)),
    };
    const overrideSpecPath = resolve(root, "override-spec.json");
    writeFileSync(overrideSpecPath, `${JSON.stringify([overrideTask], null, 2)}\n`);
    const blocked = spawnSync(process.execPath, [batchDrive, overrideSpecPath, "blocked", "--model", RELEASE_MODEL], {
      encoding: "utf8",
      env: { ...env, TUI_SIM_RUN_DIR: resolve(root, "blocked-run") },
    });
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /task task-model-override extra arguments cannot override benchmark isolation state with --model/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("strict task-cap topology fails before batch isolation or provisioning at every lane width", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-batch-strict-cap-preflight-"));
  try {
    const specPath = resolve(root, "multi-turn-spec.json");
    writeFileSync(specPath, `${JSON.stringify([{
      id: "strict-cap-multi-turn",
      family: "fixture",
      category: "research",
      turns: ["first", "second"],
    }], null, 2)}\n`);
    for (const width of ["1", "2"]) {
      const runDir = resolve(root, `run-${width}`);
      const workspaceDir = resolve(root, `workspaces-${width}`);
      const run = spawnSync(process.execPath, [batchDrive, specPath, `strict-cap-${width}`], {
        encoding: "utf8",
        env: {
          ...process.env,
          TUI_SIM_STRICT_TASK_TOOL_CAP: "1",
          OMEGA_MAX_TOOL_CALLS_PER_TURN: STRICT_TASK_TOOL_CAP_FIXTURE,
          OMEGA_TOOL_REPETITION_GUARD: "enforce",
          TUI_SIM_MAX_CONTINUATIONS: "0",
          TUI_SIM_CONTINUATIONS: "0",
          TUI_SIM_TURN_FINALIZE: "0",
          TUI_SIM_BATCH_WIDTH: width,
          TUI_SIM_RUN_DIR: runDir,
          TUI_SIM_WORKSPACE_DIR: workspaceDir,
        },
      });
      assert.notEqual(run.status, 0);
      assert.match(String(run.stderr), /single-prompt run-task\.mjs topology/u);
      assert.equal(existsSync(runDir), false);
      assert.equal(existsSync(workspaceDir), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("strict task-cap preflight rejects an active schedule copied from a task seed", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-batch-strict-schedule-preflight-"));
  try {
    const seed = resolve(root, "seed");
    mkdirSync(resolve(seed, ".omega"), { recursive: true });
    writeFileSync(resolve(seed, ".omega", "scheduled-tasks.json"), JSON.stringify([{
      id: "seeded-extra-turn",
      prompt: "must never run",
      trigger: { kind: "once", at: 1 },
      status: "pending",
      createdAt: 1,
      fireCount: 0,
    }]));
    const specPath = resolve(root, "seeded-schedule-spec.json");
    writeFileSync(specPath, `${JSON.stringify([{
      id: "strict-cap-seeded-schedule",
      family: "fixture",
      category: "research",
      prompt: "one prompt",
      seed,
    }], null, 2)}\n`);
    const runDir = resolve(root, "run");
    const workspaceDir = resolve(root, "workspaces");
    const run = spawnSync(process.execPath, [batchDrive, specPath, "strict-cap-seeded-schedule"], {
      encoding: "utf8",
      env: {
        ...process.env,
        TUI_SIM_STRICT_TASK_TOOL_CAP: "1",
        OMEGA_MAX_TOOL_CALLS_PER_TURN: STRICT_TASK_TOOL_CAP_FIXTURE,
        OMEGA_TOOL_REPETITION_GUARD: "enforce",
        TUI_SIM_MAX_CONTINUATIONS: "0",
        TUI_SIM_CONTINUATIONS: "0",
        TUI_SIM_TURN_FINALIZE: "0",
        TUI_SIM_RUN_DIR: runDir,
        TUI_SIM_WORKSPACE_DIR: workspaceDir,
      },
    });
    assert.notEqual(run.status, 0);
    assert.match(String(run.stderr), /active persisted schedule/u);
    assert.equal(existsSync(runDir), false);
    assert.equal(existsSync(workspaceDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("durable completion requires accepted non-mock submission evidence and an intact raw capture", async () => {
  const root = mkdtempSync(join(tmpdir(), "omega-batch-durable-result-"));
  try {
    const resultPath = resolve(root, "result.json");
    const task = boundTask();
    const rawName = "campaign-task.raw";
    const rawBytes = "raw PTY bytes\n";
    writeFileSync(resolve(root, rawName), rawBytes);
    const result = durableResult(task, rawName, rawBytes);

    assert.equal(durableCampaignResultFingerprint(result, resultPath), campaignFingerprintKey(task));
    assert.equal(durableCampaignResultFingerprint({
      ...result,
      campaign: { ...result.campaign, provider: { backend: "echo", mock: true } },
    }, resultPath), undefined);
    assert.equal(durableCampaignResultFingerprint({
      ...result,
      diag: { providerError: true },
      summary: { reason: "provider-error" },
    }, resultPath), undefined);
    assert.equal(durableCampaignResultFingerprint({
      ...result,
      campaign: { ...result.campaign, setup_failed: true },
    }, resultPath), undefined);

    writeFileSync(resolve(root, rawName), "tampered raw PTY bytes\n");
    assert.equal(durableCampaignResultFingerprint(result, resultPath), undefined);

    const locatorName = "campaign-task-locator.raw";
    const locatorPath = resolve(root, locatorName);
    const exactBytes = "segmented exact PTY bytes\n".repeat(100);
    const writer = createPtyCaptureWriter(locatorPath, {
      blobStorePath: resolve(root, ".pty-capture-blobs"),
      compatibilityRawBytes: 0,
      segmentRawBytes: 128,
    });
    writer.append(exactBytes);
    const finalized = await writer.finalize();
    const locatorResult = durableResult(task, locatorName, exactBytes);
    locatorResult.campaign.raw_pty.format = "omega-pty-capture";
    assert.equal(durableCampaignResultFingerprint(locatorResult, resultPath), campaignFingerprintKey(task));

    const actionsPath = `${locatorPath}.actions.jsonl`;
    const actionRecorder = createPtyActionRecorder(actionsPath);
    actionRecorder.append({ type: "process_spawn" });
    actionRecorder.append({ type: "pty_input", dataBase64: "DQ==" });
    const actionReceipt = actionRecorder.finalize(finalized);
    const evidenceV2 = structuredClone(locatorResult);
    evidenceV2.campaign.evidence_version = 2;
    evidenceV2.campaign.raw_actions = {
      ...actionReceipt,
      path: `${locatorName}.actions.jsonl`,
      captureBound: true,
    };
    assert.equal(durableCampaignResultFingerprint(evidenceV2, resultPath), campaignFingerprintKey(task));

    const timelinePath = `${locatorPath}.xterm-timeline.json.gz`;
    const timeline = await renderExactPtyTimelineWithXterm(locatorPath, actionsPath, { columns: 40, rows: 8 });
    const timelineReceipt = writeXtermTimelineArtifact(timelinePath, timeline);
    const evidenceV3 = structuredClone(evidenceV2);
    evidenceV3.campaign.evidence_version = 3;
    evidenceV3.campaign.raw_timeline = {
      artifact: `${locatorName}.xterm-timeline.json.gz`,
      receipt: timelineReceipt,
    };
    assert.equal(durableCampaignResultFingerprint(evidenceV3, resultPath), campaignFingerprintKey(task));

    const timelineBytes = Buffer.from(readFileSync(timelinePath));
    timelineBytes[timelineBytes.length - 1] ^= 1;
    writeFileSync(timelinePath, timelineBytes);
    assert.equal(durableCampaignResultFingerprint(evidenceV3, resultPath), undefined);
    writeXtermTimelineArtifact(timelinePath, timeline);

    const actionLines = readFileSync(actionsPath, "utf8").trim().split("\n");
    const modified = JSON.parse(actionLines[1]);
    modified.dataBase64 = "dGFtcGVyZWQ=";
    actionLines[1] = JSON.stringify(modified);
    writeFileSync(actionsPath, `${actionLines.join("\n")}\n`);
    assert.equal(durableCampaignResultFingerprint(evidenceV2, resultPath), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("strict task-cap publication requires the validated runtime witness before reuse", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-batch-strict-witness-gate-"));
  try {
    const resultPath = resolve(root, "result.json");
    const rawName = "strict-task.raw";
    const rawBytes = "strict task PTY evidence\n";
    const task = boundTask("strict-witness-task");
    const result = durableResult(task, rawName, rawBytes);
    const strictEnv = {
      TUI_SIM_STRICT_TASK_TOOL_CAP: "1",
      OMEGA_MAX_TOOL_CALLS_PER_TURN: "3",
    };
    writeFileSync(resolve(root, rawName), rawBytes);

    const refused = strictTaskCapRuntimePublicationGate({
      ...result.verdict,
      why: "turn-settled",
      strictTaskCapRuntimeInvariant: false,
      strictTaskToolCapWitnessViolation: "strict-task-tool-cap-witness-missing",
    }, strictEnv);
    assert.deepEqual(refused, {
      ok: false,
      reason: "strict-task-cap-runtime-violation",
      strictTaskCapFailureClass: "strict-task-tool-cap-witness-missing",
    });
    assert.equal(durableCampaignResultFingerprint(result, resultPath, strictEnv), undefined);

    result.verdict = {
      ...result.verdict,
      strictTaskCapRuntimeInvariant: true,
      strictTaskToolCapWitness: {
        protocol: "omega-strict-task-tool-cap/v1",
        limit: 3,
        admitted: 1,
        remaining: 2,
        deniedResultCount: 2,
      },
    };
    assert.equal(
      durableCampaignResultFingerprint(result, resultPath, strictEnv),
      campaignFingerprintKey(task),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("strict task-cap success propagates its runtime invariant to diagnostics and summary", () => {
  const verdict = { strictTaskCapRuntimeInvariant: true };
  assert.deepEqual(withStrictTaskCapRuntimeInvariant({ source: "diagnose" }, verdict), {
    source: "diagnose",
    strictTaskCapRuntimeInvariant: true,
  });
  assert.deepEqual(withStrictTaskCapRuntimeInvariant({ taskOk: true }, verdict), {
    taskOk: true,
    strictTaskCapRuntimeInvariant: true,
  });
  const untouched = { taskOk: true };
  assert.equal(withStrictTaskCapRuntimeInvariant(untouched, {}), untouched);
});

test("strict task-cap publication exposes only exact allowlisted failure classes", () => {
  const strictEnv = {
    TUI_SIM_STRICT_TASK_TOOL_CAP: "1",
    OMEGA_MAX_TOOL_CALLS_PER_TURN: "3",
  };
  const knownWitnessReasons = [
    "strict-task-tool-cap-witness-missing",
    "strict-task-tool-cap-witness-invalid",
    "strict-task-tool-cap-witness-mismatched",
    "strict-task-tool-cap-witness-over-limit",
  ];
  const knownSchedulerReasons = [
    "scheduler-store-mutated",
    "scheduler-store-unsafe",
    "scheduler-store-oversize",
    "scheduler-store-unreadable",
    "scheduler-store-raced",
    "scheduler-store-invalid",
  ];
  const cases = [
    ...knownWitnessReasons.map((reason) => ({
      verdict: { strictTaskToolCapWitnessViolation: reason },
      expected: reason,
    })),
    ...knownSchedulerReasons.map((reason) => ({
      verdict: { runtimeViolation: reason },
      expected: reason,
    })),
    {
      verdict: {
        strictTaskToolCapWitnessViolation: "strict-task-tool-cap-witness-invalid",
        runtimeViolation: "scheduler-store-mutated",
      },
      expected: "strict-task-tool-cap-witness-invalid",
    },
    {
      verdict: {
        strictTaskToolCapWitnessViolation: "unknown-witness-class",
        runtimeViolation: "scheduler-store-mutated",
      },
      expected: "scheduler-store-mutated",
    },
    { verdict: { runtimeViolation: "scheduler-store-mutated-with-private-detail" }, expected: "unclassified" },
    { verdict: {}, expected: "unclassified" },
  ];

  for (const { verdict: failure, expected } of cases) {
    const verdict = {
      ok: false,
      why: "strict-task-cap-runtime-violation",
      strictTaskCapRuntimeInvariant: false,
      ...failure,
    };
    const publication = strictTaskCapRuntimePublicationGate(verdict, strictEnv);
    const projection = strictTaskCapRedactedFailureProjection(verdict, publication);

    assert.equal(publication.strictTaskCapFailureClass, expected);
    assert.equal(projection.verdict.strictTaskCapRuntimeInvariant, false);
    assert.equal(projection.verdict.strictTaskCapFailureClass, expected);
    assert.equal(projection.diag.strictTaskCapRuntimeInvariant, false);
    assert.equal(projection.diag.strictTaskCapFailureClass, expected);
    assert.equal(projection.summary.strictTaskCapRuntimeInvariant, false);
    assert.equal(projection.summary.strictTaskCapFailureClass, expected);
  }
});

test("strict task-cap publication failure exposes no transcript, answer, or artifact paths", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-batch-strict-redaction-"));
  try {
    const secret = "PRIVATE_TRANSCRIPT_AND_ANSWER_SENTINEL";
    const privateOut = resolve(root, "private", "session.raw");
    const publicOut = resolve(root, "public.raw");
    mkdirSync(resolve(root, "private"));
    writeFileSync(privateOut, secret);
    writeFileSync(`${privateOut}.txt`, secret);
    const verdict = {
      ok: true,
      why: "turn-settled",
      out: `/private/${secret}.raw`,
      answer: secret,
      turns: [{ answer: secret, rawPath: `/public/${secret}.raw` }],
      actions: { path: `/private/${secret}.actions.jsonl` },
      strictTaskCapRuntimeInvariant: false,
      strictTaskToolCapWitnessViolation: secret,
      runtimeViolation: secret,
    };
    const publication = strictTaskCapRuntimePublicationGate(verdict, {
      TUI_SIM_STRICT_TASK_TOOL_CAP: "1",
      OMEGA_MAX_TOOL_CALLS_PER_TURN: "3",
    });
    const projection = strictTaskCapRedactedFailureProjection(verdict, publication);

    assert.equal(publishCaptureForRuntimePublication(privateOut, publicOut, publication), false);
    assert.equal(existsSync(publicOut), false);
    assert.equal(existsSync(`${publicOut}.txt`), false);
    assert.deepEqual(Object.keys(projection).sort(), ["diag", "summary", "verdict"]);
    assert.deepEqual(projection.verdict, {
      ok: false,
      why: "strict-task-cap-runtime-violation",
      strictTaskCapRuntimeInvariant: false,
      strictTaskCapFailureClass: "unclassified",
    });
    assert.equal(projection.diag.strictTaskCapRuntimeInvariant, false);
    assert.equal(projection.diag.strictTaskCapFailureClass, "unclassified");
    assert.equal(projection.summary.strictTaskCapRuntimeInvariant, false);
    assert.equal(projection.summary.strictTaskCapFailureClass, "unclassified");
    const serialized = JSON.stringify(projection);
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes(".raw"), false);
    assert.equal(serialized.includes("answer"), false);
    assert.equal(serialized.includes("timeline"), false);
    assert.equal(serialized.includes("capability"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("batch-drive resumes an exact durable task result before provisioning execution state", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-batch-resume-"));
  try {
    const runDir = resolve(root, "run");
    const workspaceDir = resolve(root, "workspaces");
    const specPath = resolve(root, "spec.json");
    const resultPath = resolve(runDir, "result.json");
    const rawName = "resume-task.raw";
    const rawBytes = "durable raw PTY evidence\n";
    const task = boundTask("resume-task");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(specPath, `${JSON.stringify([task], null, 2)}\n`);
    writeFileSync(resolve(runDir, rawName), rawBytes);
    writeFileSync(resultPath, `${JSON.stringify({
      label: "resume",
      runDir,
      status: "running",
      results: [durableResult(task, rawName, rawBytes)],
    }, null, 2)}\n`);

    const run = spawnSync(process.execPath, [batchDrive, specPath, "resume"], {
      encoding: "utf8",
      env: {
        ...process.env,
        TUI_SIM_BACKEND: "codex",
        TUI_SIM_MODEL_ISOLATION: "disabled-for-test",
        TUI_SIM_RUN_DIR: runDir,
        TUI_SIM_WORKSPACE_DIR: workspaceDir,
      },
    });

    assert.equal(run.status, 0, run.stderr || run.stdout);
    const output = JSON.parse(run.stdout);
    assert.equal(output.status, "completed");
    assert.equal(output.results.length, 1);
    assert.equal(output.results[0].campaign.resumed, true);
    assert.equal(output.runDir, undefined);
    assert.equal(output.results[0].campaign.raw_pty, undefined);
    assert.equal(existsSync(workspaceDir), false);
    const publicResult = JSON.parse(readFileSync(resultPath, "utf8"));
    assert.deepEqual(publicResult, output);
    const privateResult = JSON.parse(readFileSync(resolve(runDir, ".private", "result.json"), "utf8"));
    assert.equal(privateResult.status, "completed");
    assert.equal(privateResult.runDir, runDir);
    assert.equal(privateResult.results[0].campaign.raw_pty.path, rawName);

    const resumedFromPrivate = spawnSync(process.execPath, [batchDrive, specPath, "resume"], {
      encoding: "utf8",
      env: {
        ...process.env,
        TUI_SIM_BACKEND: "codex",
        TUI_SIM_MODEL_ISOLATION: "disabled-for-test",
        TUI_SIM_RUN_DIR: runDir,
        TUI_SIM_WORKSPACE_DIR: workspaceDir,
      },
    });
    assert.equal(resumedFromPrivate.status, 0, resumedFromPrivate.stderr || resumedFromPrivate.stdout);
    assert.equal(JSON.parse(resumedFromPrivate.stdout).status, "completed");
    assert.equal(existsSync(workspaceDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("durable rows outside the current spec are carried forward, not dropped", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-batch-carry-"));
  try {
    const runDir = resolve(root, "run");
    const specPath = resolve(root, "spec.json");
    const resultPath = resolve(runDir, "result.json");
    const rawName = "carried-task.raw";
    const rawBytes = "carried durable raw PTY evidence\n";
    const carriedTask = boundTask("carried-task");
    const freshTask = boundTask("fresh-task");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(specPath, `${JSON.stringify([freshTask], null, 2)}\n`);
    writeFileSync(resolve(runDir, rawName), rawBytes);
    // Shard 1 finished carried-task; shard 2's spec does NOT include it. Before the
    // carry-forward fix this rewrite dropped the row from the only files
    // `select-batch --skip-attempted` reads, so completed work was re-offered
    // forever and a bounded-shard campaign could never terminate.
    writeFileSync(resultPath, `${JSON.stringify({
      label: "shard-1",
      runDir,
      status: "completed",
      results: [durableResult(carriedTask, rawName, rawBytes)],
    }, null, 2)}\n`);

    const environment = {
      ...process.env,
      TUI_SIM_BACKEND: "codex",
      TUI_SIM_MODEL_ISOLATION: "disabled-for-test",
      // This test is about LEDGER BOOKKEEPING — carry-forward and resume — and never intends to
      // launch a product. Left on, the launch preflight would make it depend on whether the tree it
      // runs in happens to have a built `dist`: `git archive HEAD` has none, so its `.bin/omega`
      // shim cannot resolve its target and the shard aborts before the bookkeeping under test ever
      // runs. Declaring the intent keeps every assertion below identical in a built and an unbuilt
      // tree. The preflight itself is covered by agent-launch-preflight.test.mjs.
      TUI_SIM_LAUNCH_PREFLIGHT: "0",
      TUI_SIM_RUN_DIR: runDir,
      TUI_SIM_WORKSPACE_DIR: resolve(root, "workspaces"),
    };
    const run = spawnSync(process.execPath, [batchDrive, specPath, "shard-2"], {
      encoding: "utf8",
      env: environment,
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const output = JSON.parse(run.stdout);
    assert.deepEqual(output.results.map((row) => row.id), ["carried-task", "fresh-task"]);

    // The carried row is verbatim (not marked resumed) and still verifies as a
    // durable attempt from the rewritten private artifact.
    const privateResultPath = resolve(runDir, ".private", "result.json");
    const privateResult = JSON.parse(readFileSync(privateResultPath, "utf8"));
    const carriedRow = privateResult.results.find((row) => row.id === "carried-task");
    assert.equal(carriedRow.campaign.accepted, true);
    assert.equal(carriedRow.campaign.resumed, undefined);
    assert.equal(
      durableCampaignResultFingerprint(carriedRow, privateResultPath),
      campaignFingerprintKey(carriedTask),
    );

    // A later shard whose spec DOES include the carried task resumes it outright
    // instead of re-running it.
    const resumeSpecPath = resolve(root, "spec-resume.json");
    writeFileSync(resumeSpecPath, `${JSON.stringify([carriedTask], null, 2)}\n`);
    const resumed = spawnSync(process.execPath, [batchDrive, resumeSpecPath, "shard-3"], {
      encoding: "utf8",
      env: environment,
    });
    assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
    const resumedOutput = JSON.parse(resumed.stdout);
    assert.equal(resumedOutput.status, "completed");
    const resumedRow = resumedOutput.results.find((row) => row.id === "carried-task");
    assert.equal(resumedRow.campaign.resumed, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("provider failures are deferred and retried instead of being resumed", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-batch-retry-provider-"));
  try {
    const runDir = resolve(root, "run");
    const specPath = resolve(root, "spec.json");
    const resultPath = resolve(runDir, "result.json");
    const rawName = "retry-task.raw";
    const rawBytes = "provider failure PTY evidence\n";
    const task = boundTask("retry-task");
    const prior = durableResult(task, rawName, rawBytes);
    prior.campaign = {
      ...prior.campaign,
      accepted: false,
      retryable: true,
      deferred: true,
      failure_kind: "provider",
    };
    prior.diag = { providerError: true };
    prior.summary = { taskOk: false, reason: "provider-error" };
    mkdirSync(runDir, { recursive: true });
    writeFileSync(specPath, `${JSON.stringify([task], null, 2)}\n`);
    writeFileSync(resolve(runDir, rawName), rawBytes);
    writeFileSync(resultPath, `${JSON.stringify({ status: "deferred", results: [prior] }, null, 2)}\n`);

    const run = spawnSync(process.execPath, [batchDrive, specPath, "retry"], {
      encoding: "utf8",
      env: {
        ...process.env,
        TUI_SIM_BACKEND: "codex",
        TUI_SIM_MODEL_ISOLATION: "disabled-for-test",
        // This test is about LEDGER BOOKKEEPING — carry-forward and resume — and never intends to
        // launch a product. Left on, the launch preflight would make it depend on whether the tree it
        // runs in happens to have a built `dist`: `git archive HEAD` has none, so its `.bin/omega`
        // shim cannot resolve its target and the shard aborts before the bookkeeping under test ever
        // runs. Declaring the intent keeps every assertion below identical in a built and an unbuilt
        // tree. The preflight itself is covered by agent-launch-preflight.test.mjs.
        TUI_SIM_LAUNCH_PREFLIGHT: "0",
        TUI_SIM_RUN_DIR: runDir,
        TUI_SIM_WORKSPACE_DIR: resolve(root, "workspaces"),
      },
    });

    assert.equal(run.status, 0, run.stderr || run.stdout);
    const output = JSON.parse(run.stdout);
    assert.equal(output.status, "deferred");
    assert.equal(output.results.length, 1);
    assert.equal(output.results[0].campaign.resumed, undefined);
    assert.equal(output.results[0].campaign.setup_failed, true);
    assert.equal(output.results[0].campaign.retryable, true);
    assert.equal(output.results[0].campaign.deferred, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Isolation-policy <-> isolation-environment composition. Every family branch
// of modelIsolationPolicy must produce a policy the model-isolation validation
// seam accepts and that survives the TUI_SIM_* JSON env round-trip, so a future
// family can never be wired with a policy the sandbox rejects at run time.
// ---------------------------------------------------------------------------

const FAMILY_POLICY_CASES = [
  { name: "tau2-telecom", task: { id: "tau2-telecom-1", family: "tau2-telecom" } },
  {
    name: "webarena",
    task: { id: "webarena-1", family: "webarena" },
    fixture: { site: "shopping", targetUrl: "http://localhost:7770/" },
  },
  { name: "swe-bench-verified", task: { id: "swe-1", family: "swe-bench-verified" }, environment: { modelSandboxEnvironment: { PYTHONNOUSERSITE: "1" } } },
  { name: "terminal-bench", task: { id: "tb-1", family: "terminal-bench-2", terminalBench: { taskId: "x" } } },
  { name: "bfcl", task: { id: "bfcl-1", family: "bfcl", bfcl: { testCategory: "simple" } } },
  { name: "bigcodebench", task: { id: "bcb-1", family: "bigcodebench", codingBench: { subset: "hard" } } },
  { name: "livecodebench", task: { id: "lcb-1", family: "livecodebench", codingBench: { subset: "v6" } } },
  { name: "evalplus", task: { id: "ep-1", family: "evalplus", codingBench: { subset: "humaneval" } } },
  { name: "toolathlon", task: { id: "ta-1", family: "toolathlon", toolathlon: { taskId: "x" } } },
  { name: "browsecomp", task: { id: "bc-1", family: "browsecomp", browsecomp: { canary: "x" } }, openWeb: true },
  { name: "gaia", task: { id: "gaia-1", family: "gaia", gaia: { level: 1 } }, openWeb: true },
  { name: "webvoyager", task: { id: "wv-1", family: "webvoyager" }, openWeb: true },
  { name: "assistantbench", task: { id: "ab-1", family: "assistantbench" }, openWeb: true },
  { name: "spider2", task: { id: "spider2-local001", family: "spider2", spider2: { instanceId: "local001", db: "demo" } } },
  { name: "appworld", task: { id: "aw-1", family: "appworld" } },
];

test("every family isolation policy is accepted by the model-isolation validation seam", () => {
  for (const { name, task, fixture, environment, openWeb } of FAMILY_POLICY_CASES) {
    const policy = modelIsolationPolicy(task, fixture ?? null, environment ?? null);
    // The exact seam modelIsolationEnvironment runs: must not throw for any family.
    const normalized = normalizeIsolationToolPolicy(policy.allowedTools);
    assert.equal(Array.isArray(normalized.allowedTools) && normalized.allowedTools.length > 0, true, name);
    // Serialization round-trip (batch-drive -> env -> run-task/run-convo) is lossless.
    const env = {
      TUI_SIM_ALLOWED_TOOLS: JSON.stringify(policy.allowedTools),
      TUI_SIM_ALLOWED_BROWSER_ORIGINS: JSON.stringify(policy.browserOrigins),
    };
    assert.deepEqual(parseIsolationListEnv(env, "TUI_SIM_ALLOWED_TOOLS", []), policy.allowedTools, name);
    assert.deepEqual(parseIsolationListEnv(env, "TUI_SIM_ALLOWED_BROWSER_ORIGINS", []), policy.browserOrigins, name);
    assert.deepEqual(
      normalizeIsolationToolPolicy(parseIsolationListEnv(env, "TUI_SIM_ALLOWED_TOOLS", [])),
      normalized,
      name,
    );
    // Live-web families must expose web-capable tools; the invariant check agrees.
    assert.equal(openWebIsolationViolation(task, policy), undefined, name);
    if (openWeb === true) {
      assert.deepEqual(policy.browserOrigins, ["*"], name);
      assert.equal(policy.allowedTools.some((tool) => tool.startsWith("browser_")), true, name);
      // The open-web lane must also carry programmatic search + fetch: browser-only
      // research dies on anti-bot walls, and these answers require live-web facts.
      assert.equal(policy.allowedTools.includes("web_search"), true, name);
      assert.equal(policy.allowedTools.includes("web_fetch"), true, name);
      assert.equal(policy.allowedTools.includes("web_fetch_many"), true, name);
    }
  }
});

test("the bench society lane resolves only for open-web research tasks when the campaign arms it", () => {
  const gaia = { id: "gaia-1", family: "gaia", gaia: { level: 1 } };
  const browsecomp = { id: "bc-1", family: "browsecomp", browsecomp: { canary: "x" } };
  const swe = { id: "swe-1", family: "swe-bench-verified" };
  const terminalBench = { id: "tb-1", family: "terminal-bench-2", terminalBench: { taskId: "x" } };
  // Armed campaign: research families inherit the knob, every other family is forced off.
  assert.equal(benchSocietyEnvForTask(gaia, { OMEGA_BENCH_SOCIETY: "1" }), "1");
  assert.equal(benchSocietyEnvForTask(browsecomp, { OMEGA_BENCH_SOCIETY: "1" }), "1");
  assert.equal(benchSocietyEnvForTask(swe, { OMEGA_BENCH_SOCIETY: "1" }), "0");
  assert.equal(benchSocietyEnvForTask(terminalBench, { OMEGA_BENCH_SOCIETY: "1" }), "0");
  // Unarmed (or explicitly disabled) campaign: the lane stays off even for research families.
  assert.equal(benchSocietyEnvForTask(gaia, {}), "0");
  assert.equal(benchSocietyEnvForTask(gaia, { OMEGA_BENCH_SOCIETY: "0" }), "0");
  assert.equal(benchSocietyEnvForTask(gaia, { OMEGA_BENCH_SOCIETY: "yes" }), "0");
});

test("GAIA isolation exposes bounded local document extraction", () => {
  const task = {
    id: "gaia-pdf-fixture",
    family: "gaia",
    gaia: {
      level: 2,
      fileWorkspacePath: "attachments/source.pdf",
    },
  };
  const policy = modelIsolationPolicy(task, null, null);

  assert.equal(CORE_MODEL_TOOLS.includes("extract_pdf"), true);
  assert.equal(CORE_MODEL_TOOLS.includes("extract_spreadsheet"), true);
  assert.equal(policy.allowedTools.includes("file_read"), true);
  assert.equal(policy.allowedTools.includes("extract_pdf"), true);
  assert.equal(policy.allowedTools.includes("extract_spreadsheet"), true);
});

test("exact Terminal-Bench release declares only Docker-routed command tools", () => {
  const task = { id: "tb-release-1", family: "terminal-bench-2", terminalBench: { taskId: "x" } };
  const release = effectiveModelIsolationPolicy(task, null, null, {
    [TERMINAL_BENCH_RELEASE_GATE_ENV]: "1",
  });
  assert.deepEqual(release.allowedTools, TERMINAL_BENCH_RELEASE_MODEL_TOOLS);
  assert.deepEqual(release.browserOrigins, []);
  assert.deepEqual(normalizeIsolationToolPolicy(release.allowedTools), {
    answerOnly: false,
    allowedTools: [...TERMINAL_BENCH_RELEASE_MODEL_TOOLS],
  });
});

test("normal Terminal-Bench runs retain the general benchmark tool policy", () => {
  const task = { id: "tb-normal-1", family: "terminal-bench-2", terminalBench: { taskId: "x" } };
  const normal = effectiveModelIsolationPolicy(task, null, null, {});
  assert.deepEqual(normal.allowedTools, modelIsolationPolicy(task, null, null).allowedTools);
  assert.equal(normal.allowedTools.includes("file_read"), true);
});

test("exact Terminal-Bench release refuses a non-Terminal-Bench isolation policy", () => {
  assert.throws(
    () => effectiveModelIsolationPolicy(
      { id: "gaia-release-1", family: "gaia", gaia: { level: 1 } },
      null,
      null,
      { [TERMINAL_BENCH_RELEASE_GATE_ENV]: "1" },
    ),
    /non-Terminal-Bench task/,
  );
});

test("bfcl resolves to the explicit answer-only deny-all-tools policy, not an empty list", () => {
  const policy = modelIsolationPolicy({ id: "bfcl-2", family: "bfcl", bfcl: { testCategory: "parallel" } }, null, null);
  assert.deepEqual(policy.allowedTools, [ANSWER_ONLY_TOOL_SENTINEL]);
  assert.deepEqual(normalizeIsolationToolPolicy(policy.allowedTools), {
    answerOnly: true,
    allowedTools: [ANSWER_ONLY_TOOL_SENTINEL],
  });
});

test("open-web families with zero web-capable tools are a setup violation, not a burned attempt", () => {
  const gaia = { id: "gaia-x", family: "gaia", gaia: { level: 2 } };
  // No browser origins => zero web-capable tools even when browser tools are allowed.
  assert.match(
    String(openWebIsolationViolation(gaia, { allowedTools: [...WEB_ARENA_MODEL_TOOLS, ...OPEN_WEB_RESEARCH_MODEL_TOOLS], browserOrigins: [] })),
    /requires live-web research/,
  );
  // Origins present but no browser tools allowed => still a violation.
  assert.match(
    String(openWebIsolationViolation(gaia, { allowedTools: ["file_read"], browserOrigins: ["*"] })),
    /requires live-web research/,
  );
  // Browser tools + origins but programmatic web_search dropped => a violation: browser-only
  // research dies on anti-bot walls, so the open-web lane must carry direct search.
  assert.match(
    String(openWebIsolationViolation(gaia, { allowedTools: [...WEB_ARENA_MODEL_TOOLS], browserOrigins: ["*"] })),
    /requires live-web research.*web_search allowed=false/,
  );
  // Non-web families never trip the invariant.
  assert.equal(
    openWebIsolationViolation({ id: "spider2-local001", family: "spider2" }, { allowedTools: ["file_read"], browserOrigins: [] }),
    undefined,
  );
  // Healthy open-web policy passes.
  assert.equal(
    openWebIsolationViolation(gaia, { allowedTools: [...WEB_ARENA_MODEL_TOOLS, ...OPEN_WEB_RESEARCH_MODEL_TOOLS], browserOrigins: ["*"] }),
    undefined,
  );
});

// ---------------------------------------------------------------------------
// Setup-crash verdict attribution: a runner that exits nonzero with NO capture
// artifact is a harness setup failure, never "prompt-not-typed".
// ---------------------------------------------------------------------------

test("a nonzero runner exit with no capture artifact classifies as runner-setup-failed", () => {
  const crash = classifyRunnerSetupCrash({ status: 1, error: undefined, stderr: "TypeError: boom at startup\n" }, false);
  assert.equal(crash.reason, "runner-setup-failed");
  assert.match(crash.detail, /TypeError: boom at startup/);

  // Spawn-level failure (e.g. outer timeout kill) is also a setup crash.
  const killed = classifyRunnerSetupCrash({ status: null, signal: "SIGTERM", error: new Error("spawnSync ETIMEDOUT") }, false);
  assert.equal(killed.reason, "runner-setup-failed");
  assert.match(killed.detail, /ETIMEDOUT/);

  // Nonzero exit with silent stderr still yields a concrete status detail.
  const silent = classifyRunnerSetupCrash({ status: 7, error: undefined, stderr: "" }, false);
  assert.match(silent.detail, /status 7/);
});

test("runner crashes after a capture exists keep normal outcome attribution", () => {
  // Capture produced => the row must flow through outcome() on real evidence.
  assert.equal(classifyRunnerSetupCrash({ status: 1, error: undefined, stderr: "late failure" }, true), undefined);
  // Clean exit without a capture is not a *crash* classification either.
  assert.equal(classifyRunnerSetupCrash({ status: 0, error: undefined, stderr: "" }, false), undefined);
});

// ---------------------------------------------------------------------------
// FIX B: durable-transcript fallback when the rendered tail is empty. A long
// post-answer continuation (a completeness audit) can flood the bounded PTY
// capture tail and evict the already-emitted final answer, leaving the frame
// timeline with no assistant_output; the durable session-store transcript still
// carries the exact answer.
// ---------------------------------------------------------------------------

function gradedAnswerWorkspace(records) {
  const workspace = mkdtempSync(join(tmpdir(), "omega-graded-answer-"));
  const recordsDir = join(workspace, ".omega", "chat-sessions.v2", "records");
  mkdirSync(recordsDir, { recursive: true });
  for (const [name, value] of Object.entries(records)) {
    writeFileSync(join(recordsDir, name), JSON.stringify(value, null, 2));
  }
  return workspace;
}

function gradedDurableRecord(sessionId, assistantContents, updatedAt = "2026-07-12T00:00:00.000Z") {
  return {
    id: "durable_run_test",
    updatedAt,
    metadata: {
      chatSessionId: sessionId,
      transcript: [
        { role: "user", content: "How many completed orders does the customer have?" },
        ...assistantContents.map((content) => ({ role: "assistant", content })),
      ],
    },
  };
}

const EMPTY_TAIL_TIMELINE = {
  events: [
    { kind: "user_prompt", text: "How many completed orders does the customer have?" },
    { kind: "tool_call", text: "browser.completeness_audit" },
  ],
};

test("empty rendered tail falls back to the durable session-store final answer", () => {
  const workspace = gradedAnswerWorkspace({
    "durable_run_a.json": gradedDurableRecord("task-136-session", ["Working on it…", "5"]),
  });
  try {
    const graded = resolveGradedFinalAnswer({
      workspace,
      sessionId: "task-136-session",
      timeline: EMPTY_TAIL_TIMELINE,
    });
    assert.equal(graded.matched, true);
    assert.equal(graded.source, "durable-transcript-fallback");
    assert.equal(graded.answer, "5");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a rendered answer keeps the frame/transcript path and never triggers the durable fallback", () => {
  const workspace = gradedAnswerWorkspace({
    "durable_run_a.json": gradedDurableRecord("task-136-session", ["5"]),
  });
  try {
    const graded = resolveGradedFinalAnswer({
      workspace,
      sessionId: "task-136-session",
      timeline: { events: [{ kind: "assistant_output", turn: 1, text: "5" }] },
    });
    assert.equal(graded.matched, true);
    assert.notEqual(graded.source, "durable-transcript-fallback");
    assert.equal(graded.answer, "5");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("empty rendered tail with no durable transcript keeps the empty rendered result", () => {
  const graded = resolveGradedFinalAnswer({
    workspace: join(tmpdir(), "omega-graded-answer-missing"),
    sessionId: "task-136-session",
    timeline: EMPTY_TAIL_TIMELINE,
  });
  assert.equal(graded.matched, false);
  assert.equal(graded.answer, "");
});

test("the supervisor's own sizing pass is not clamped by the timer it is sizing", () => {
  // The runner clamps its ceiling to the declared supervisor timer; the
  // supervisor derives that timer FROM the ceiling. Without an explicit escape
  // for the owner of the timer the two definitions are circular and the budget
  // shrinks on every pass.
  const env = { TUI_SIM_TURN_BUDGET_CEILING_FACTOR: "1.5" };
  const outer = batchOuterTimeoutForTask(230_000, 1, undefined, env);
  assert.equal(outer, 345_000 + startupOverheadFor(env));
  // …and the runner, told that timer, plans exactly the ceiling the supervisor sized for.
  const runnerPolicy = resolveTurnBudgetPolicy(230_000, { ...env, TUI_SIM_TURN_OUTER_BOUND_MS: String(outer) });
  assert.equal(runnerPolicy.ceilingMs, 345_000);
  assert.ok(runnerPolicy.ceilingMs + 15_000 <= outer, "the runner must finish inside the kill timer");
});

test("the outer kill timer also covers the waits the runner performs BEFORE its turn", () => {
  // REGRESSION. `BATCH_RUNNER_OVERHEAD_MS` was a flat 45 s guess made when
  // startup was a fixed 25 s loop. The runner now waits on real evidence before
  // its first turn — the TUI's first paint, then the sandbox isolation receipt —
  // and a kill timer that does not cover those waits SIGKILLs a runner that is
  // behaving exactly as designed, destroying the capture and the verdict with
  // it. Third instance of one defect: two layers, two opinions, one budget.
  const env = { TUI_SIM_TURN_BUDGET_CEILING_FACTOR: "1" };
  const startupPolicy = resolveStartupHandshakePolicy(env);
  const outer = batchOuterTimeoutForTask(120_000, 1, undefined, env);
  const slack = outer - 120_000;
  assert.ok(
    slack >= startupPolicy.firstPaintWaitMs + isolationReceiptWaitMs(env),
    `outer slack ${slack}ms must cover first paint + receipt waits`,
  );
  // It can only ever GROW the historical allowance, never shrink it.
  assert.ok(outer >= batchOuterTimeoutMs(120_000, 1, undefined));
});

test("a caller-supplied overhead can never shrink the historical allowance", () => {
  assert.equal(batchOuterTimeoutMs(10_000, 1, undefined, 0), 10_000 + 45_000);
  assert.equal(batchOuterTimeoutMs(10_000, 1, undefined, -5), 10_000 + 45_000);
  assert.equal(batchOuterTimeoutMs(10_000, 1, undefined, Number.NaN), 10_000 + 45_000);
  assert.equal(batchOuterTimeoutMs(10_000, 1, undefined, 90_000), 10_000 + 90_000);
});

test("every runner startup failure is still recognised as a pre-model failure", () => {
  // REGRESSION. The release gate recognised exactly one startup reason,
  // `isolation-not-activated`. The drivers now name the cause precisely — a TUI
  // that never painted is not a sandbox failure — and a gate that knows only the
  // old string would silently stop classifying the new ones as pre-model
  // failures, which is how a startup defect gets reported as a model result.
  for (const [why, expected] of [
    ["isolation-not-activated", "did not activate benchmark isolation"],
    ["startup-never-painted", "produced no output at all"],
    ["composer-never-stable", "never presented a usable composer"],
    ["setup-command-never-echoed", "did not accept a setup command"],
    ["agent-exited-before-prompt", "exited before the prompt was submitted"],
  ]) {
    const message = terminalBenchReleaseStartupFailure({ why }, join(tmpdir(), "no-such-witness"));
    assert.ok(message !== undefined, `${why} must be classified as a startup failure`);
    assert.ok(message.includes(expected), `${why}: ${message}`);
  }
  // A genuine turn outcome is NOT a startup failure. `child-exited` now means exactly one thing —
  // the child died AFTER the prompt went in — so it stays a turn outcome, and the half of it that
  // was pre-model is named `agent-exited-before-prompt` above. Collapsing them again would put a
  // binary that never loaded back into the model's column.
  assert.equal(terminalBenchReleaseStartupFailure({ why: "timeout" }, join(tmpdir(), "no-such-witness")), undefined);
  assert.equal(terminalBenchReleaseStartupFailure({ why: "turn-settled" }, join(tmpdir(), "no-such-witness")), undefined);
  assert.equal(terminalBenchReleaseStartupFailure({ why: "child-exited" }, join(tmpdir(), "no-such-witness")), undefined);
});

// The serial-path circuit breaker. These hold the REAL decision function, not a copy of it:
// the end-to-end reproduction of the crash it was written for cannot reach this path on a
// developer host, because model isolation is docker-only and a copied tree fails its sandbox
// canary during startup. See serialBreakerVerdict's doc comment.
test("three consecutive build-wide setup failures abort the serial shard", () => {
  let count = 0;
  const seen = [];
  for (let i = 0; i < 5; i += 1) {
    const verdict = serialBreakerVerdict("runner-setup-failed", count, true);
    count = verdict.count;
    seen.push(verdict.abort);
  }
  assert.deepEqual(seen, [false, false, true, true, true]);
});

test("the breaker resets on anything that is not a build-wide failure", () => {
  let count = serialBreakerVerdict("runner-setup-failed", 0, true).count;
  count = serialBreakerVerdict("runner-setup-failed", count, true).count;
  assert.equal(count, 2);
  // A family-scoped skip is not evidence about the build, and clears the run.
  const cleared = serialBreakerVerdict("gaia-attachment-unavailable", count, true);
  assert.deepEqual(cleared, { count: 0, abort: false });
});

test("a run of bad corpus rows can never abort a shard", () => {
  // This is the livelock guard: these tasks fail identically on re-offer, so halting on them
  // would halt, re-offer, halt again, forever.
  let count = 0;
  for (const reason of ["gaia-attachment-unavailable", "spider2-database-unavailable", "family-blocked", "webarena-private-oracle-unavailable"]) {
    const verdict = serialBreakerVerdict(reason, count, true);
    count = verdict.count;
    assert.equal(verdict.abort, false, `${reason} must not abort a shard`);
  }
});

test("an unarmed breaker counts but never aborts, so startup skips cannot stop a shard", () => {
  let count = 0;
  for (let i = 0; i < 6; i += 1) {
    const verdict = serialBreakerVerdict("model-isolation-unavailable", count, false);
    count = verdict.count;
    assert.equal(verdict.abort, false);
  }
  assert.equal(count, 6);
});

test("every reason the breaker can abort on is one a rebuild fixes", () => {
  // Membership IS the design. A reason that a rebuild cannot fix would livelock the campaign.
  assert.deepEqual([...LANE_SETUP_FAILURE_REASONS].sort(), [
    "lane-launch-failed",
    "lane-produced-no-result",
    "model-isolation-unavailable",
    "runner-setup-failed",
  ]);
});
