import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  sign
} from "node:crypto";
import {
  chmodSync,
  cpSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  makeTerminalBenchEnvironmentPlan,
  readTerminalBenchTaskMaterial
} from "../../bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-environment.mjs";
import {
  FINAL50_TERMINAL_BENCH_21_AUTHORITY_SET_PROTOCOL,
  FINAL50_TERMINAL_BENCH_21_CATEGORY_TAG_DOMAIN,
  FINAL50_TERMINAL_BENCH_21_DEPENDENCY_BUNDLE_PROTOCOL,
  FINAL50_TERMINAL_BENCH_21_EVIDENCE_ENVELOPE_PROTOCOL,
  FINAL50_TERMINAL_BENCH_21_EVIDENCE_SNAPSHOT_PROTOCOL,
  FINAL50_TERMINAL_BENCH_21_JOB_VARIANT_DOMAIN,
  FINAL50_TERMINAL_BENCH_21_PAYLOAD_PROTOCOL,
  FINAL50_TERMINAL_BENCH_21_PRIOR_ATTEMPT_PROTOCOL,
  FINAL50_TERMINAL_BENCH_21_QUARANTINE_PROTOCOL,
  FINAL50_TERMINAL_BENCH_21_READINESS_PROTOCOL,
  FINAL50_TERMINAL_BENCH_21_SOURCE,
  FINAL50_TERMINAL_BENCH_21_TRUST_ANCHOR_CORE_DOMAIN,
  FINAL50_TERMINAL_BENCH_21_TRUST_ANCHOR_PROTOCOL,
  deriveTerminalBench21CategoryTagSignature,
  deriveTerminalBench21JobVariantSignature,
  terminalBench21EvidenceSigningBytes
} from "./terminal-bench-2-1.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = resolve(HERE, "..", "..");
const EXTERNAL_DATASET_ROOT = resolve(
  REPOSITORY_ROOT,
  "..",
  "terminal-bench-2-1"
);
const CAMPAIGN_ID = "terminal-bench-final50-alpha";
const RESOLVED_AT = "2026-07-24T00:00:00.000Z";
const EVIDENCE_CUTOFF_AT = "2026-07-24T00:02:00.000Z";
const ISSUED_AT = EVIDENCE_CUTOFF_AT;
const SELECTION_FREEZE_AT = EVIDENCE_CUTOFF_AT;
const TRUSTED_OBSERVED_AT = "2026-07-24T00:03:00.000Z";
const AFTER_CUTOFF_AT = "2026-07-24T00:02:01.000Z";
const EVIDENCE_REGISTRY_ID = "terminal-bench-final50-evidence";
const EVIDENCE_SNAPSHOT_ID = "terminal-bench-final50-alpha-freeze";
const SYSTEM_GIT_PATH = "/usr/bin/git";
const ADAPTER_PATH =
  "tools/final-50-sources/terminal-bench-2-1.mjs";
const TRUST_ANCHOR_PATH =
  "tools/final-50-sources/terminal-bench-2-1-trust-anchor.json";
const CORPUS_PATH =
  "bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-corpus.mjs";
const ENVIRONMENT_PATH =
  "bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-environment.mjs";
const FINGERPRINT_PATH =
  "bench/harnesses/tui-real-simulation/pty-harness/corpus-task-fingerprint.mjs";
const SOURCE_LOCK_PATH =
  "bench/harnesses/tui-real-simulation/pty-harness/source-locks/"
    + "terminal-bench-2-1.lock.json";
const TRUSTED_PATHS = [
  ADAPTER_PATH,
  CORPUS_PATH,
  ENVIRONMENT_PATH,
  FINGERPRINT_PATH,
  SOURCE_LOCK_PATH,
  TRUST_ANCHOR_PATH
];

let suite;
let sourceDataset;
let externalSourceDataset;
let validOutputPromise;
const cleanupDirectories = [];

before(async () => {
  sourceDataset = createTrustedDatasetRepository();
  cleanupDirectories.push(sourceDataset.root);
  if (existsSync(EXTERNAL_DATASET_ROOT)) {
    externalSourceDataset = createExternalTrustedDatasetRepository();
    cleanupDirectories.push(externalSourceDataset.root);
  }
  suite = await createFixture({
    recomputeFixtureLock: true,
    quarantineRecords: [
      quarantineRecord(1, "quarantine", 0),
      quarantineRecord(2, "clear", 0)
    ],
    priorAttemptRecords: [
      attemptRecord(1, 1, "interrupted")
    ]
  });
});

