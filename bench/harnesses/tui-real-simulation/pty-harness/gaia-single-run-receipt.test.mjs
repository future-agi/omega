import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";

import {
  MATERIAL_TASK_FINGERPRINT_ALGORITHM,
  materialTaskFingerprint,
} from "./corpus-task-fingerprint.mjs";
import {
  auditGaiaSingleRun,
  GAIA_SINGLE_RUN_RECEIPT_KIND,
  parseGaiaSingleRunArgs,
} from "./gaia-single-run-receipt.mjs";
import {
  evaluateGaiaAnswer,
  extractGaiaFinalAnswer,
  GAIA_SCORER_KIND,
  GAIA_SCORER_SOURCE,
} from "./gaia-evaluator.mjs";
import { inspectExactPtyCapture } from "./pty-capture-parser.mjs";
import { createPtyActionRecorder } from "./pty-action-log.mjs";
import {
  renderExactPtyTimelineWithXterm,
  writeXtermTimelineArtifact,
} from "./xterm-timeline.mjs";

const SOURCE_SHA256 = "a".repeat(64);
const BUILD_COMMIT = "b".repeat(40);
const MAX_TOOL_CALLS = 32;
const CAMPAIGN_ID = "12345678-1234-4123-8123-123456789abc";
const EXPECTED_PROVIDER = Object.freeze({
  backend: "codex",
  model: "general-model",
  effort: "high",
});
const SOURCE = {
  records: 3,
  revision: "locked-source-revision",
  staged: { metadataSha256: SOURCE_SHA256 },
};
const SOURCE_LOCK_BYTES = Buffer.from(JSON.stringify({ source: SOURCE }));
const BUILD_PACKAGES = [
  { name: "@omega/agent-harness", dist: "packages/agent-harness/dist" },
  { name: "@omega/browser-tools-provider", dist: "packages/browser-tools-provider/dist" },
  { name: "@omega/cli", dist: "packages/cli/dist" },
  { name: "@omega/core", dist: "packages/core/dist" },
];

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function buildEvidence(options = {}) {
  const packages = structuredClone(options.packages ?? BUILD_PACKAGES);
  const source = {
    kind: "omega-git-source-provenance/v1",
    commit: options.commit ?? BUILD_COMMIT,
    clean: options.clean ?? true,
    dirtyPathCount: options.clean === false ? 1 : 0,
    complete: true,
  };
  const seed = options.componentSeed ?? "baseline";
  const components = packages.map(({ dist }, index) => ({
    path: dist,
    sha256: sha256(`${seed}:${dist}`).slice(0, 16),
    bytes: 100 + index,
    files: 2,
    modified: "2026-08-25T00:00:00.000Z",
  }));
  components.push({
    path: "/opt/omega-pinned/omega",
    sha256: sha256(`${seed}:launcher`).slice(0, 16),
    bytes: 200,
    files: 1,
    modified: "2026-08-25T00:00:00.000Z",
  });
  const identity = [
    `source:${source.commit}:${String(source.clean)}`,
    `closure:${packages.map(({ name, dist }) => `${name}:${dist}`).join(",")}`,
    ...components.map(({ path, sha256: digest }) => `${path}:${digest}`),
  ];
  const digest = sha256(identity.join("|")).slice(0, 16);
  return {
    kind: "omega-campaign-build-provenance/v1",
    digest,
    root: "/opt/omega-pinned",
    pinned: true,
    launcherBound: true,
    complete: true,
    boundary: {
      kind: "omega-campaign-build-boundary/v1",
      stable: true,
      beforeDigest: digest,
      afterDigest: digest,
    },
    observedAt: "2026-08-25T00:00:00.000Z",
    source,
    runtimePackages: {
      kind: "omega-runtime-package-closure/v1",
      rootPackage: "@omega/cli",
      packages,
      complete: true,
    },
    components,
  };
}

