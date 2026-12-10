import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertPublicArtifactSafe,
  PublicArtifactSafetyError,
  sanitizePublicEvaluator,
  sanitizePublicResult,
  scanPublicArtifact,
  scanSerializedPublicArtifact,
} from "./public-result.mjs";
import { evaluateOfficialWebArenaStringMatch } from "./webarena-official-evaluator.mjs";

const digestA = "a".repeat(64);
const digestB = "b".repeat(64);

function officialRedactedEvaluator() {
  return {
    kind: "webarena-official-string-match/v1",
    required: true,
    pass: true,
    checks: [
      {
        id: "exact_match",
        pass: true,
        evidence: { comparison: "webarena-normalized-exact" },
      },
      {
        id: "must_include_1",
        pass: true,
        evidence: { comparison: "webarena-normalized-include-with-singleton-guard" },
      },
    ],
    source: "github:synthetic/webarena@test config_files/test.raw.json",
    evidence: {
      evaluated: true,
      evalTypes: ["string_match"],
      referenceValuesRedacted: true,
    },
  };
}

test("public result sanitizer structurally projects identity, verdicts, and evaluators", () => {
  const privateResult = {
    label: "synthetic-run",
    runDir: "/synthetic/private/run",
    status: "completed",
    credentials: { password: "synthetic-password-value" },
    results: [
      {
        id: "synthetic-task-1",
        category: "browser",
        family: "webarena",
        fingerprints: {
          materialFingerprintAlgorithm: "material-task/v1",
          materialTaskSha256: digestA,
          sourceCorpusSha256: digestB,
        },
        campaign: {
          kind: "campaign-state/v1",
          selected: true,
          provider_attempted: true,
          evaluator_ran: true,
          accepted: true,
          provider: { backend: "synthetic-provider", mock: false, apiKey: "synthetic-key" },
          raw_pty: "/synthetic/private/session.raw",
        },
        verdict: {
          ok: true,
          typed: true,
          settled: true,
          submitEchoed: true,
          answer: "The agent answer may discuss expected UI behavior and reference documentation.",
          rawPrompt: "synthetic hidden prompt",
        },
        summary: { typed: true, settled: true, uiOk: true, taskOk: true, reason: "pass" },
        oracle: {
          kind: "synthetic-private-oracle/v1",
          required: true,
          pass: true,
          source: "synthetic-evaluator@v1",
          checks: {
            exact_match: true,
            expected_value: "synthetic expected operand",
            observed_value: "synthetic observed operand",
            nested_details: [{ comparison_operand: "synthetic hidden operand" }],
          },
          evidence: {
            evaluated: true,
            referenceValuesRedacted: true,
            rawComparison: {
              left: "synthetic reference operand",
              right: "synthetic agent operand",
            },
          },
        },
        fixture: { payload: { hiddenTests: ["synthetic hidden assertion"] } },
        expectedAnswer: "synthetic expected answer",
        diag: { answerPreview: "synthetic preview", goldHit: true },
      },
    ],
  };

  const output = sanitizePublicResult(privateResult);
  assert.deepEqual(output, {
    label: "synthetic-run",
    status: "completed",
    results: [
      {
        id: "synthetic-task-1",
        category: "browser",
        family: "webarena",
        fingerprints: {
          materialFingerprintAlgorithm: "material-task/v1",
          materialTaskSha256: digestA,
          sourceCorpusSha256: digestB,
        },
        campaign: {
          kind: "campaign-state/v1",
          selected: true,
          provider_attempted: true,
          evaluator_ran: true,
          accepted: true,
          provider: { backend: "synthetic-provider", mock: false },
        },
        verdict: {
          ok: true,
          typed: true,
          settled: true,
          submitEchoed: true,
          answer: "The agent answer may discuss expected UI behavior and reference documentation.",
        },
        summary: { reason: "pass", typed: true, settled: true, uiOk: true, taskOk: true },
        oracle: {
          kind: "synthetic-private-oracle/v1",
          required: true,
          pass: true,
          checks: [{ id: "exact_match", pass: true }],
          source: "synthetic-evaluator@v1",
          evidence: { evaluated: true, referenceValuesRedacted: true },
        },
      },
    ],
  });
  assert.equal(scanPublicArtifact(privateResult, { kind: "result" }).safe, false);
  assert.equal(scanPublicArtifact(output, { kind: "result" }).safe, true);
  assert.equal(scanSerializedPublicArtifact(JSON.stringify(output), { kind: "result" }).safe, true);

  const serialized = JSON.stringify(output);
  assert.doesNotMatch(serialized, /synthetic expected operand|synthetic reference operand|synthetic hidden assertion|synthetic-password-value/);
  assert.doesNotMatch(serialized, /fixture|expectedAnswer|rawPrompt|rawComparison|apiKey/);
});