after(() => {
  for (const directory of cleanupDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("builds from one tree-pinned campaign snapshot and exact dependency manifest",
  async () => {
    const output = await validOutput();
    assert.equal(output.source.source, FINAL50_TERMINAL_BENCH_21_SOURCE);
    assert.equal(output.source.sourceRevision, suite.sourceRevision);
    assert.equal(output.candidates.length, 88);
    assert.equal(
      output.source.eligibleSourceTaskIds.includes(suite.taskIds[1]),
      false
    );

    const bundleText = output.source.eligibilityExtractorBytes.toString("utf8");
    const bundle = JSON.parse(bundleText);
    assert.equal(bundleText, canonicalJson(bundle));
    assert.equal(
      bundle.protocol,
      FINAL50_TERMINAL_BENCH_21_DEPENDENCY_BUNDLE_PROTOCOL
    );
    assert.deepEqual(
      bundle.files.map(({ path }) => path),
      TRUSTED_PATHS
    );
    for (const file of bundle.files) {
      assert.ok(Array.isArray(file.declaredImports));
      for (const edge of file.declaredImports) {
        assert.deepEqual(
          Object.keys(edge).sort(),
          ["specifier", "target"]
        );
      }
      const exactBytes = readFileSync(resolve(suite.trusted.root, file.path));
      assert.equal(file.contentBase64, exactBytes.toString("base64"));
      assert.equal(file.contentSha256, sha256Hex(exactBytes));
    }

    const evidenceEnvelope = JSON.parse(
      output.source.readinessSnapshotBytes.toString("utf8")
    );
    assert.equal(
      evidenceEnvelope.protocol,
      FINAL50_TERMINAL_BENCH_21_EVIDENCE_ENVELOPE_PROTOCOL
    );
    assert.equal(
      evidenceEnvelope.evidenceSnapshotBase64,
      suite.options.evidenceSnapshotBytes.toString("base64")
    );
    assert.deepEqual(
      output.source.readinessSnapshotBytes,
      output.source.quarantineLedgerBytes
    );
    assert.deepEqual(
      output.source.readinessSnapshotBytes,
      output.source.priorAttemptLedgerBytes
    );
  });

test("model-visible material is secret-free and evaluator bytes come from the tree",
  async () => {
    const output = await validOutput();
    const candidate = output.candidates[0];
    const prompt = candidate.promptBytes.toString("utf8");
    const payloadText = candidate.payloadBytes.toString("utf8");
    const payload = JSON.parse(payloadText);

    assert.ok(prompt.length > 0);
    assert.equal(payloadText, canonicalJson(payload));
    assert.equal(payload.protocol, FINAL50_TERMINAL_BENCH_21_PAYLOAD_PROTOCOL);
    assert.match(payload.runtime.dockerImage, /@sha256:[0-9a-f]{64}$/u);
    assert.deepEqual(
      candidate.evaluator.implementationBytes,
      readFileSync(resolve(suite.trusted.root, ENVIRONMENT_PATH))
    );
    for (const forbidden of [
      "solution/solve.sh",
      "tests/test.sh",
      suite.authority.publicKeySpkiDerBase64,
      suite.options.evidenceSnapshotBytes.toString("base64")
    ]) {
      assert.equal(prompt.includes(forbidden), false);
      assert.equal(payloadText.includes(forbidden), false);
    }
  });

test("payload decoder is untrusted and cannot mint Final-50 execution authority",
  async () => {
    const output = await validOutput();
    const candidate = output.candidates[0];
    const routingIdentity = {
      taskId: candidate.taskId,
      sourceTaskId: candidate.sourceTaskId,
      source: candidate.source,
      sourceRevision: candidate.sourceRevision
    };
    const task = suite.adapter.terminalBench21DecodeFrozenPayloadTask(
      candidate.payloadBytes,
      routingIdentity
    );
    const payload = parse(candidate.payloadBytes);

    assert.equal(task.id, candidate.taskId);
    assert.equal(task.family, "terminal-bench");
    assert.equal(
      task.terminalBench.contentSha256,
      payload.taskMaterial.contentSha256
    );
    assert.equal(
      task.terminalBench.materialSnapshotSha256,
      payload.taskMaterial.materialSnapshotSha256
    );
    assert.equal(
      task.terminalBench.testsSnapshotSha256,
      payload.taskMaterial.testsSnapshotSha256
    );
    assert.equal(Object.hasOwn(task.terminalBench, "frozenRuntime"), false);

    const plan = makeTerminalBenchEnvironmentPlan(
      task,
      resolve(suite.trusted.root, "execution-workspace"),
      {
        taskDir: resolve(suite.sourceDataset.root, candidate.sourceTaskId),
        nonce: "frozen-payload-bridge"
      }
    );
    assert.equal(plan.runtimeBinding.mode, "legacy-tui-corpus-unfrozen");
    assert.equal(plan.image, payload.runtime.originalImageReference);
    assert.equal(plan.runtimeBinding.manifestDigest, null);

    const forgedIdentity = {
      ...routingIdentity,
      payloadSha256: sha256Hex(candidate.payloadBytes)
    };
    assertAdapterError(
      () => suite.adapter.terminalBench21ExecutionTaskFromFrozenPayload(
        candidate.payloadBytes,
        forgedIdentity
      ),
      "routingIdentity: must contain exactly"
    );

    const compatibilityTask = suite.adapter.terminalBench21ExecutionTaskFromFrozenPayload(
      candidate.payloadBytes,
      routingIdentity
    );
    assert.equal(
      Object.hasOwn(compatibilityTask.terminalBench, "frozenRuntime"),
      false
    );

    assertAdapterError(
      () => suite.adapter.terminalBench21DecodeFrozenPayloadTask(
        Buffer.from(JSON.stringify(payload, null, 2), "utf8"),
        routingIdentity
      ),
      "payloadBytes: must contain exact canonical JSON bytes"
    );
    const runtimeDrift = structuredClone(payload);
    runtimeDrift.runtime.manifestDigest = `sha256:${"e".repeat(64)}`;
    runtimeDrift.runtime.dockerImage = runtimeDrift.runtime.dockerImage.replace(
      /sha256:[0-9a-f]{64}$/u,
      runtimeDrift.runtime.manifestDigest
    );
    const forgedPayloadTask = suite.adapter.terminalBench21DecodeFrozenPayloadTask(
      canonicalBytes(runtimeDrift),
      routingIdentity
    );
    assert.equal(
      Object.hasOwn(forgedPayloadTask.terminalBench, "frozenRuntime"),
      false
    );
    assertAdapterError(
      () => suite.adapter.terminalBench21DecodeFrozenPayloadTask(
        candidate.payloadBytes,
        { ...routingIdentity, taskId: `${routingIdentity.taskId}-other` }
      ),
      "routingIdentity.taskId: must equal"
    );

    const digestDrift = structuredClone(payload);
    digestDrift.runtime.manifestDigest = `sha256:${"f".repeat(64)}`;
    assertAdapterError(
      () => suite.adapter.terminalBench21DecodeFrozenPayloadTask(
        canonicalBytes(digestDrift),
        routingIdentity
      ),
      "payload.runtime.dockerImage: must equal"
    );
    const platformDrift = structuredClone(payload);
    platformDrift.runtime.platform.architecture = "arm64";
    assertAdapterError(
      () => suite.adapter.terminalBench21DecodeFrozenPayloadTask(
        canonicalBytes(platformDrift),
        routingIdentity
      ),
      "payload.runtime.platform.architecture: must equal"
    );
  });

test("the production lock rejects independently generated source bytes",
  async () => {
    const productionLockFixture = await createFixture({
      recomputeFixtureLock: false,
      quarantineRecords: [],
      priorAttemptRecords: []
    });
    await assertAdapterRejects(
      productionLockFixture.adapter.buildTerminalBench21Final50Source(
        productionLockFixture.options
      ),
      "NO-GO: exact declared dependency manifest or locked source material "
        + "could not execute: Terminal-Bench task adaptive-rejection-sampler "
        + "does not match its locked content hash"
    );
  });

test("the external official corpus exercises all 89 source layouts",
  { skip: !existsSync(EXTERNAL_DATASET_ROOT) },
  async () => {
    assert.notEqual(externalSourceDataset, undefined);
    const officialFixture = await createFixture({
      recomputeFixtureLock: true,
      quarantineRecords: [],
      priorAttemptRecords: [],
      datasetOverride: externalSourceDataset
    });
    const output =
      await officialFixture.adapter.buildTerminalBench21Final50Source(
        officialFixture.options
      );
    assert.equal(output.candidates.length, 89);
    assert.deepEqual(
      output.candidates.map(({ sourceTaskId }) => sourceTaskId),
      officialFixture.taskIds
    );
  });

test("the external official corpus preserves the known install-windows NO-GO",
  { skip: !existsSync(EXTERNAL_DATASET_ROOT) },
  async () => {
    assert.notEqual(externalSourceDataset, undefined);
    const productionLockFixture = await createFixture({
      recomputeFixtureLock: false,
      quarantineRecords: [],
      priorAttemptRecords: [],
      datasetOverride: externalSourceDataset
    });
    await assertAdapterRejects(
      productionLockFixture.adapter.buildTerminalBench21Final50Source(
        productionLockFixture.options
      ),
      "NO-GO: exact declared dependency manifest or locked source material "
        + "could not execute: Terminal-Bench task install-windows-3.11 "
        + "does not match its locked content hash"
    );
  });

test("older signed ledger heads cannot hide later quarantine or attempts",
  async (t) => {
    await t.test("prior-attempt head replay", async () => {
      const oldHead = ledgerHead(
        "terminal-bench-prior-attempts",
        "prior-attempt",
        []
      );
      const oldReceipt = makeReceipt(
        suite,
        FINAL50_TERMINAL_BENCH_21_PRIOR_ATTEMPT_PROTOCOL,
        {
          sourceLockSha256: suite.sourceLockSha256,
          authoritativeHead: oldHead,
          records: []
        }
      );
      await assertAdapterRejects(
        buildSource({
          ...cloneOptions(),
          priorAttemptReceiptBytes: oldReceipt
        }),
        "authoritativeHead.headSequence: must equal 1"
      );
    });

    await t.test("quarantine head replay", async () => {
      const oldHead = ledgerHead(
        "terminal-bench-quarantine",
        "quarantine",
        []
      );
      const oldReceipt = makeReceipt(
        suite,
        FINAL50_TERMINAL_BENCH_21_QUARANTINE_PROTOCOL,
        {
          sourceLockSha256: suite.sourceLockSha256,
          authoritativeHead: oldHead,
          records: []
        }
      );
      await assertAdapterRejects(
        buildSource({
          ...cloneOptions(),
          quarantineReceiptBytes: oldReceipt
        }),
        "authoritativeHead.headSequence: must equal 2"
      );
    });
  });

test("one-shot snapshot commits all three exact receipt hashes", async () => {
  const snapshot = parse(suite.options.evidenceSnapshotBytes);
  delete snapshot.signature;
  snapshot.evidence.priorAttemptReceiptSha256 = "0".repeat(64);
  const resigned = signUnsignedReceipt(snapshot, suite.authority, suite.adapter);

  await assertAdapterRejects(
    buildSource({
      ...cloneOptions(),
      evidenceSnapshotBytes: resigned
    }),
    "evidenceSnapshotBytes.sha256: must equal"
  );
});

test("future receipt and evidence timestamps are rejected", async (t) => {
  await t.test("future issuedAt", async () => {
    const receipt = parse(suite.options.readinessReceiptBytes);
    delete receipt.signature;
    receipt.issuedAt = AFTER_CUTOFF_AT;
    const resigned = signUnsignedReceipt(receipt, suite.authority, suite.adapter);
    await assertAdapterRejects(
      buildSource({
        ...cloneOptions(),
        readinessReceiptBytes: resigned
      }),
      "issuedAt: must not be after"
    );
  });

  await t.test("readiness observed after cutoff", async () => {
    const receipt = parse(suite.options.readinessReceiptBytes);
    delete receipt.signature;
    receipt.evidence.readinessResults[0].checkedAt = AFTER_CUTOFF_AT;
    const resigned = signUnsignedReceipt(receipt, suite.authority, suite.adapter);
    await assertAdapterRejects(
      buildSource({
        ...cloneOptions(),
        readinessReceiptBytes: resigned
      }),
      "checkedAt: must not be after"
    );
  });
});

test("anchor freeze is exact and cannot exceed its pinned observation time",
  async (t) => {
    await t.test("cutoff must equal freeze", async () => {
      const fixture = await createFixture({
        recomputeFixtureLock: true,
        quarantineRecords: [],
        priorAttemptRecords: [],
        trustAnchorMutator: (anchor) => {
          anchor.selectionFreezeAt = TRUSTED_OBSERVED_AT;
        }
      });
      await assertAdapterRejects(
        fixture.adapter.buildTerminalBench21Final50Source(fixture.options),
        "evidenceCutoffAt: must equal"
      );
    });
    await t.test("freeze cannot be later than observation", async () => {
      const fixture = await createFixture({
        recomputeFixtureLock: true,
        quarantineRecords: [],
        priorAttemptRecords: [],
        trustAnchorMutator: (anchor) => {
          anchor.trustedObservedAt = RESOLVED_AT;
        }
      });
      await assertAdapterRejects(
        fixture.adapter.buildTerminalBench21Final50Source(fixture.options),
        "selectionFreezeAt: must not be after"
      );
    });
  });

test("runtime identities, NODE_OPTIONS, and executable execArgv fail closed",
  async (t) => {
    await t.test("tree-pinned Node identity", async () => {
      await assert.rejects(
        createFixture({
          recomputeFixtureLock: true,
          quarantineRecords: [],
          priorAttemptRecords: [],
          trustAnchorMutator: (anchor) => {
            anchor.runtimeIdentities.node.executableSha256 = "0".repeat(64);
          }
        }),
        /runtimeIdentities\.node\.executableSha256: must equal/u
      );
    });

    await t.test("tree-pinned system Git identity", async () => {
      await assert.rejects(
        createFixture({
          recomputeFixtureLock: true,
          quarantineRecords: [],
          priorAttemptRecords: [],
          trustAnchorMutator: (anchor) => {
            anchor.runtimeIdentities.git.executableSha256 = "0".repeat(64);
          }
        }),
        /runtimeIdentities\.git\.executableSha256: must equal/u
      );
    });

    await t.test("ambient PATH is not a Git trust input", () => {
      const previousPath = process.env.PATH;
      process.env.PATH = "/definitely-not-a-git-directory";
      try {
        const verified = suite.adapter.verifyTerminalBench21TrustedRelease({
          repositoryPath: suite.trusted.root,
          trustedReleaseCommit: suite.trusted.commit,
          trustedReleaseGitTree: suite.trusted.tree
        });
        assert.equal(verified.releaseGitTree, suite.trusted.tree);
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
      }
    });

    await t.test("NODE_OPTIONS", () => {
      const previous = process.env.NODE_OPTIONS;
      process.env.NODE_OPTIONS = "--require=/tmp/attacker.cjs";
      try {
        assertAdapterError(
          () => suite.adapter.verifyTerminalBench21TrustedRelease({
            repositoryPath: suite.trusted.root,
            trustedReleaseCommit: suite.trusted.commit,
            trustedReleaseGitTree: suite.trusted.tree
          }),
          "runtime.process.env.NODE_OPTIONS"
        );
      } finally {
        if (previous === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = previous;
      }
    });

    await t.test("execArgv preload", () => {
      process.execArgv.push("--import=data:text/javascript,export default 1");
      try {
        assertAdapterError(
          () => suite.adapter.verifyTerminalBench21TrustedRelease({
            repositoryPath: suite.trusted.root,
            trustedReleaseCommit: suite.trusted.commit,
            trustedReleaseGitTree: suite.trusted.tree
          }),
          "runtime.process.execArgv"
        );
      } finally {
        process.execArgv.pop();
      }
    });
  });

test("readiness binds every task to linux/amd64 exactly", async () => {
  const receipt = parse(suite.options.readinessReceiptBytes);
  delete receipt.signature;
  receipt.evidence.runtimeImages[0].platform.architecture = "arm64";
  const resigned = signUnsignedReceipt(receipt, suite.authority, suite.adapter);
  await assertAdapterRejects(
    buildSource({
      ...cloneOptions(),
      readinessReceiptBytes: resigned
    }),
    "platform.architecture: must equal \"amd64\""
  );
});

test("in-progress attempts at the freeze are represented and excluded",
  async () => {
    const active = await createFixture({
      recomputeFixtureLock: true,
      quarantineRecords: [],
      priorAttemptRecords: [attemptRecord(1, 3, "in-progress")]
    });
    const output = await active.adapter.buildTerminalBench21Final50Source(
      active.options
    );
    assert.equal(output.candidates.length, 88);
    assert.equal(
      output.source.eligibleSourceTaskIds.includes(active.taskIds[3]),
      false
    );
  });

test("a newly added and correctly resigned attacker key cannot self-authorize",
  async () => {
    const attacker = createAuthority("attacker-key");
    const receipt = parse(suite.options.readinessReceiptBytes);
    delete receipt.signature;
    receipt.issuer = issuerEnvelope(attacker);
    const attackerReceipt = signUnsignedReceipt(
      receipt,
      attacker,
      suite.adapter
    );

    await assertAdapterRejects(
      buildSource({
        ...cloneOptions(),
        readinessReceiptBytes: attackerReceipt
      }),
      "is not an externally pinned release-security authority"
    );
    await assertAdapterRejects(
      buildSource({
        ...cloneOptions(),
        trustedEvidenceAuthorities: [attacker.trusted]
      }),
      "options: must contain exactly"
    );
  });

test("signed evidence from another campaign cannot be replayed", async () => {
  const receipt = parse(suite.options.readinessReceiptBytes);
  delete receipt.signature;
  receipt.trustedCampaignId = "older-terminal-bench-campaign";
  const resigned = signUnsignedReceipt(receipt, suite.authority, suite.adapter);
  await assertAdapterRejects(
    buildSource({
      ...cloneOptions(),
      readinessReceiptBytes: resigned
    }),
    "trustedCampaignId: must equal"
  );
});

test("restricted loader rejects undeclared builtin, absolute, data, and dynamic imports",
  async (t) => {
    const corpusBytes = readFileSync(resolve(REPOSITORY_ROOT, CORPUS_PATH));
    for (const [name, statement, specifier] of [
      ["builtin", 'import "node:http";', "node:http"],
      [
        "absolute",
        'import "/tmp/omega-final50-undeclared.mjs";',
        "/tmp/omega-final50-undeclared.mjs"
      ],
      [
        "data",
        'import "data:text/javascript,export default 1";',
        "data:text/javascript,export default 1"
      ],
      [
        "dynamic",
        'await import("./undeclared-runtime.mjs");',
        "./undeclared-runtime.mjs"
      ],
      [
        "builtin escape hatch",
        'process.getBuiltinModule("node:http");',
        "process.getBuiltinModule"
      ]
    ]) {
      await t.test(name, async () => {
        await assert.rejects(
          createFixture({
            recomputeFixtureLock: true,
            quarantineRecords: [],
            priorAttemptRecords: [],
            overrides: {
              [CORPUS_PATH]: Buffer.concat([
                corpusBytes,
                Buffer.from(`\n${statement}\n`, "utf8")
              ])
            }
          }),
          (error) => {
            assert.equal(
              error?.name,
              "Final50TerminalBench21AdapterError"
            );
            assert.match(error.message, /restricted trusted-module loader/u);
            assert.ok(error.message.includes(specifier));
            return true;
          }
        );
      });
    }
  });

test("repository location cannot alter the trusted commit-to-tree relation",
  () => {
    assertAdapterError(
      () => suite.adapter.verifyTerminalBench21TrustedRelease({
        repositoryPath: suite.trusted.root,
        trustedReleaseCommit: suite.trusted.commit,
        trustedReleaseGitTree: suite.trusted.commit
      }),
      "trustedReleaseGitTree: must equal"
    );

    const sourceLockPath = resolve(suite.trusted.root, SOURCE_LOCK_PATH);
    const original = readFileSync(sourceLockPath);
    writeFileSync(sourceLockPath, Buffer.concat([
      original,
      Buffer.from("\n", "utf8")
    ]));
    runGit(suite.trusted.root, ["add", "--", SOURCE_LOCK_PATH]);
    runGit(suite.trusted.root, [
      "-c",
      "user.name=Final 50 Test",
      "-c",
      "user.email=final50@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-q",
      "-m",
      "replacement"
    ]);
    const replacement = runGit(
      suite.trusted.root,
      ["rev-parse", "HEAD"]
    ).trim();
    runGit(suite.trusted.root, ["checkout", "-q", suite.trusted.commit]);
    runGit(suite.trusted.root, ["replace", suite.trusted.commit, replacement]);
    try {
      const verified = suite.adapter.verifyTerminalBench21TrustedRelease({
        repositoryPath: suite.trusted.root,
        trustedReleaseCommit: suite.trusted.commit,
        trustedReleaseGitTree: suite.trusted.tree
      });
      assert.equal(verified.releaseGitTree, suite.trusted.tree);
    } finally {
      runGit(suite.trusted.root, ["replace", "-d", suite.trusted.commit]);
    }
  });

test("dirty dependency bytes and production injection fail closed", async () => {
  const dirty = await createFixture({
    recomputeFixtureLock: true,
    quarantineRecords: [],
    priorAttemptRecords: []
  });
  const environmentPath = resolve(dirty.trusted.root, ENVIRONMENT_PATH);
  writeFileSync(environmentPath, Buffer.concat([
    readFileSync(environmentPath),
    Buffer.from("\n// dirty after trusted commit\n", "utf8")
  ]));
  assertAdapterError(
    () => dirty.adapter.verifyTerminalBench21TrustedRelease({
      repositoryPath: dirty.trusted.root,
      trustedReleaseCommit: dirty.trusted.commit,
      trustedReleaseGitTree: dirty.trusted.tree
    }),
    "does not match its blob in the trusted release tree"
  );

  for (const injected of [
    { evaluatorImplementationBytes: Buffer.from("attacker") },
    { buildTasks: async () => [] },
    { trustedCampaignId: "caller-campaign" },
    { evidenceCutoffAt: EVIDENCE_CUTOFF_AT }
  ]) {
    await assertAdapterRejects(
      buildSource({ ...cloneOptions(), ...injected }),
      "options: must contain exactly"
    );
  }
});

test("trusted release dependencies reject unsafe Git modes and link entries", async (t) => {
  await t.test("executable dependency", async () => {
    const fixture = await createFixture({
      recomputeFixtureLock: true,
      quarantineRecords: [],
      priorAttemptRecords: []
    });
    chmodSync(resolve(fixture.trusted.root, SOURCE_LOCK_PATH), 0o755);
    runGit(fixture.trusted.root, ["add", "--", SOURCE_LOCK_PATH]);
    commitCurrentGitSnapshot(fixture.trusted.root, "make source lock executable");
    assertAdapterError(
      () => fixture.adapter.verifyTerminalBench21TrustedRelease({
        repositoryPath: fixture.trusted.root,
        trustedReleaseCommit: runGit(fixture.trusted.root, ["rev-parse", "HEAD"]).trim(),
        trustedReleaseGitTree: runGit(fixture.trusted.root, ["rev-parse", "HEAD^{tree}"]).trim()
      }),
      "trustedDependencies[4].mode: must equal \"100644\""
    );
  });

  await t.test("symlink dependency", async () => {
    const fixture = await createFixture({
      recomputeFixtureLock: true,
      quarantineRecords: [],
      priorAttemptRecords: []
    });
    const path = resolve(fixture.trusted.root, SOURCE_LOCK_PATH);
    rmSync(path);
    symlinkSync("terminal-bench-2-1.lock.json", path);
    runGit(fixture.trusted.root, ["add", "--", SOURCE_LOCK_PATH]);
    commitCurrentGitSnapshot(fixture.trusted.root, "replace source lock with symlink");
    assertAdapterError(
      () => fixture.adapter.verifyTerminalBench21TrustedRelease({
        repositoryPath: fixture.trusted.root,
        trustedReleaseCommit: runGit(fixture.trusted.root, ["rev-parse", "HEAD"]).trim(),
        trustedReleaseGitTree: runGit(fixture.trusted.root, ["rev-parse", "HEAD^{tree}"]).trim()
      }),
      "trusted dependency must not be a symlink or special file"
    );
  });

  await t.test("Git link dependency", async () => {
    const fixture = await createFixture({
      recomputeFixtureLock: true,
      quarantineRecords: [],
      priorAttemptRecords: []
    });
    const target = runGit(fixture.trusted.root, ["rev-parse", "HEAD"]).trim();
    runGit(fixture.trusted.root, [
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${target},${SOURCE_LOCK_PATH}`
    ]);
    commitCurrentGitSnapshot(fixture.trusted.root, "replace source lock with Git link");
    assertAdapterError(
      () => fixture.adapter.verifyTerminalBench21TrustedRelease({
        repositoryPath: fixture.trusted.root,
        trustedReleaseCommit: runGit(fixture.trusted.root, ["rev-parse", "HEAD"]).trim(),
        trustedReleaseGitTree: runGit(fixture.trusted.root, ["rev-parse", "HEAD^{tree}"]).trim()
      }),
      "trusted dependency must be a regular Git blob"
    );
  });
});

test("source tasks are materialized from the anchored Git commit, never the worktree", async () => {
  const fixture = await createFixture({
    recomputeFixtureLock: true,
    quarantineRecords: [],
    priorAttemptRecords: [],
    sourceRepositoryMutator: () => {}
  });
  const taskId = fixture.taskIds[0];
  const instructionPath = resolve(fixture.sourceDataset.root, taskId, "instruction.md");
  const committedPrompt = readFileSync(instructionPath, "utf8").trim();
  writeFileSync(instructionPath, `${committedPrompt}\nUNTRUSTED WORKTREE EDIT\n`, "utf8");

  const output = await fixture.adapter.buildTerminalBench21Final50Source(
    fixture.options
  );
  const candidate = output.candidates.find(
    ({ sourceTaskId }) => sourceTaskId === taskId
  );
  assert.notEqual(candidate, undefined);
  assert.equal(candidate.promptBytes.toString("utf8"), committedPrompt);
  assert.equal(
    candidate.promptBytes.toString("utf8").includes("UNTRUSTED WORKTREE EDIT"),
    false
  );
});

test("a mutable non-Git dataset directory cannot supply Final-50 source material",
  async (t) => {
    const datasetRoot = mkdtempSync(
      resolve(tmpdir(), "omega-final50-mutable-terminal-bench-")
    );
    t.after(() => rmSync(datasetRoot, { recursive: true, force: true }));
    await assertAdapterRejects(
      suite.adapter.buildTerminalBench21Final50Source({
        ...cloneOptions(),
        datasetRoot
      }),
      "options.datasetRoot: could not resolve trusted Git objects"
    );
  });

test("anchored source Git tree rejects executable files, symlinks, and Git links", async (t) => {
  await t.test("executable file", async () => {
    const fixture = await createFixture({
      recomputeFixtureLock: true,
      quarantineRecords: [],
      priorAttemptRecords: [],
      sourceRepositoryMutator: ({ root }) => {
        const taskId = readFixtureTaskId(root);
        const path = resolve(root, taskId, "task.toml");
        chmodSync(path, 0o755);
        runGit(root, ["add", "--", `${taskId}/task.toml`]);
        commitCurrentGitSnapshot(root, "make source task metadata executable");
      }
    });
    await assertAdapterRejects(
      fixture.adapter.buildTerminalBench21Final50Source(fixture.options),
      "mode: must equal \"100644\""
    );
  });

  await t.test("symlink", async () => {
    const fixture = await createFixture({
      recomputeFixtureLock: true,
      quarantineRecords: [],
      priorAttemptRecords: [],
      sourceRepositoryMutator: ({ root }) => {
        const taskId = readFixtureTaskId(root);
        symlinkSync("instruction.md", resolve(root, taskId, "untrusted-link"));
        runGit(root, ["add", "--", `${taskId}/untrusted-link`]);
        commitCurrentGitSnapshot(root, "add source symlink");
      }
    });
    await assertAdapterRejects(
      fixture.adapter.buildTerminalBench21Final50Source(fixture.options),
      "must contain only regular non-symlink Git blobs"
    );
  });

  await t.test("Git link", async () => {
    const fixture = await createFixture({
      recomputeFixtureLock: true,
      quarantineRecords: [],
      priorAttemptRecords: [],
      sourceRepositoryMutator: ({ root }) => {
        const taskId = readFixtureTaskId(root);
        const target = runGit(root, ["rev-parse", "HEAD"]).trim();
        runGit(root, [
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${target},${taskId}/untrusted-gitlink`
        ]);
        commitCurrentGitSnapshot(root, "add source Git link");
      }
    });
    await assertAdapterRejects(
      fixture.adapter.buildTerminalBench21Final50Source(fixture.options),
      "must not contain Git links or submodules"
    );
  });
});

test("readiness remains a complete fixed-order 89-task receipt", async () => {
  const receipt = parse(suite.options.readinessReceiptBytes);
  delete receipt.signature;
  receipt.evidence.readinessResults = receipt.evidence.readinessResults.slice(
    0,
    5
  );
  const resigned = signUnsignedReceipt(receipt, suite.authority, suite.adapter);
  await assertAdapterRejects(
    buildSource({
      ...cloneOptions(),
      readinessReceiptBytes: resigned
    }),
    "must contain a complete fixed-order result for all 89 tasks"
  );
});

test("append-only ledgers reject sequence omission and substitution",
  async (t) => {
    await t.test("attempt sequence omission", async () => {
      const receipt = parse(suite.options.priorAttemptReceiptBytes);
      delete receipt.signature;
      receipt.evidence.records[0].sequence = 2;
      const resigned = signUnsignedReceipt(
        receipt,
        suite.authority,
        suite.adapter
      );
      await assertAdapterRejects(
        buildSource({
          ...cloneOptions(),
          priorAttemptReceiptBytes: resigned
        }),
        "records[0].sequence: must equal 1"
      );
    });

    await t.test("record substitution", async () => {
      const receipt = parse(suite.options.priorAttemptReceiptBytes);
      delete receipt.signature;
      receipt.evidence.records[0].sourceTaskId = suite.taskIds[2];
      const resigned = signUnsignedReceipt(
        receipt,
        suite.authority,
        suite.adapter
      );
      await assertAdapterRejects(
        buildSource({
          ...cloneOptions(),
          priorAttemptReceiptBytes: resigned
        }),
        "authoritativeHead.headDigest: must equal"
      );
    });
  });

test("all bytes snapshot before await and SharedArrayBuffer is rejected",
  async (t) => {
    await t.test("mutation race", async () => {
      const options = cloneOptions();
      const expectedSnapshot = Buffer.from(options.evidenceSnapshotBytes);
      const pending = buildSource(options);
      options.evidenceSnapshotBytes.fill(0);
      options.readinessReceiptBytes.fill(0);
      options.quarantineReceiptBytes.fill(0);
      options.priorAttemptReceiptBytes.fill(0);
      const output = await pending;
      const envelope = JSON.parse(
        output.source.readinessSnapshotBytes.toString("utf8")
      );
      assert.equal(
        envelope.evidenceSnapshotBase64,
        expectedSnapshot.toString("base64")
      );
    });

    await t.test("SharedArrayBuffer", async () => {
      if (typeof SharedArrayBuffer === "undefined") return;
      const shared = new Uint8Array(
        new SharedArrayBuffer(suite.options.evidenceSnapshotBytes.length)
      );
      shared.set(suite.options.evidenceSnapshotBytes);
      await assertAdapterRejects(
        buildSource({
          ...cloneOptions(),
          evidenceSnapshotBytes: shared
        }),
        "must not use SharedArrayBuffer-backed storage"
      );
    });
  });

test("diversity signatures exclude IDs, prompts, material, images, and graders",
  () => {
    const metadata = {
      category: "systems",
      difficulty: "hard",
      tags: ["debugging", "shell"],
      runtime: "terminal-bench-2-1-task-runtime/v1",
      resources: {
        allowInternet: false,
        cpus: 2,
        memoryMb: 4096,
        storageMb: 8192
      },
      agentTimeoutSec: 900
    };
    assert.equal(
      deriveTerminalBench21JobVariantSignature(metadata),
      sha256Hex(Buffer.from(
        FINAL50_TERMINAL_BENCH_21_JOB_VARIANT_DOMAIN
          + canonicalJson(metadata),
        "utf8"
      ))
    );
    assert.equal(
      deriveTerminalBench21CategoryTagSignature({
        category: "games",
        tags: []
      }),
      sha256Hex(Buffer.from(
        FINAL50_TERMINAL_BENCH_21_CATEGORY_TAG_DOMAIN
          + canonicalJson({ category: "games", tags: [] }),
        "utf8"
      ))
    );
    for (const [key, value] of [
      ["taskId", "task-1"],
      ["prompt", "secret"],
      ["contentSha256", "b".repeat(64)],
      ["imageReference", "registry.invalid/task:1"],
      ["grader", "attacker"]
    ]) {
      assertAdapterError(
        () => deriveTerminalBench21JobVariantSignature({
          ...metadata,
          [key]: value
        }),
        "metadata: must contain exactly"
      );
    }
  });

async function createFixture({
  recomputeFixtureLock,
  quarantineRecords,
  priorAttemptRecords,
  overrides = {},
  trustAnchorMutator,
  sourceRepositoryMutator,
  datasetOverride
}) {
  assert.equal(
    datasetOverride !== undefined && sourceRepositoryMutator !== undefined,
    false,
    "datasetOverride and sourceRepositoryMutator are mutually exclusive"
  );
  const dataset = datasetOverride
    ?? (sourceRepositoryMutator === undefined
      ? sourceDataset
      : createTrustedDatasetRepository());
  if (sourceRepositoryMutator !== undefined) cleanupDirectories.push(dataset.root);
  const authority = createAuthority("release-security-2026-07");
  const sourceLock = JSON.parse(
    readFileSync(resolve(REPOSITORY_ROOT, SOURCE_LOCK_PATH), "utf8")
  );
  const taskIds = Object.keys(sourceLock.tasks).sort(compareText);
  quarantineRecords = materializeTaskReferences(
    quarantineRecords,
    taskIds
  );
  priorAttemptRecords = materializeTaskReferences(
    priorAttemptRecords,
    taskIds
  );
  if (recomputeFixtureLock) {
    for (const taskId of taskIds) {
      sourceLock.tasks[taskId] = readTerminalBenchTaskMaterial(
        resolve(dataset.root, taskId)
      ).contentSha256;
    }
  }
  const sourceLockBytes = recomputeFixtureLock
    ? Buffer.from(`${JSON.stringify(sourceLock, null, 2)}\n`, "utf8")
    : readFileSync(resolve(REPOSITORY_ROOT, SOURCE_LOCK_PATH));
  if (sourceRepositoryMutator !== undefined) {
    sourceRepositoryMutator(dataset);
    dataset.commit = runGit(dataset.root, ["rev-parse", "HEAD"]).trim();
    dataset.tree = runGit(dataset.root, ["rev-parse", "HEAD^{tree}"]).trim();
  }
  const sourceRevision = dataset.commit;
  const sourceLockSha256 = sha256Hex(sourceLockBytes);
  const runtimeImages = taskIds.map((sourceTaskId) => ({
    sourceTaskId,
    imageReference: readTaskImageReference(sourceTaskId, dataset.root),
    manifestDigest: `sha256:${sha256Hex(`manifest:${sourceTaskId}`)}`,
    platform: {
      os: "linux",
      architecture: "amd64",
      variant: null
    },
    resolvedAt: RESOLVED_AT
  }));
  const readinessResults = runtimeImages.map((entry) => ({
    sourceTaskId: entry.sourceTaskId,
    status: "ready",
    manifestDigest: entry.manifestDigest,
    platform: structuredClone(entry.platform),
    checkedAt: ISSUED_AT,
    reasonCode: null
  }));
  const heads = {
    readiness: ledgerHead(
      "terminal-bench-readiness",
      "readiness",
      { runtimeImages, readinessResults }
    ),
    quarantine: ledgerHead(
      "terminal-bench-quarantine",
      "quarantine",
      quarantineRecords
    ),
    priorAttempts: ledgerHead(
      "terminal-bench-prior-attempts",
      "prior-attempt",
      priorAttemptRecords
    )
  };
  const authoritySet = {
    protocol: FINAL50_TERMINAL_BENCH_21_AUTHORITY_SET_PROTOCOL,
    authorities: [authority.trusted]
  };
  const runtimeIdentities = currentRuntimeIdentities();
  const anchorCore = {
    protocol: FINAL50_TERMINAL_BENCH_21_TRUST_ANCHOR_PROTOCOL,
    source: FINAL50_TERMINAL_BENCH_21_SOURCE,
    status: "ready",
    sourceRevision,
    trustedCampaignId: CAMPAIGN_ID,
    evidenceCutoffAt: EVIDENCE_CUTOFF_AT,
    selectionFreezeAt: SELECTION_FREEZE_AT,
    trustedObservedAt: TRUSTED_OBSERVED_AT,
    runtimeIdentities,
    authoritySet,
    authoritativeHeads: heads,
    evidenceRegistry: {
      registryId: EVIDENCE_REGISTRY_ID,
      snapshotId: EVIDENCE_SNAPSHOT_ID
    }
  };
  const trustAnchorCoreSha256 = sha256Hex(Buffer.from(
    FINAL50_TERMINAL_BENCH_21_TRUST_ANCHOR_CORE_DOMAIN
      + canonicalJson(anchorCore),
    "utf8"
  ));
  const fixture = {
    authority,
    authoritySetSha256: sha256Hex(
      Buffer.from(canonicalJson(authoritySet), "utf8")
    ),
    evidenceRegistryId: EVIDENCE_REGISTRY_ID,
    evidenceSnapshotId: EVIDENCE_SNAPSHOT_ID,
    heads,
    runtimeIdentities,
    sourceLock,
    sourceLockBytes,
    sourceLockSha256,
    sourceRevision,
    sourceDataset: dataset,
    taskIds,
    trustAnchorCoreSha256
  };
  fixture.readinessReceiptBytes = makeReceipt(
    fixture,
    FINAL50_TERMINAL_BENCH_21_READINESS_PROTOCOL,
    {
      sourceLockSha256,
      authoritativeHead: heads.readiness,
      runtimeImages,
      readinessResults
    }
  );
  fixture.quarantineReceiptBytes = makeReceipt(
    fixture,
    FINAL50_TERMINAL_BENCH_21_QUARANTINE_PROTOCOL,
    {
      sourceLockSha256,
      authoritativeHead: heads.quarantine,
      records: quarantineRecords
    }
  );
  fixture.priorAttemptReceiptBytes = makeReceipt(
    fixture,
    FINAL50_TERMINAL_BENCH_21_PRIOR_ATTEMPT_PROTOCOL,
    {
      sourceLockSha256,
      authoritativeHead: heads.priorAttempts,
      records: priorAttemptRecords
    }
  );
  fixture.evidenceSnapshotBytes = makeReceipt(
    fixture,
    FINAL50_TERMINAL_BENCH_21_EVIDENCE_SNAPSHOT_PROTOCOL,
    {
      sourceLockSha256,
      readinessReceiptSha256: sha256Hex(fixture.readinessReceiptBytes),
      quarantineReceiptSha256: sha256Hex(fixture.quarantineReceiptBytes),
      priorAttemptReceiptSha256:
        sha256Hex(fixture.priorAttemptReceiptBytes),
      authoritativeHeads: heads
    }
  );
  const trustAnchor = {
    ...anchorCore,
    evidenceRegistry: {
      ...anchorCore.evidenceRegistry,
      snapshotSha256: sha256Hex(fixture.evidenceSnapshotBytes)
    }
  };
  if (typeof trustAnchorMutator === "function") {
    trustAnchorMutator(trustAnchor);
  }
  const trusted = createTrustedRepository({
    ...overrides,
    [SOURCE_LOCK_PATH]: sourceLockBytes,
    [TRUST_ANCHOR_PATH]: Buffer.from(
      `${canonicalJson(trustAnchor)}\n`,
      "utf8"
    )
  });
  cleanupDirectories.push(trusted.root);
  const adapter = await import(
    `${pathToFileURL(resolve(trusted.root, ADAPTER_PATH)).href}`
      + `?fixture=${trusted.commit}`
  );
  const release = adapter.verifyTerminalBench21TrustedRelease({
    repositoryPath: trusted.root,
    trustedReleaseCommit: trusted.commit,
    trustedReleaseGitTree: trusted.tree
  });
  Object.assign(fixture, {
    adapter,
    release,
    trustAnchor,
    trusted
  });
  fixture.options = {
    repositoryPath: trusted.root,
    trustedReleaseCommit: trusted.commit,
    trustedReleaseGitTree: trusted.tree,
    datasetRoot: dataset.root,
    evidenceSnapshotBytes: fixture.evidenceSnapshotBytes,
    readinessReceiptBytes: fixture.readinessReceiptBytes,
    quarantineReceiptBytes: fixture.quarantineReceiptBytes,
    priorAttemptReceiptBytes: fixture.priorAttemptReceiptBytes
  };
  return fixture;
}

function createTrustedRepository(overrides) {
  const root = mkdtempSync(resolve(tmpdir(), "omega-final50-trusted-git-"));
  runGit(root, ["init", "-q"]);
  for (const repositoryPath of TRUSTED_PATHS) {
    const destination = resolve(root, repositoryPath);
    mkdirSync(dirname(destination), { recursive: true });
    if (Object.hasOwn(overrides, repositoryPath)) {
      writeFileSync(destination, overrides[repositoryPath]);
    } else {
      copyFileSync(resolve(REPOSITORY_ROOT, repositoryPath), destination);
    }
  }
  runGit(root, ["add", "--", ...TRUSTED_PATHS]);
  runGit(root, [
    "-c",
    "user.name=Final 50 Test",
    "-c",
    "user.email=final50@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-q",
    "-m",
    "trusted fixture"
  ], {
    GIT_AUTHOR_DATE: "2026-07-24T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-07-24T00:00:00Z"
  });
  return {
    root,
    commit: runGit(root, ["rev-parse", "HEAD"]).trim(),
    tree: runGit(root, ["rev-parse", "HEAD^{tree}"]).trim()
  };
}

function createTrustedDatasetRepository() {
  const root = mkdtempSync(resolve(tmpdir(), "omega-final50-terminal-bench-source-"));
  const sourceLock = JSON.parse(
    readFileSync(resolve(REPOSITORY_ROOT, SOURCE_LOCK_PATH), "utf8")
  );
  const taskIds = Object.keys(sourceLock.tasks).sort(compareText);
  for (const [index, taskId] of taskIds.entries()) {
    const taskRoot = resolve(root, taskId);
    mkdirSync(resolve(taskRoot, "tests"), { recursive: true });
    writeFileSync(
      resolve(taskRoot, "instruction.md"),
      `Complete the repository-contained Terminal-Bench fixture ${taskId}.\n`,
      "utf8"
    );
    writeFileSync(
      resolve(taskRoot, "task.toml"),
      syntheticTaskToml(taskId, index),
      "utf8"
    );
    writeFileSync(
      resolve(taskRoot, "tests", "test.sh"),
      "#!/bin/sh\nprintf '1\\n' > /logs/verifier/reward.txt\n",
      "utf8"
    );
  }
  runGit(root, ["init", "-q"]);
  runGit(root, ["add", "--", "."]);
  commitCurrentGitSnapshot(root, "authenticated Terminal-Bench fixture");
  return {
    root,
    commit: runGit(root, ["rev-parse", "HEAD"]).trim(),
    tree: runGit(root, ["rev-parse", "HEAD^{tree}"]).trim()
  };
}

function createExternalTrustedDatasetRepository() {
  const root = mkdtempSync(
    resolve(tmpdir(), "omega-final50-terminal-bench-official-")
  );
  rmSync(root, { recursive: true, force: true });
  cpSync(EXTERNAL_DATASET_ROOT, root, {
    recursive: true,
    dereference: false
  });
  runGit(root, ["init", "-q"]);
  runGit(root, ["add", "--", "."]);
  commitCurrentGitSnapshot(root, "authenticated official Terminal-Bench corpus");
  return {
    root,
    commit: runGit(root, ["rev-parse", "HEAD"]).trim(),
    tree: runGit(root, ["rev-parse", "HEAD^{tree}"]).trim()
  };
}

function syntheticTaskToml(taskId, index) {
  const categories = ["coding", "data", "research", "systems"];
  const difficulties = ["easy", "medium", "hard"];
  return [
    'schema_version = "1.1"',
    "",
    "[task]",
    `name = "terminal-bench/${taskId}"`,
    "",
    "[metadata]",
    `difficulty = "${difficulties[index % difficulties.length]}"`,
    `category = "${categories[index % categories.length]}"`,
    `tags = ["fixture", "bucket-${index % 8}"]`,
    "",
    "[verifier]",
    "timeout_sec = 900",
    "",
    "[agent]",
    "timeout_sec = 900",
    "",
    "[environment]",
    `docker_image = "registry.invalid/terminal-bench/${taskId}:fixture-1"`,
    `cpus = ${1 + (index % 2)}`,
    `memory_mb = ${2048 + ((index % 3) * 1024)}`,
    "storage_mb = 10240",
    "gpus = 0",
    `allow_internet = ${index % 2 === 0 ? "true" : "false"}`,
    "",
  ].join("\n");
}

function commitCurrentGitSnapshot(root, message) {
  runGit(root, [
    "-c",
    "user.name=Final 50 Test",
    "-c",
    "user.email=final50@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-q",
    "-m",
    message
  ], {
    GIT_AUTHOR_DATE: "2026-07-24T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-07-24T00:00:00Z"
  });
}

function makeReceipt(fixture, protocol, evidence, authority = fixture.authority) {
  return signUnsignedReceipt({
    protocol,
    source: FINAL50_TERMINAL_BENCH_21_SOURCE,
    sourceRevision: fixture.sourceRevision,
    trustedCampaignId: CAMPAIGN_ID,
    evidenceRegistryId: fixture.evidenceRegistryId,
    evidenceSnapshotId: fixture.evidenceSnapshotId,
    evidenceCutoffAt: EVIDENCE_CUTOFF_AT,
    selectionFreezeAt: SELECTION_FREEZE_AT,
    trustAnchorCoreSha256: fixture.trustAnchorCoreSha256,
    authoritySetSha256: fixture.authoritySetSha256,
    issuedAt: ISSUED_AT,
    issuer: issuerEnvelope(authority),
    evidence: structuredClone(evidence)
  }, authority);
}

function signUnsignedReceipt(unsigned, authority, adapter) {
  const signature = sign(
    null,
    (adapter?.terminalBench21EvidenceSigningBytes
      ?? terminalBench21EvidenceSigningBytes)(unsigned),
    authority.privateKey
  );
  return canonicalBytes({
    ...unsigned,
    signature: {
      algorithm: "Ed25519",
      signatureBase64: signature.toString("base64")
    }
  });
}

function createAuthority(keyId) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicKeyBytes = publicKey.export({ format: "der", type: "spki" });
  const authority = {
    issuer: "release-security",
    keyId,
    publicKeySpkiDerBase64: publicKeyBytes.toString("base64"),
    publicKeySpkiSha256: sha256Hex(publicKeyBytes),
    privateKey
  };
  authority.trusted = {
    issuer: authority.issuer,
    keyId: authority.keyId,
    publicKeySpkiSha256: authority.publicKeySpkiSha256
  };
  return authority;
}