function canonicalTask(index, level, finalAnswer) {
  return {
    id: `private-case-${index}`,
    family: "gaia",
    category: "browser",
    runtime: "gaia-task-runtime/v1",
    timeout: 230_000,
    longRunning: true,
    turns: [`Synthetic question ${index}`],
    sourcePrompt: `Synthetic question ${index}`,
    gaia: { taskId: `source-${index}`, level, fileName: null, fileWorkspacePath: null },
    evaluator: {
      kind: GAIA_SCORER_KIND,
      match: "official-question-scorer",
      scorer: GAIA_SCORER_SOURCE,
    },
    oracle: {
      kind: GAIA_SCORER_KIND,
      operatorSide: true,
      redacted: true,
      grader: "evaluateGaiaAnswer",
      finalAnswer,
    },
    source: { dataset: "synthetic", revision: SOURCE.revision, split: "validation" },
  };
}

function boundTask(task) {
  return {
    ...structuredClone(task),
    fingerprints: {
      materialFingerprintAlgorithm: MATERIAL_TASK_FINGERPRINT_ALGORITHM,
      materialTaskSha256: materialTaskFingerprint(task),
      sourceCorpusSha256: SOURCE_SHA256,
    },
  };
}

function resultRow(task, answer, overrides = {}) {
  const admitted = Number(task.gaia.level) + 1;
  const base = {
    id: task.id,
    family: "gaia",
    category: "browser",
    fingerprints: structuredClone(task.fingerprints),
    campaign: {
      kind: "omega-tui-pty-campaign-task-state/v1",
      evidence_version: 3,
      campaign_id: CAMPAIGN_ID,
      selected: true,
      setup_failed: false,
      preflight_failed: false,
      provider_attempted: true,
      executed: true,
      evaluator_ran: true,
      accepted: true,
      retryable: false,
      deferred: false,
      provider: { ...EXPECTED_PROVIDER, mock: false },
      build: buildEvidence(),
    },
    answer,
    oracle: evaluateGaiaAnswer(task, answer),
    verdict: {
      ok: true,
      typed: true,
      settled: true,
      submitEchoed: true,
      elapsedMs: 1000 + Number(task.gaia.level),
      strictTaskCapRuntimeInvariant: true,
      strictTaskToolCapWitness: {
        protocol: "omega-strict-task-tool-cap/v1",
        limit: MAX_TOOL_CALLS,
        admitted,
        remaining: MAX_TOOL_CALLS - admitted,
        deniedResultCount: 0,
      },
    },
    diag: { toolCount: admitted },
    capabilityEvidence: {
      required: true,
      ok: false,
      capability: `private-capability-${task.id}`,
    },
    summary: {
      typed: true,
      settled: true,
      submitEchoed: true,
      terminalScreenOk: true,
      inputActionsOk: true,
      terminalTimelineOk: true,
      capabilityEvidenceOk: false,
      uiOk: true,
      taskOk: false,
    },
  };
  return {
    ...base,
    campaign: { ...base.campaign, ...structuredClone(overrides.campaign ?? {}) },
    verdict: { ...base.verdict, ...structuredClone(overrides.verdict ?? {}) },
    summary: { ...base.summary, ...structuredClone(overrides.summary ?? {}) },
    ...structuredClone(overrides.row ?? {}),
  };
}

const temporaryRoots = [];
test.after(() => {
  for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true });
});