test("scanner rejects sensitive fields through nested arrays and objects", () => {
  const scan = scanPublicArtifact({
    rows: [
      {
        metadata: {
          fixturePayload: {
            cases: [{ value: "synthetic private fixture content" }],
          },
        },
      },
    ],
  });
  assert.equal(scan.safe, false);
  assert.equal(scan.classification, "private");
  assert.ok(scan.issues.some(({ code, path }) => code === "sensitive-field" && path.includes("fixturePayload")));
});

test("scanner detects evaluator structures under misleading neutral keys", () => {
  const disguisedEvaluator = {
    report: {
      details: {
        kind: "synthetic-evaluator/v1",
        required: true,
        pass: true,
        checks: [{ id: "exact_match", pass: true, evidence: { comparison: "exact", note: "synthetic operand" } }],
        evidence: { evaluated: true, harmlessNote: "synthetic reference value" },
      },
    },
  };
  const scan = scanPublicArtifact(disguisedEvaluator);
  assert.equal(scan.safe, false);
  assert.ok(scan.issues.some(({ code }) => code === "evaluator-schema-not-public"));

  const secretUnderNeutralKey = scanPublicArtifact({ note: "Bearer synthetic-token-value-12345" });
  assert.equal(secretUnderNeutralKey.safe, false);
  assert.ok(secretUnderNeutralKey.issues.some(({ code }) => code === "secret-shaped-value"));

  const credentialUnderNestedKey = scanPublicArtifact({ metadata: { apiKey: "synthetic-opaque-value" } });
  assert.equal(credentialUnderNestedKey.safe, false);
  assert.ok(credentialUnderNestedKey.issues.some(({ code }) => code === "sensitive-field"));
});

test("benign agent answers are not treated as private oracle answers", () => {
  const artifact = {
    answer: "The expected UI behavior matches the public reference documentation; no credential is included.",
  };
  assert.deepEqual(scanPublicArtifact(artifact), {
    safe: true,
    classification: "public",
    issues: [],
  });
  assert.equal(sanitizePublicResult({ id: "synthetic-task", answer: artifact.answer }).answer, artifact.answer);
});

test("official redacted evaluator shape is canonical public evidence", () => {
  const evaluator = officialRedactedEvaluator();
  assert.deepEqual(sanitizePublicEvaluator(evaluator), evaluator);
  assert.equal(scanPublicArtifact(evaluator, { kind: "semantic-oracle" }).safe, true);

  const generated = evaluateOfficialWebArenaStringMatch({
    answer: "synthetic agent value",
    referenceAnswers: { exact_match: "synthetic agent value" },
  });
  assert.deepEqual(sanitizePublicEvaluator(generated), generated);
  assert.equal(scanPublicArtifact(generated, { kind: "semantic-oracle" }).safe, true);
  assert.doesNotMatch(JSON.stringify(generated), /synthetic agent value/u);

  const unsafe = structuredClone(evaluator);
  unsafe.checks[0].evidence.operands = ["synthetic reference", "synthetic prediction"];
  assert.equal(scanPublicArtifact(unsafe, { kind: "semantic-oracle" }).safe, false);
  assert.throws(
    () => assertPublicArtifactSafe(unsafe, { kind: "semantic-oracle" }),
    PublicArtifactSafetyError,
  );
});

test("a non-terminal turn's failure CLASS and attempt count survive the public projection", () => {
  // The free-text error detail must NOT be projected (it carries model output),
  // but a closed-vocabulary class and a number can be, and must be: without them
  // an unscored attempt is undiagnosable in the campaign record.
  const projected = sanitizePublicResult({
    verdict: {
      why: "done",
      turns: [
        { turn: 12, typed: true, settled: true, submitEchoed: true },
        {
          turn: 13,
          typed: false,
          settled: false,
          submitEchoed: false,
          why: "dynamic-prompt-failed",
          failureClass: "transient-exhausted",
          attempts: 3,
          error: "dynamic prompt command failed: SECRET REFERENCE ANSWER LEAK",
        },
      ],
    },
  });
  const failed = projected.verdict.turns.at(-1);
  assert.equal(failed.failureClass, "transient-exhausted");
  assert.equal(failed.attempts, 3);
  assert.equal(failed.error, undefined);
  assert.equal(JSON.stringify(projected).includes("SECRET REFERENCE ANSWER LEAK"), false);
});