function currentRuntimeIdentities() {
  const gitVersion = spawnSync(SYSTEM_GIT_PATH, ["--version"], {
    encoding: "utf8"
  });
  assert.equal(gitVersion.status, 0);
  return {
    node: {
      executablePath: process.execPath,
      version: process.version,
      executableSha256: sha256Hex(readFileSync(process.execPath))
    },
    git: {
      executablePath: SYSTEM_GIT_PATH,
      version: gitVersion.stdout.trim(),
      executableSha256: sha256Hex(readFileSync(SYSTEM_GIT_PATH))
    }
  };
}

function issuerEnvelope(authority) {
  return {
    issuer: authority.issuer,
    keyId: authority.keyId,
    publicKeySpkiDerBase64: authority.publicKeySpkiDerBase64,
    publicKeySpkiSha256: authority.publicKeySpkiSha256
  };
}

function ledgerHead(ledgerId, kind, records) {
  const headSequence = Array.isArray(records)
    ? records.length
    : records.readinessResults.length;
  return {
    ledgerId,
    headSequence,
    headDigest: recordsDigest(kind, records),
    observedThrough: EVIDENCE_CUTOFF_AT
  };
}

function quarantineRecord(sequence, action, taskIndex) {
  return {
    sequence,
    sourceTaskId: `__TASK_${taskIndex}__`,
    recordId: `quarantine-record-${sequence}`,
    action,
    reasonCode: action === "quarantine" ? "known-broken" : null,
    recordedAt: ISSUED_AT
  };
}