async function attachOwnerEvidence(input, options = {}) {
  const root = mkdtempSync(resolve(tmpdir(), "gaia-single-run-receipt-"));
  temporaryRoots.push(root);
  mkdirSync(resolve(root, ".private"), { recursive: true });
  const resultPath = resolve(root, ".private", "result.json");
  for (const [index, row] of input.result.results.entries()) {
    const rawName = `task-${index + 1}.raw`;
    const rawPath = resolve(root, rawName);
    const final = extractGaiaFinalAnswer(row.answer).answer;
    const visibleAnswers = options.visibleAnswers?.[index] ?? [final];
    writeFileSync(
      rawPath,
      `\u001b[2J\u001b[H▌ omega\n${visibleAnswers.map((answer) => `FINAL ANSWER: ${answer}`).join("\n")}\n`,
    );
    const raw = inspectExactPtyCapture(rawPath);
    const recorder = createPtyActionRecorder(`${rawPath}.actions.jsonl`, { campaignId: CAMPAIGN_ID });
    recorder.append({ type: "process_spawn", rawByteOffset: 0 });
    recorder.append({ type: "pty_input", dataBase64: "DQ==", rawByteOffset: 0 });
    const actionReceipt = recorder.finalize({
      rawBytes: raw.rawBytes,
      rawSha256: raw.rawSha256,
      segmentCount: raw.segmentCount,
    });
    const timeline = await renderExactPtyTimelineWithXterm(rawPath, `${rawPath}.actions.jsonl`, {
      columns: 100,
      rows: 12,
    });
    const timelinePath = `${rawPath}.xterm-timeline.json.gz`;
    const timelineReceipt = writeXtermTimelineArtifact(timelinePath, timeline);
    row.campaign.raw_pty = {
      path: rawName,
      sizeBytes: raw.rawBytes,
      sha256: raw.rawSha256,
      format: raw.format,
    };
    row.campaign.raw_actions = { ...actionReceipt, path: `${rawName}.actions.jsonl` };
    row.campaign.raw_timeline = {
      artifact: `${rawName}.xterm-timeline.json.gz`,
      receipt: timelineReceipt,
    };
    const routeName = `task-${index + 1}.route.json`;
    const route = {
      kind: "omega-tui-runtime-route-witness/v1",
      phase: "pre-provider",
      source: "live-controller-constructed-route",
      campaignId: CAMPAIGN_ID,
      route: {
        backend: EXPECTED_PROVIDER.backend,
        provider: "openai",
        providerId: EXPECTED_PROVIDER.model,
        model: EXPECTED_PROVIDER.model,
        reasoningEffort: EXPECTED_PROVIDER.effort,
        providerSource: "connect",
        authMode: "oauth",
      },
    };
    const routeBytes = Buffer.from(`${JSON.stringify(route)}\n`);
    writeFileSync(resolve(root, routeName), routeBytes);
    row.campaign.runtime_route = {
      kind: route.kind,
      campaignId: CAMPAIGN_ID,
      backend: route.route.backend,
      provider: route.route.provider,
      providerId: route.route.providerId,
      model: route.route.model,
      effort: route.route.reasoningEffort,
      providerSource: route.route.providerSource,
      authMode: route.route.authMode,
      sha256: sha256(routeBytes),
      valid: true,
      artifact: routeName,
    };
    row.verdict.actions = actionReceipt;
    row.answerEvidence = {
      kind: "omega-exact-final-answer/v1",
      source: "rendered-frames",
      matched: false,
      answer: row.answer,
    };
  }
  return { ...input, resultPath };
}

async function fixture(options = {}) {
  const canonicalTasks = [
    canonicalTask(1, 1, "alpha"),
    canonicalTask(2, 2, "beta"),
    canonicalTask(3, 3, "gamma"),
  ];
  const spec = canonicalTasks.map(boundTask);
  const results = [
    resultRow(spec[0], "FINAL ANSWER: alpha"),
    resultRow(spec[1], "FINAL ANSWER: beta"),
    resultRow(spec[2], "FINAL ANSWER: wrong"),
  ];
  return attachOwnerEvidence({
    canonicalTasks,
    spec,
    result: { label: "sealed", campaignId: CAMPAIGN_ID, status: "completed", results },
  }, options);
}

function audit(input, overrides = {}) {
  return auditGaiaSingleRun({
    ...input,
    source: SOURCE,
    targetPasses: 2,
    ...Object.fromEntries(Object.entries(EXPECTED_PROVIDER).map(([key, value]) => [
      `expected${key[0].toUpperCase()}${key.slice(1)}`,
      value,
    ])),
    maxToolCalls: MAX_TOOL_CALLS,
    specBytes: Buffer.from(JSON.stringify(input.spec)),
    resultBytes: Buffer.from(JSON.stringify(input.result)),
    sourceLockBytes: SOURCE_LOCK_BYTES,
    canonicalSourceLockBytes: SOURCE_LOCK_BYTES,
    resultPath: input.resultPath,
    ...overrides,
  });
}