// A public row that drops its own caveats publishes only the tidy conclusion. `warnings` records
// which surface defect a passing required oracle overruled; `environmentBlocked` records that an
// origin served an anti-bot wall instead of the page. Both must survive projection.
test("publishes the waiver warnings and the anti-bot classification", () => {
  const projected = sanitizePublicResult({
    results: [{
      id: "webvoyager-google-search-7",
      family: "webvoyager",
      summary: {
        reason: "environment-blocked",
        taskOk: false,
        warnings: ["error-surfaced-waived-by-oracle"],
        environmentBlocked: {
          kind: "anti-bot-challenge",
          vendors: ["recaptcha", "cloudflare"],
          observations: 3,
        },
      },
    }],
  });

  const summary = projected.results[0].summary;
  assert.deepEqual(summary.warnings, ["error-surfaced-waived-by-oracle"]);
  assert.equal(summary.environmentBlocked.kind, "anti-bot-challenge");
  assert.deepEqual(summary.environmentBlocked.vendors, ["recaptcha", "cloudflare"]);
  assert.equal(summary.environmentBlocked.observations, 3);
});

// The evidence lines are rendered tool cards, and a browser card's detail is its raw argument JSON —
// which can carry a full URL with its query string. Keeping unbounded free text out of a public
// record is this module's entire purpose, so the classification is published without it.
test("never publishes the raw evidence lines the classification rests on", () => {
  const projected = sanitizePublicResult({
    results: [{
      id: "webvoyager-google-search-7",
      family: "webvoyager",
      summary: {
        reason: "environment-blocked",
        taskOk: false,
        environmentBlocked: {
          kind: "anti-bot-challenge",
          vendors: ["recaptcha"],
          observations: 1,
          evidence: ["Browser: open {\"url\":\"https://www.google.com/search?q=secret+query\"} blocked by anti-bot check"],
        },
      },
    }],
  });

  const blocked = projected.results[0].summary.environmentBlocked;
  assert.equal(blocked.evidence, undefined);
  assert.ok(!JSON.stringify(projected).includes("secret+query"));
});

test("strict task-cap publication keeps only the bounded verdict, diagnostic, and summary fields", () => {
  const privateSentinel = "PRIVATE STRICT CAP DETAIL MUST NOT PUBLISH";
  const privatePath = "/synthetic/private/session.raw.actions.jsonl";
  const projected = sanitizePublicResult({
    results: [{
      id: "synthetic-strict-cap-row",
      verdict: {
        ok: false,
        why: "strict-task-cap-runtime-violation",
        strictTaskCapRuntimeInvariant: false,
        strictTaskCapFailureClass: "scheduler-store-invalid",
        strictTaskCapOriginalReason: privateSentinel,
        strictTaskToolCapWitnessViolation: privatePath,
        strictTaskToolCapWitness: { protocol: "private-control", limit: 32 },
        transcript: privateSentinel,
        control: { generationToken: privateSentinel },
        private: { path: privatePath },
      },
      diag: {
        strictTaskCapRuntimeInvariant: false,
        strictTaskCapFailureClass: "scheduler-store-invalid",
        reason: privateSentinel,
        path: privatePath,
        transcript: privateSentinel,
        control: { generationToken: privateSentinel },
        private: { witness: privateSentinel },
      },
      summary: {
        typed: false,
        settled: false,
        taskOk: false,
        reason: "strict-task-cap-runtime-violation",
        strictTaskCapRuntimeInvariant: false,
        strictTaskCapFailureClass: "scheduler-store-invalid",
        strictTaskCapOriginalReason: privateSentinel,
        path: privatePath,
        transcript: privateSentinel,
        control: { generationToken: privateSentinel },
        private: { witness: privateSentinel },
      },
    }],
  });

  const row = projected.results[0];
  assert.deepEqual(row.verdict, {
    why: "strict-task-cap-runtime-violation",
    ok: false,
    strictTaskCapRuntimeInvariant: false,
    strictTaskCapFailureClass: "scheduler-store-invalid",
  });
  assert.deepEqual(row.diag, {
    strictTaskCapRuntimeInvariant: false,
    strictTaskCapFailureClass: "scheduler-store-invalid",
  });
  assert.deepEqual(row.summary, {
    reason: "strict-task-cap-runtime-violation",
    typed: false,
    settled: false,
    taskOk: false,
    strictTaskCapRuntimeInvariant: false,
    strictTaskCapFailureClass: "scheduler-store-invalid",
  });
  assert.equal(scanPublicArtifact(projected, { kind: "result" }).safe, true);
  const serialized = JSON.stringify(projected);
  assert.doesNotMatch(serialized, /PRIVATE STRICT CAP DETAIL|session\.raw|generationToken/u);
  assert.doesNotMatch(
    serialized,
    /strictTaskCapOriginalReason|strictTaskToolCapWitnessViolation|strictTaskToolCapWitness|transcript|control|private/u,
  );
});