function attemptRecord(sequence, taskIndex, status) {
  return {
    sequence,
    attemptId: `attempt-${sequence}`,
    sourceTaskId: `__TASK_${taskIndex}__`,
    status,
    startedAt: RESOLVED_AT,
    finishedAt: status === "in-progress" ? null : ISSUED_AT
  };
}

function materializeTaskReferences(records, taskIds) {
  return records.map((record) => {
    const clone = structuredClone(record);
    const match = clone.sourceTaskId.match(/^__TASK_(\d+)__$/u);
    if (match !== null) {
      clone.sourceTaskId = taskIds[Number(match[1])];
    }
    return clone;
  });
}

function readFixtureTaskId() {
  const sourceLock = JSON.parse(
    readFileSync(resolve(REPOSITORY_ROOT, SOURCE_LOCK_PATH), "utf8")
  );
  return Object.keys(sourceLock.tasks).sort(compareText)[0];
}

function cloneOptions() {
  return {
    repositoryPath: suite.options.repositoryPath,
    trustedReleaseCommit: suite.options.trustedReleaseCommit,
    trustedReleaseGitTree: suite.options.trustedReleaseGitTree,
    datasetRoot: suite.options.datasetRoot,
    evidenceSnapshotBytes: Buffer.from(suite.options.evidenceSnapshotBytes),
    readinessReceiptBytes: Buffer.from(suite.options.readinessReceiptBytes),
    quarantineReceiptBytes: Buffer.from(suite.options.quarantineReceiptBytes),
    priorAttemptReceiptBytes:
      Buffer.from(suite.options.priorAttemptReceiptBytes)
  };
}