test("a canonical, pinned, uniform one-shot cohort produces a promotable aggregate receipt", async () => {
  const receipt = audit(await fixture());
  assert.equal(receipt.kind, GAIA_SINGLE_RUN_RECEIPT_KIND);
  assert.equal(receipt.integrity.validSingleRun, true);
  assert.equal(receipt.reliability.pass, true);
  assert.equal(receipt.score.passes, 2);
  assert.equal(receipt.score.total, 3);
  assert.equal(receipt.score.claimable, true);
  assert.equal(receipt.score.capabilityEvidenceAffectsScore, false);
  assert.equal(receipt.score.meetsTarget, true);
  assert.equal(receipt.promotionEligible, true);
  assert.equal(receipt.execution.provider.matchesExpected, true);
  assert.equal(receipt.execution.build.commit, BUILD_COMMIT);
  assert.equal(receipt.execution.build.sourceClean, true);
  assert.equal(receipt.execution.build.launcherBound, true);
  assert.equal(receipt.execution.build.boundaryVerified, true);
  assert.equal(receipt.execution.build.runtimeClosureComplete, true);
  assert.deepEqual(receipt.execution.toolCap, {
    protocol: "omega-strict-task-tool-cap/v1",
    limit: MAX_TOOL_CALLS,
    wholeTaskWitnesses: 3,
    exhaustedTasks: 0,
    deniedResults: 0,
  });
  assert.deepEqual(receipt.score.byLevel, [
    { level: 1, passes: 1, total: 1 },
    { level: 2, passes: 1, total: 1 },
    { level: 3, passes: 0, total: 1 },
  ]);
  assert.deepEqual(receipt.efficiency.logicalToolCalls, {
    observedTasks: 3,
    total: 9,
    median: 3,
    p95: 4,
    max: 4,
  });

  const serialized = JSON.stringify(receipt);
  for (const secret of [
    "private-case-1",
    "Synthetic question",
    "private-capability",
    "alpha",
    "beta",
    "gamma",
    "/opt/omega-pinned",
  ]) {
    assert.equal(serialized.includes(secret), false, `receipt leaked ${secret}`);
  }
});

test("a prompt edit remains noncanonical even when its material fingerprint is restamped", async () => {
  const input = await fixture();
  input.spec[0].turns = [`${input.spec[0].turns[0]}\nTask-specific hint.`];
  input.spec[0].fingerprints.materialTaskSha256 = materialTaskFingerprint(input.spec[0]);
  input.result.results[0].fingerprints = structuredClone(input.spec[0].fingerprints);

  const receipt = audit(input);
  assert.equal(receipt.integrity.validSingleRun, false);
  assert.equal(receipt.promotionEligible, false);
  assert.deepEqual(receipt.integrity.violations, [{ code: "spec-not-canonical", count: 1 }]);
});

test("duplicate rows and a mixed build cannot be presented as one run", async () => {
  const input = await fixture();
  input.result.results[1].campaign.build = buildEvidence({ componentSeed: "alternate" });
  input.result.results[2] = structuredClone(input.result.results[1]);

  const receipt = audit(input);
  const codes = new Set(receipt.integrity.violations.map(({ code }) => code));
  assert.equal(codes.has("build-not-uniform"), true);
  assert.equal(codes.has("result-id-duplicate"), true);
  assert.equal(codes.has("result-missing-task"), true);
  assert.equal(receipt.score.claimable, false);
  assert.equal(receipt.promotionEligible, false);
});