test("strict task-cap fields survive the atomic public write shape without carrying private diagnostics", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "omega-public-result-strict-cap-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const resultPath = join(directory, "result.json");
  const temporaryPath = `${resultPath}.tmp`;
  const privateOutput = {
    label: "synthetic-strict-cap-campaign",
    runDir: "/synthetic/private/run",
    campaignId: "PRIVATE-CONTROL-CAMPAIGN-ID",
    status: "deferred",
    results: [{
      id: "synthetic-strict-cap-row",
      verdict: {
        ok: false,
        why: "strict-task-cap-runtime-violation",
        strictTaskCapRuntimeInvariant: false,
        strictTaskCapFailureClass: "strict-task-tool-cap-witness-missing",
        runtimeViolation: "PRIVATE RUNTIME REASON",
        out: "/synthetic/private/session.raw",
      },
      diag: {
        strictTaskCapRuntimeInvariant: false,
        strictTaskCapFailureClass: "strict-task-tool-cap-witness-missing",
        reason: "PRIVATE DIAGNOSTIC REASON",
        actionLogPath: "/synthetic/private/session.raw.actions.jsonl",
        transcript: "PRIVATE TRANSCRIPT",
      },
      summary: {
        typed: false,
        settled: false,
        submitEchoed: false,
        uiOk: false,
        taskOk: false,
        reason: "strict-task-cap-runtime-violation",
        strictTaskCapRuntimeInvariant: false,
        strictTaskCapFailureClass: "strict-task-tool-cap-witness-missing",
        runtimeControl: { token: "PRIVATE CONTROL TOKEN" },
      },
    }],
  };

  const publicOutput = assertPublicArtifactSafe(sanitizePublicResult(privateOutput), { kind: "result" });
  writeFileSync(temporaryPath, `${JSON.stringify(publicOutput, null, 2)}\n`);
  renameSync(temporaryPath, resultPath);
  const serialized = readFileSync(resultPath, "utf8");
  const written = JSON.parse(serialized);
  const row = written.results[0];

  assert.equal(row.verdict.strictTaskCapRuntimeInvariant, false);
  assert.equal(row.verdict.strictTaskCapFailureClass, "strict-task-tool-cap-witness-missing");
  assert.equal(row.diag.strictTaskCapRuntimeInvariant, false);
  assert.equal(row.diag.strictTaskCapFailureClass, "strict-task-tool-cap-witness-missing");
  assert.equal(row.summary.strictTaskCapRuntimeInvariant, false);
  assert.equal(row.summary.strictTaskCapFailureClass, "strict-task-tool-cap-witness-missing");
  assert.equal(scanSerializedPublicArtifact(serialized, { kind: "result" }).safe, true);
  assert.doesNotMatch(
    serialized,
    /PRIVATE|runDir|campaignId|runtimeViolation|actionLogPath|transcript|runtimeControl|session\.raw/u,
  );
});

test("strict task-cap public fields normalize unknown strings and reject wrong primitives", () => {
  const projected = sanitizePublicResult({
    verdict: {
      strictTaskCapRuntimeInvariant: "false",
      strictTaskCapFailureClass: "PRIVATE/session.raw",
    },
    diag: {
      strictTaskCapRuntimeInvariant: 0,
      strictTaskCapFailureClass: "private:capability-token",
    },
    summary: {
      strictTaskCapRuntimeInvariant: false,
      strictTaskCapFailureClass: "unclassified",
    },
  });

  assert.deepEqual(projected.verdict, {
    strictTaskCapFailureClass: "unclassified",
  });
  assert.deepEqual(projected.diag, {
    strictTaskCapFailureClass: "unclassified",
  });
  assert.deepEqual(projected.summary, {
    strictTaskCapRuntimeInvariant: false,
    strictTaskCapFailureClass: "unclassified",
  });
  assert.doesNotMatch(JSON.stringify(projected), /PRIVATE|session\.raw|capability-token/u);

  const wrongPrimitive = sanitizePublicResult({
    verdict: { strictTaskCapFailureClass: 7 },
    diag: { strictTaskCapFailureClass: false },
  });
  assert.equal(wrongPrimitive.verdict, undefined);
  assert.equal(wrongPrimitive.diag, undefined);
});