function buildSource(options) {
  return suite.adapter.buildTerminalBench21Final50Source(options);
}

function validOutput() {
  validOutputPromise ??= buildSource(cloneOptions());
  return validOutputPromise;
}

function readTaskImageReference(sourceTaskId, datasetRoot) {
  const taskToml = readFileSync(
    resolve(datasetRoot, sourceTaskId, "task.toml"),
    "utf8"
  );
  const match = taskToml.match(
    /^\s*docker_image\s*=\s*"([^"]+)"\s*$/mu
  );
  assert.notEqual(match, null, `${sourceTaskId} must declare docker_image`);
  return match[1];
}

function recordsDigest(kind, records) {
  return sha256Hex(Buffer.from(
    `omega-final-50/terminal-bench-2.1/${kind}-records/v1\n`
      + canonicalJson(records),
    "utf8"
  ));
}

function runGit(repositoryPath, args, env = {}) {
  const result = spawnSync("git", ["-C", repositoryPath, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true
  });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: `
        + (result.error?.message ?? result.stderr ?? `exit ${result.status}`)
    );
  }
  return result.stdout;
}

function canonicalBytes(value) {
  return Buffer.from(canonicalJson(value), "utf8");
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort(compareText)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function parse(bytes) {
  return JSON.parse(bytes.toString("utf8"));
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function assertAdapterError(operation, expectedMessage) {
  assert.throws(
    operation,
    (error) => {
      assert.equal(error?.name, "Final50TerminalBench21AdapterError");
      assert.match(error.message, new RegExp(escapeRegExp(expectedMessage), "u"));
      return true;
    }
  );
}

async function assertAdapterRejects(promise, expectedMessage) {
  await assert.rejects(
    promise,
    (error) => {
      assert.equal(error?.name, "Final50TerminalBench21AdapterError");
      assert.match(error.message, new RegExp(escapeRegExp(expectedMessage), "u"));
      return true;
    }
  );
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