test("otherwise-valid rows from different build stamps are not one run", async () => {
  const input = await fixture();
  input.result.results[1].campaign.build = buildEvidence({ componentSeed: "later-build" });
  const receipt = audit(input);
  assert.equal(receipt.integrity.validSingleRun, false);
  assert.equal(
    receipt.integrity.violations.some(({ code }) => code === "build-not-uniform"),
    true,
  );
  assert.equal(receipt.promotionEligible, false);
});

test("canonical local rescoring detects a stored verdict disagreement", async () => {
  const input = await fixture();
  input.result.results[0].oracle.pass = false;
  const receipt = audit(input);
  assert.equal(receipt.score.passes, 2, "score must come from canonical rescoring, not the stored flag");
  assert.equal(receipt.integrity.validSingleRun, false);
  assert.deepEqual(receipt.integrity.violations, [{ code: "stored-rescore-mismatch", count: 1 }]);
});

test("a provider-attempt failure is an honest failed row but blocks reliability promotion", async () => {
  const input = await fixture();
  const failed = input.result.results[2];
  failed.campaign = {
    ...failed.campaign,
    executed: false,
    evaluator_ran: false,
    accepted: false,
    retryable: true,
    deferred: true,
    failure_kind: "provider",
  };
  delete failed.answer;
  delete failed.oracle;
  delete failed.verdict.elapsedMs;
  failed.verdict.ok = false;
  failed.verdict.settled = false;
  failed.summary = {
    ...failed.summary,
    settled: false,
    terminalScreenOk: false,
    inputActionsOk: false,
    terminalTimelineOk: false,
    uiOk: false,
  };
  input.result.status = "deferred";

  const receipt = audit(input);
  assert.equal(receipt.integrity.validSingleRun, true);
  assert.equal(receipt.score.claimable, true);
  assert.equal(receipt.execution.providerFailures, 1);
  assert.equal(receipt.reliability.pass, false);
  assert.equal(receipt.promotionEligible, false);
  assert.deepEqual(receipt.reliability.findings, [
    { code: "provider-failures", count: 1 },
    { code: "ui-incomplete", count: 1 },
    { code: "wall-clock-telemetry-missing", count: 1 },
  ]);
});

test("a retained correct answer in a provider-failed row cannot inflate accuracy", async () => {
  const input = await fixture();
  input.result.results[0].campaign = {
    ...input.result.results[0].campaign,
    executed: false,
    evaluator_ran: false,
    accepted: false,
    retryable: true,
    deferred: true,
    failure_kind: "provider",
  };
  input.result.status = "deferred";

  const receipt = audit(input);
  assert.equal(receipt.integrity.validSingleRun, true);
  assert.equal(receipt.score.passes, 1);
  assert.equal(receipt.execution.providerFailures, 1);
  assert.equal(receipt.promotionEligible, false);
});

test("a failed row must retain the campaign retry/defer state", async () => {
  const input = await fixture();
  input.result.results[0].campaign = {
    ...input.result.results[0].campaign,
    executed: false,
    evaluator_ran: false,
    accepted: false,
    retryable: false,
    deferred: true,
    failure_kind: "provider",
  };
  input.result.status = "deferred";
  const receipt = audit(input);
  assert.equal(
    receipt.integrity.violations.some(({ code }) => code === "failed-attempt-state-invalid"),
    true,
  );
  assert.equal(receipt.promotionEligible, false);
});

test("the declared provider route is a promotion boundary", async () => {
  const input = await fixture();
  for (const row of input.result.results) row.campaign.provider.model = "different-model";
  const receipt = audit(input);
  assert.equal(receipt.integrity.validSingleRun, false);
  assert.equal(receipt.execution.provider.uniform, true);
  assert.equal(receipt.execution.provider.matchesExpected, false);
  assert.deepEqual(receipt.integrity.violations, [{ code: "provider-route-mismatch", count: 3 }]);
});

test("resumed rows cannot enter the one-shot numerator", async () => {
  const input = await fixture();
  input.result.results[0].campaign.resumed = true;
  const receipt = audit(input);
  const codes = new Set(receipt.integrity.violations.map(({ code }) => code));
  assert.equal(codes.has("resumed-attempt-present"), true);
  assert.equal(codes.has("accepted-attempt-state-invalid"), true);
  assert.equal(receipt.score.passes, 1);
  assert.equal(receipt.promotionEligible, false);
});

