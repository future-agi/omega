import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  computeEvidenceRootHash,
  generateEvidenceManifest,
  PublicEvidenceManifestError,
} from "./evidence-manifest.mjs";
import { sanitizePublicResult } from "./public-result.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cliPath = resolve(here, "evidence-manifest.mjs");
const fixedTime = new Date("2026-07-10T12:34:56.000Z");

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function writeFixture(root, relativePath, contents, mtime = fixedTime) {
  const path = resolve(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
  utimesSync(path, mtime, mtime);
  return path;
}

test("manifest generation is sorted, content-addressed, and deterministic", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-evidence-manifest-"));
  try {
    const runsDir = resolve(root, "runs");
    mkdirSync(runsDir);
    const fixtures = [
      ["z/result.json", "result auth value"],
      ["a/live.raw.txt", "raw text auth value"],
      ["a/live.raw.timeline.json", "timeline auth value"],
      ["a/live.raw.screen.json", "screen auth value"],
      ["a/live.raw.turns.json", "turns auth value"],
      ["a/live.raw.semantic-oracle.json", "oracle auth value"],
      ["a/live.raw.probe.json", "probe auth value"],
      ["a/preflight.json", "preflight auth value"],
      ["a/live.raw", "raw auth value"],
      ["a/cycle.json", "cycle auth value"],
    ];
    for (const [path, contents] of fixtures) writeFixture(runsDir, path, contents);
    writeFixture(runsDir, "a/notes.json", "not public evidence");
    writeFixture(runsDir, "a/result.json.bak", "not a result");

    const corpusPath = writeFixture(root, "corpus.json", "corpus private value");
    const summaryPath = writeFixture(root, "summary.json", "summary private value");
    const sourceLockPath = writeFixture(root, "source-lock.json", "source lock private value");
    const options = {
      runsDir,
      corpus: corpusPath,
      summary: summaryPath,
      sourceLock: sourceLockPath,
    };

    const first = await generateEvidenceManifest(options);
    const second = await generateEvidenceManifest(options);
    assert.deepEqual(second, first);
    assert.equal(JSON.stringify(second), JSON.stringify(first));
    assert.equal(first.schemaVersion, 2);
    assert.equal(first.rootHashScope, "corpus-and-evidence/v1");

    assert.deepEqual(first.entries.map((entry) => entry.path), [
      "a/cycle.json",
      "a/live.raw",
      "a/live.raw.probe.json",
      "a/live.raw.screen.json",
      "a/live.raw.semantic-oracle.json",
      "a/live.raw.timeline.json",
      "a/live.raw.turns.json",
      "a/live.raw.txt",
      "a/preflight.json",
      "z/result.json",
    ]);
    assert.deepEqual(first.entries.map((entry) => entry.kind), [
      "cycle",
      "raw",
      "probe",
      "screen",
      "semantic-oracle",
      "timeline",
      "turns",
      "raw-text",
      "preflight",
      "result",
    ]);

    for (const entry of first.entries) {
      const fixture = fixtures.find(([path]) => path === entry.path);
      assert.ok(fixture, entry.path);
      assert.equal(entry.size, Buffer.byteLength(fixture[1]));
      assert.equal(entry.sha256, sha256(fixture[1]));
    }

    assert.deepEqual(first.corpus, {
      sha256: sha256("corpus private value"),
      summarySha256: sha256("summary private value"),
      sourceLockSha256: sha256("source lock private value"),
    });
    assert.equal(first.totals.files, fixtures.length);
    assert.equal(
      first.totals.bytes,
      fixtures.reduce((total, [, contents]) => total + Buffer.byteLength(contents), 0),
    );
    assert.deepEqual(
      Object.fromEntries(Object.entries(first.totals.byKind).map(([kind, value]) => [kind, value.files])),
      {
        result: 1,
        cycle: 1,
        preflight: 1,
        probe: 1,
        "semantic-oracle": 1,
        turns: 1,
        screen: 1,
        timeline: 1,
        raw: 1,
        "raw-text": 1,
      },
    );
    assert.equal(first.rootHash, computeEvidenceRootHash([...first.entries].reverse(), first.corpus));

    const serialized = JSON.stringify(first);
    assert.equal(serialized.includes(root), false);
    assert.doesNotMatch(serialized, /auth value|private value/);

    const touchedTime = new Date("2026-07-11T00:00:00.000Z");
    utimesSync(resolve(runsDir, "a/cycle.json"), touchedTime, touchedTime);
    const touched = await generateEvidenceManifest(options);
    assert.deepEqual(touched, first, "metadata-only changes do not alter a content-addressed manifest");

    writeFixture(root, "summary.json", "changed summary private value", touchedTime);
    const changedSummary = await generateEvidenceManifest(options);
    assert.notEqual(changedSummary.rootHash, first.rootHash, "the root hash binds corpus provenance");
    writeFixture(root, "summary.json", "summary private value", fixedTime);

    writeFixture(runsDir, "a/cycle.json", "CYCLE auth value", touchedTime);
    const changed = await generateEvidenceManifest(options);
    assert.notEqual(changed.rootHash, first.rootHash);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("manifest traversal prunes private, dependency, and hidden cache trees", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-evidence-pruning-"));
  const lockedPaths = [];
  try {
    const runsDir = resolve(root, "runs");
    mkdirSync(runsDir);
    writeFixture(runsDir, "result.json", "public result");
    writeFixture(runsDir, "visible/nested.raw.txt", "public raw text");
    writeFixture(runsDir, ".published/public.probe.json", "public hidden directory");

    const prunedDirectories = [
      ".private",
      ".omega-probe-private-auth-token",
      "node_modules",
      ".cache",
      ".cache-v2",
      ".progress-diagnose-cache",
      ".npm",
      ".pnpm-store",
      ".turbo",
    ];
    for (const directory of prunedDirectories) {
      const path = resolve(runsDir, "visible", directory);
      writeFixture(path, "nested/result.json", `private ${directory}`);
      chmodSync(path, 0o000);
      lockedPaths.push(path);
    }

    writeFixture(runsDir, ".omega-probe-private-auth.raw", "private matching file");
    const manifest = await generateEvidenceManifest({ runsDir });
    assert.deepEqual(manifest.entries.map((entry) => entry.path), [
      ".published/public.probe.json",
      "result.json",
      "visible/nested.raw.txt",
    ]);
    assert.equal(manifest.totals.files, 3);
    assert.equal(JSON.stringify(manifest).includes("private"), false);
  } finally {
    for (const path of lockedPaths) chmodSync(path, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI emits and writes the same content-only manifest", () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-evidence-cli-"));
  try {
    const runsDir = resolve(root, "runs");
    const outPath = resolve(root, "out", "manifest.json");
    const corpusPath = writeFixture(root, "corpus.json", "cli corpus secret");
    const summaryPath = writeFixture(root, "summary.json", "cli summary secret");
    const sourceLockPath = writeFixture(root, "source-lock.json", "cli source lock secret");
    writeFixture(runsDir, "run/preflight.json", "cli evidence secret");

    const run = spawnSync(process.execPath, [
      cliPath,
      "--runs-dir",
      runsDir,
      "--corpus",
      corpusPath,
      "--summary",
      summaryPath,
      "--source-lock",
      sourceLockPath,
      "--out",
      outPath,
      "--json",
    ], {
      encoding: "utf8",
      env: { ...process.env, OMEGA_AUTH_TOKEN: "environment-auth-secret" },
    });

    assert.equal(run.status, 0, run.stderr || run.stdout);
    const stdoutManifest = JSON.parse(run.stdout);
    const writtenManifest = JSON.parse(readFileSync(outPath, "utf8"));
    assert.deepEqual(writtenManifest, stdoutManifest);
    assert.equal(stdoutManifest.entries[0].path, "run/preflight.json");
    assert.equal(stdoutManifest.corpus.sha256, sha256("cli corpus secret"));
    assert.equal(stdoutManifest.corpus.summarySha256, sha256("cli summary secret"));
    assert.equal(stdoutManifest.corpus.sourceLockSha256, sha256("cli source lock secret"));
    assert.doesNotMatch(
      run.stdout,
      /cli evidence secret|cli corpus secret|cli summary secret|cli source lock secret|environment-auth-secret/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("public manifest includes scanned artifacts and classifies unsafe evidence as private", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-public-evidence-"));
  try {
    const runsDir = resolve(root, "runs");
    const publicResult = sanitizePublicResult({
      label: "synthetic-public-run",
      status: "completed",
      results: [
        {
          id: "synthetic-task",
          verdict: { typed: true, settled: true, answer: "A benign synthetic agent answer." },
          summary: { uiOk: true, taskOk: true, reason: "pass" },
          evaluator: {
            kind: "synthetic-evaluator/v1",
            required: true,
            pass: true,
            checks: [{ id: "exact_match", pass: true, evidence: { comparison: "normalized-exact" } }],
            source: "synthetic-evaluator@v1",
            evidence: { evaluated: true, referenceValuesRedacted: true },
          },
        },
      ],
    });
    const publicEvaluator = publicResult.results[0].evaluator;
    writeFixture(runsDir, "safe/result.json", `${JSON.stringify(publicResult)}\n`);
    writeFixture(runsDir, "safe/official.semantic-oracle.json", `${JSON.stringify(publicEvaluator)}\n`);
    writeFixture(runsDir, "legacy/result.json", JSON.stringify({
      id: "synthetic-legacy-task",
      oracle: {
        kind: "synthetic-private-oracle/v1",
        required: true,
        pass: true,
        checks: [{
          id: "exact_match",
          pass: true,
          evidence: {
            comparison: "normalized-exact",
            operands: ["synthetic expected operand", "synthetic observed operand"],
          },
        }],
      },
      fixture: { payload: "synthetic private fixture" },
    }));
    writeFixture(runsDir, "safe/session.raw.txt", "synthetic raw terminal content");

    const manifest = await generateEvidenceManifest({ runsDir, mode: "public" });
    assert.deepEqual(manifest.entries.map(({ path }) => path), [
      "safe/official.semantic-oracle.json",
      "safe/result.json",
    ]);
    assert.deepEqual(manifest.publication, {
      mode: "public",
      unsafeArtifactPolicy: "exclude",
      includedFiles: 2,
      privateArtifacts: [
        {
          path: "legacy/result.json",
          kind: "result",
          classification: "private",
          issues: [{ code: "result-schema-not-public", path: "$" }],
        },
        {
          path: "safe/session.raw.txt",
          kind: "raw-text",
          classification: "private",
          issues: [{ code: "unsupported-public-artifact-kind", path: "$" }],
        },
      ],
    });
    assert.equal(manifest.totals.files, 2);
    assert.doesNotMatch(
      JSON.stringify(manifest),
      /synthetic expected operand|synthetic observed operand|synthetic private fixture|synthetic raw terminal content/u,
    );

    const cli = spawnSync(process.execPath, [cliPath, "--runs-dir", runsDir, "--public", "--json"], {
      encoding: "utf8",
    });
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    const cliManifest = JSON.parse(cli.stdout);
    assert.deepEqual(
      cliManifest.entries.map(({ path }) => path),
      manifest.entries.map(({ path }) => path),
    );
    assert.equal(cliManifest.publication.privateArtifacts.length, 2);

    const refused = spawnSync(process.execPath, [
      cliPath,
      "--runs-dir",
      runsDir,
      "--public",
      "--refuse-private",
    ], { encoding: "utf8" });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /legacy\/result\.json.*result-schema-not-public/u);
    assert.doesNotMatch(refused.stderr, /synthetic expected operand|synthetic private fixture/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("public manifest can refuse an existing unsafe result artifact", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-public-evidence-refusal-"));
  try {
    const runsDir = resolve(root, "runs");
    writeFixture(runsDir, "existing/result.json", JSON.stringify({
      id: "synthetic-task",
      oracle: {
        kind: "synthetic-private-oracle/v1",
        pass: true,
        checks: { expected_value: "synthetic private expected value" },
      },
    }));
    await assert.rejects(
      generateEvidenceManifest({
        runsDir,
        mode: "public",
        unsafeArtifactPolicy: "error",
      }),
      (error) => {
        assert.ok(error instanceof PublicEvidenceManifestError);
        assert.equal(error.artifact.path, "existing/result.json");
        assert.match(error.message, /result-schema-not-public/u);
        assert.doesNotMatch(error.message, /synthetic private expected value/u);
        return true;
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