test("Git source and the browser-provider runtime closure are mandatory", async () => {
  const input = await fixture();
  for (const row of input.result.results) {
    delete row.campaign.build.source;
  }
  const receipt = audit(input);
  const codes = new Set(receipt.integrity.violations.map(({ code }) => code));
  assert.equal(codes.has("build-source-unbound"), true);
  assert.equal(codes.has("build-runtime-closure-incomplete"), true);
  assert.equal(receipt.execution.build.runtimeClosureComplete, false);
  assert.equal(receipt.promotionEligible, false);
});

test("dirty source cannot produce a promotion receipt", async () => {
  const input = await fixture();
  for (const row of input.result.results) row.campaign.build = buildEvidence({ clean: false });
  const receipt = audit(input);
  assert.equal(receipt.integrity.validSingleRun, false);
  assert.deepEqual(receipt.integrity.violations, [{ code: "build-source-dirty", count: 3 }]);
  assert.equal(receipt.execution.build.sourceClean, false);
});

test("a pre-spawn/post-settle build mismatch cannot be promoted", async () => {
  const input = await fixture();
  const build = input.result.results[0].campaign.build;
  build.complete = false;
  build.boundary = {
    ...build.boundary,
    stable: false,
    afterDigest: "fedcba9876543210",
  };
  const receipt = audit(input);
  const codes = new Set(receipt.integrity.violations.map(({ code }) => code));
  assert.equal(codes.has("build-boundary-unverified"), true);
  assert.equal(codes.has("build-incomplete"), true);
  assert.equal(receipt.execution.build.boundaryVerified, false);
  assert.equal(receipt.promotionEligible, false);
});

test("an invalid strict whole-task cap witness fails closed", async () => {
  const input = await fixture();
  input.result.results[0].verdict.strictTaskToolCapWitness.limit = MAX_TOOL_CALLS - 1;
  const receipt = audit(input);
  assert.equal(receipt.integrity.validSingleRun, false);
  assert.deepEqual(receipt.integrity.violations, [{ code: "strict-tool-cap-witness-invalid", count: 1 }]);
  assert.deepEqual(receipt.reliability.findings, [{ code: "tool-telemetry-missing", count: 1 }]);
  assert.equal(receipt.execution.toolCap.wholeTaskWitnesses, 2);
  assert.equal(receipt.promotionEligible, false);
});

test("a cap denial remains visible and blocks reliability promotion", async () => {
  const input = await fixture();
  input.result.results[0].verdict.strictTaskToolCapWitness.deniedResultCount = 2;
  const receipt = audit(input);
  assert.equal(receipt.integrity.validSingleRun, true);
  assert.deepEqual(receipt.reliability.findings, [{ code: "tool-cap-denials", count: 2 }]);
  assert.equal(receipt.execution.toolCap.deniedResults, 2);
  assert.equal(receipt.promotionEligible, false);
});

test("a correct answer with incomplete TUI evidence stays out of the numerator", async () => {
  const input = await fixture();
  input.result.results[0].summary.terminalTimelineOk = false;
  input.result.results[0].summary.uiOk = false;
  const receipt = audit(input);
  assert.equal(receipt.integrity.validSingleRun, true);
  assert.equal(receipt.score.passes, 1);
  assert.deepEqual(receipt.reliability.findings, [{ code: "ui-incomplete", count: 1 }]);
  assert.equal(receipt.promotionEligible, false);
});

test("an earlier correct marker cannot replace the final completed-terminal answer", async () => {
  const input = await fixture({ visibleAnswers: { 0: ["alpha", "superseding-wrong-answer"] } });
  const receipt = audit(input);
  assert.equal(receipt.score.passes, 1);
  assert.equal(
    receipt.integrity.violations.some(({ code }) => code === "owner-artifact-evidence-invalid"),
    true,
  );
  assert.equal(receipt.promotionEligible, false);
});

test("fresh rows from another campaign cannot be mosaicked into one envelope", async () => {
  const input = await fixture();
  input.result.results[0].campaign.campaign_id = "87654321-4321-4321-8321-cba987654321";
  const receipt = audit(input);
  const codes = new Set(receipt.integrity.violations.map(({ code }) => code));
  assert.equal(codes.has("campaign-id-mismatch"), true);
  assert.equal(codes.has("campaign-id-not-uniform"), true);
  assert.equal(receipt.promotionEligible, false);
});

test("a custom source lock remains diagnostic-only", async () => {
  const input = await fixture();
  const receipt = audit(input, { canonicalSourceLockBytes: Buffer.from("different-lock") });
  assert.equal(receipt.cohort.sourceLockCanonical, false);
  assert.equal(
    receipt.integrity.violations.some(({ code }) => code === "source-lock-not-canonical"),
    true,
  );
  assert.equal(receipt.promotionEligible, false);
});

test("a declared route cannot replace the runtime-produced route artifact", async () => {
  const input = await fixture();
  input.result.results[0].campaign.runtime_route.model = "different-model";
  const receipt = audit(input);
  assert.equal(
    receipt.integrity.violations.some(({ code }) => code === "runtime-provider-route-unverified"),
    true,
  );
  assert.equal(receipt.promotionEligible, false);
});

test("capability evidence is never an input to canonical GAIA correctness", async () => {
  const input = await fixture();
  input.result.results[0].capabilityEvidence = {
    required: true,
    ok: false,
    capability: "untrusted-private-capability-label",
  };
  delete input.result.results[1].capabilityEvidence;
  const receipt = audit(input);
  assert.equal(receipt.score.passes, 2);
  assert.equal(receipt.score.capabilityEvidenceAffectsScore, false);
  assert.equal(receipt.promotionEligible, true);
  assert.equal(JSON.stringify(receipt).includes("untrusted-private-capability-label"), false);
});

test("the CLI requires an explicit route and strict whole-task tool cap", () => {
  assert.deepEqual(
    parseGaiaSingleRunArgs([
      "--spec", "spec.json",
      "--result", "result.json",
      "--backend", EXPECTED_PROVIDER.backend,
      "--model", EXPECTED_PROVIDER.model,
      "--effort", EXPECTED_PROVIDER.effort,
      "--max-tool-calls", String(MAX_TOOL_CALLS),
      "--json",
    ]),
    {
      lockPath: new URL("./source-locks/gaia-validation.lock.json", import.meta.url).pathname,
      targetAccuracy: 0.95,
      json: true,
      specPath: "spec.json",
      resultPath: "result.json",
      expectedBackend: EXPECTED_PROVIDER.backend,
      expectedModel: EXPECTED_PROVIDER.model,
      expectedEffort: EXPECTED_PROVIDER.effort,
      maxToolCalls: MAX_TOOL_CALLS,
    },
  );
  assert.throws(
    () => parseGaiaSingleRunArgs(["--spec", "spec.json", "--result", "result.json"]),
    /--backend, --model, --effort, and --max-tool-calls are required/u,
  );
  assert.throws(
    () => parseGaiaSingleRunArgs([
      "--spec", "a", "--result", "b", "--backend", "bad route", "--model", "m", "--effort", "e",
      "--max-tool-calls", "32",
    ]),
    /safe provider-route identifier/u,
  );
  assert.throws(
    () => parseGaiaSingleRunArgs([
      "--spec", "a", "--result", "b", "--backend", "b", "--model", "m", "--effort", "e",
      "--max-tool-calls", "0",
    ]),
    /integer from 1 through 256/u,
  );
  assert.throws(
    () => parseGaiaSingleRunArgs([
      "--spec", "a", "--result", "b", "--backend", "b", "--model", "m", "--effort", "e",
      "--max-tool-calls", "32", "--unknown",
    ]),
    /unknown option/u,
  );
});
