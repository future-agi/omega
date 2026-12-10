import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  generateKeyPairSync,
  sign
} from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  FINAL50_SOURCES,
  FINAL50_SOURCE_RULES,
  canonicalizeFinal50Json,
  deriveFinal50ApprovalPayloadSha256,
  final50ApprovalMessage,
  sha256Hex,
  validateFinal50FreezeManifest
} from "./final-50-release-gate/final50-validator.mjs";
import {
  Final50FreezeAssemblerError,
  attachFinal50SignedApprovals,
  prepareFinal50UnsignedApprovalPayload
} from "./final-50-freeze.mjs";
import {
  authorizeFinal50TerminalBenchTask
} from "../bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-environment.mjs";
import {
  deriveTerminalBench21CategoryTagSignature,
  deriveTerminalBench21JobVariantSignature
} from "./final-50-sources/terminal-bench-2-1.mjs";
import {
  FINAL50_ISSUANCE_RECEIPT_PROTOCOL,
  FINAL50_PRECOMMIT_RECEIPT_PROTOCOL,
  FINAL50_SELECTION_ENTROPY_PROTOCOL,
  FINAL50_SELECTOR_DEPENDENCY_BUNDLE_PROTOCOL,
  createFinal50Precommitment as createUnattestedFinal50Precommitment,
  createFinal50Selection as createUnattestedFinal50Selection
} from "./final-50-selector.mjs";

const bytes = (value) => Buffer.from(value, "utf8");
const canonicalBytes = (value) =>
  bytes(canonicalizeFinal50Json(value));
const hash = (value) => sha256Hex(bytes(value));

async function createFinal50Precommitment(input) {
  const output = await createUnattestedFinal50Precommitment(input);
  assert.equal(output.releaseEvidence, "unattested-direct-api");
  assert.equal(output.kind, "precommitment");
  return output.result;
}

async function createFinal50Selection(input) {
  const output = await createUnattestedFinal50Selection(input);
  assert.equal(output.releaseEvidence, "unattested-direct-api");
  assert.equal(output.kind, "selection");
  return output.result;
}

const trustedRepositoryFixturePromise =
  createTrustedRepositoryFixture();

after(async () => {
  const fixture = await trustedRepositoryFixturePromise.catch(
    () => undefined
  );
  if (fixture !== undefined) {
    await rm(fixture.repositoryPath, {
      recursive: true,
      force: true
    });
  }
});

test("assembles and validates a complete signed 50-task freeze", async () => {
  const fixture = await createFixture();
  const selection = fixture.prepareInput.selectorFragment.selection;
  assert.equal(
    selection.precommitPublicationReceiptSha256,
    sha256Hex(fixture.artifacts.precommitPublicationReceiptBytes)
  );
  assert.equal(
    selection.selectionIssuanceReceiptSha256,
    sha256Hex(fixture.artifacts.selectionIssuanceReceiptBytes)
  );
  assert.equal(
    selection.registryPublicKeyFingerprintSha256,
    fixture.releaseAuthorizationStatement
      .registryPublicKeyFingerprintSha256
  );
  assert.equal(
    selection.registryRootIdentitySha256,
    fixture.releaseAuthorizationStatement.registryRootIdentitySha256
  );
  assert.equal(
    JSON.parse(fixture.artifacts.selectorBytes.toString("utf8"))
      .protocol,
    FINAL50_SELECTOR_DEPENDENCY_BUNDLE_PROTOCOL
  );
  assert.equal(
    "trustedSelectionEntropySha256" in fixture.artifacts,
    false
  );
  const inputBefore = canonicalizeFinal50Json(fixture.prepareInput);
  const prepared =
    await prepareFinal50UnsignedApprovalPayload(fixture.prepareInput);

  assert.equal(
    canonicalizeFinal50Json(fixture.prepareInput),
    inputBefore,
    "preparation must not mutate caller input"
  );
  assert.deepEqual(prepared.unsignedManifest.approvals, []);
  assert.equal(
    prepared.approvalPayloadSha256,
    deriveFinal50ApprovalPayloadSha256(prepared.unsignedManifest)
  );
  assert.equal(
    prepared.approvalPayloadBytes.toString("utf8"),
    canonicalizeFinal50Json(prepared.approvalPayload)
  );
  assert.equal("approvals" in prepared.approvalPayload, false);
  assert.equal(
    "approvalPayloadSha256" in prepared.approvalPayload.selection,
    false
  );

  const approvals = fixture.reviewers.map((reviewer) =>
    createApproval(
      reviewer,
      prepared.approvalPayloadSha256
    )
  );
  const assembled = await attachFinal50SignedApprovals({
    prepared,
    approvals,
    artifacts: fixture.artifacts
  });

  assert.equal(assembled.manifest.tasks.length, 50);
  assert.equal(assembled.manifest.approvals.length, 2);
  assert.equal(
    assembled.manifestBytes.toString("utf8"),
    canonicalizeFinal50Json(assembled.manifest)
  );
  assert.deepEqual(
    await validateFinal50FreezeManifest(
      assembled.manifest,
      fixture.artifacts
    ),
    []
  );
});

test("signed freeze decodes an exact immutable Terminal-Bench candidate task",
  async () => {
  const fixture = await createFixture();
  const prepared =
    await prepareFinal50UnsignedApprovalPayload(fixture.prepareInput);
  const approvals = fixture.reviewers.map((reviewer) =>
    createApproval(reviewer, prepared.approvalPayloadSha256)
  );
  const assembled = await attachFinal50SignedApprovals({
    prepared,
    approvals,
    artifacts: fixture.artifacts
  });
  const selected = assembled.manifest.tasks.find(
    (task) => task.source === "terminal-bench-2.1"
  );
  const task = await authorizeFinal50TerminalBenchTask(
    assembled.manifest,
    fixture.artifacts,
    selected.sourceTaskId
  );
  const artifactKey = `${selected.source}\0${selected.sourceTaskId}`;
  assert.equal(
    task.sourcePrompt,
    fixture.artifacts.promptBytes[artifactKey].toString("utf8")
  );
  assert.deepEqual(task.turns, [task.sourcePrompt]);
  assert.equal(
    task.terminalBench.frozenRuntime.manifestDigest,
    `sha256:${"a".repeat(64)}`
  );
  assert.equal(
    task.evaluator.implementationSha256,
    selected.evaluator.implementationSha256
  );
  assert.equal(
    Object.getOwnPropertySymbols(task).length,
    0,
    "the candidate task must not expose process-private authority"
  );
  assert.equal(Object.isFrozen(task), true);
  assert.equal(Object.isFrozen(task.terminalBench), true);
  assert.throws(
    () => {
      task.terminalBench.storageMb = 1;
    },
    TypeError
  );
});

test("Terminal-Bench authorization uses only the validated artifact snapshot",
  async () => {
  const fixture = await createFixture();
  const prepared =
    await prepareFinal50UnsignedApprovalPayload(fixture.prepareInput);
  const assembled = await attachFinal50SignedApprovals({
    prepared,
    approvals: fixture.reviewers.map((reviewer) =>
      createApproval(reviewer, prepared.approvalPayloadSha256)
    ),
    artifacts: fixture.artifacts
  });
  const selected = assembled.manifest.tasks.find(
    (task) => task.source === "terminal-bench-2.1"
  );
  const hostileArtifacts = new Proxy(fixture.artifacts, {
    get(target, property, receiver) {
      if (property === "taskMaterialBytes"
        || property === "taskPayloadBytes"
        || property === "promptBytes"
        || property === "evaluatorImplementationBytes") {
        return Object.create(null);
      }
      return Reflect.get(target, property, receiver);
    }
  });
  const task = await authorizeFinal50TerminalBenchTask(
    assembled.manifest,
    hostileArtifacts,
    selected.sourceTaskId
  );
  const artifactKey = `${selected.source}\0${selected.sourceTaskId}`;
  assert.equal(
    task.sourcePrompt,
    fixture.artifacts.promptBytes[artifactKey].toString("utf8")
  );
});

test("rejects missing, extra, and ignored preparation fields", async () => {
  const fixture = await createFixture();
  const missing = structuredClone(fixture.prepareInput);
  delete missing.frozenAt;
  await expectAssemblerRejection(
    prepareFinal50UnsignedApprovalPayload(missing),
    "$"
  );

  const extra = {
    ...structuredClone(fixture.prepareInput),
    generatedCampaignId: "not-allowed"
  };
  await expectAssemblerRejection(
    prepareFinal50UnsignedApprovalPayload(extra),
    "$"
  );

  const fragmentExtra = structuredClone(fixture.prepareInput);
  fragmentExtra.selectorFragment.selection.operatorSeed = hash(
    "operator-seed"
  );
  await expectAssemblerRejection(
    prepareFinal50UnsignedApprovalPayload(fragmentExtra),
    "selectorFragment.selection"
  );
});

test("rejects parity records that do not identify the selected task", async () => {
  const fixture = await createFixture();
  fixture.prepareInput.taskSurfaceParity[7].taskId = "another-task";
  await expectAssemblerRejection(
    prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
    "taskSurfaceParity[7].taskId"
  );
});

test("rejects duplicate sandbox identities before approval", async () => {
  const fixture = await createFixture();
  fixture.prepareInput.taskSurfaceParity[1]
    .surfaceParity.sandboxIdentitySha256 =
      fixture.prepareInput.taskSurfaceParity[0]
        .surfaceParity.sandboxIdentitySha256;
  await expectAssemblerRejection(
    prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
    "taskSurfaceParity[1].surfaceParity.sandboxIdentitySha256"
  );
});

test("rejects selector task tampering before approval", async () => {
  const fixture = await createFixture();
  fixture.prepareInput.selectorFragment.tasks[0].jobSignature =
    hash("operator-replaced-signature");
  await expectAssemblerRejection(
    prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
    "tasks[0].jobSignature"
  );
});

test("rejects an invented selected task during preparation", async () => {
  const fixture = await createFixture();
  fixture.prepareInput.selectorFragment.tasks[0].taskId =
    "terminal-bench-2.1:invented-task";
  fixture.prepareInput.taskSurfaceParity[0].taskId =
    "terminal-bench-2.1:invented-task";

  await expectAssemblerRejection(
    prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
    "tasks[0].taskId"
  );
});

test("rejects arbitrary prompt parity during preparation", async () => {
  const fixture = await createFixture();
  fixture.prepareInput.taskSurfaceParity[0]
    .surfaceParity.promptSha256 =
      hash("prompt-not-present-in-candidate-material");

  await expectAssemblerRejection(
    prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
    "tasks[0].surfaceParity.promptSha256"
  );
});

test("rejects candidate ordering and membership changes during preparation", async (t) => {
  await t.test("candidate ordering", async () => {
    const fixture = await createFixture();
    const manifest = JSON.parse(
      fixture.prepareInput.artifacts
        .candidateManifestBytes.toString("utf8")
    );
    [manifest.candidates[0], manifest.candidates[1]] =
      [manifest.candidates[1], manifest.candidates[0]];
    fixture.prepareInput.artifacts.candidateManifestBytes =
      canonicalBytes(manifest);

    await expectAssemblerRejectionMatching(
      prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
      (issue) => issue.path.startsWith("candidateManifest.candidates[")
        || issue.path === "selection.candidateManifestSha256"
    );
  });

  await t.test("candidate membership", async () => {
    const fixture = await createFixture();
    const manifest = JSON.parse(
      fixture.prepareInput.artifacts
        .candidateManifestBytes.toString("utf8")
    );
    const removed = manifest.candidates.pop();
    fixture.prepareInput.artifacts.candidateManifestBytes =
      canonicalBytes(manifest);
    const artifactKey =
      `${removed.source}\0${removed.sourceTaskId}`;
    for (const field of [
      "taskMaterialBytes",
      "taskPayloadBytes",
      "promptBytes"
    ]) {
      delete fixture.prepareInput.artifacts[field][artifactKey];
    }

    await expectAssemblerRejectionMatching(
      prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
      (issue) => issue.path.includes("candidateManifest")
    );
  });
});

test("rejects changed trusted roots during preparation", async () => {
  const fixture = await createFixture();
  rewriteFixtureReleaseAuthorization(fixture, (statement) => {
    statement.sourceLockSetSha256 =
      hash("operator-replaced-source-lock-root");
  });

  await expectAssemblerRejectionMatching(
    prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
    (issue) => issue.path === "selection.sourceLockSetSha256"
      || issue.path.includes("sourceLockSetSha256")
  );
});

test("rejects an untrusted selector root during preparation", async () => {
  const fixture = await createFixture();
  rewriteFixtureReleaseAuthorization(fixture, (statement) => {
    statement.selectorSha256 =
      hash("selector-not-derived-from-release-tree");
  });

  await expectAssemblerRejectionMatching(
    prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
    (issue) => issue.path === "selection.selectorSha256"
      || issue.path.includes("selectorSha256")
  );
});

test("rejects missing verifier artifacts during preparation", async () => {
  const fixture = await createFixture();
  delete fixture.prepareInput.artifacts.policyBytes;

  await expectAssemblerRejection(
    prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
    "artifacts"
  );
});

test("rejects verifier artifact or root changes after preparation", async () => {
  const fixture = await createFixture();
  const prepared =
    await prepareFinal50UnsignedApprovalPayload(fixture.prepareInput);
  const approvals = fixture.reviewers.map((reviewer) =>
    createApproval(reviewer, prepared.approvalPayloadSha256)
  );

  await expectAssemblerRejection(
    attachFinal50SignedApprovals({
      prepared,
      approvals,
      artifacts: {
        ...fixture.artifacts,
        releaseAuthorizationBytes:
          bytes("changed-after-unsigned-validation")
      }
    }),
    "artifacts"
  );
});

test("snapshots preparation inputs before asynchronous validation", async () => {
  const fixture = await createFixture();
  const expectedFrozenAt = fixture.prepareInput.frozenAt;
  const policyBytes = fixture.prepareInput.artifacts.policyBytes;
  const pending =
    prepareFinal50UnsignedApprovalPayload(fixture.prepareInput);

  fixture.prepareInput.frozenAt = "2030-01-01T00:00:00.000Z";
  policyBytes.fill(0);

  const prepared = await pending;
  assert.equal(prepared.unsignedManifest.frozenAt, expectedFrozenAt);
});

test("snapshots prepared state before signed-manifest validation", async () => {
  const fixture = await createFixture();
  const prepared =
    await prepareFinal50UnsignedApprovalPayload(fixture.prepareInput);
  const expectedDigest = prepared.approvalPayloadSha256;
  const approvals = fixture.reviewers.map((reviewer) =>
    createApproval(reviewer, expectedDigest)
  );
  const pending = attachFinal50SignedApprovals({
    prepared,
    approvals,
    artifacts: fixture.artifacts
  });

  prepared.approvalPayloadSha256 = hash("mutated-after-attach");
  approvals[0].approvalPayloadSha256 = hash("mutated-approval");

  const assembled = await pending;
  assert.equal(assembled.approvalPayloadSha256, expectedDigest);
  assert.equal(
    assembled.manifest.approvals[0].approvalPayloadSha256,
    expectedDigest
  );
});

test("rejects SharedArrayBuffer-backed verifier bytes", async () => {
  const fixture = await createFixture();
  class MaskedSharedBytes extends Uint8Array {
    get buffer() {
      return new ArrayBuffer(0);
    }
  }
  const shared = new SharedArrayBuffer(
    fixture.prepareInput.artifacts.policyBytes.byteLength
  );
  new Uint8Array(shared).set(fixture.prepareInput.artifacts.policyBytes);
  const disguised = new MaskedSharedBytes(shared);
  assert.notEqual(disguised.buffer, shared);
  fixture.prepareInput.artifacts.policyBytes = disguised;

  await expectAssemblerRejection(
    prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
    "$.artifacts.policyBytes"
  );
});

test("requires non-empty evidence at freeze artifact boundaries", async () => {
  const fixture = await createFixture();
  const source = FINAL50_SOURCES[0];
  const taskKey = Object.keys(fixture.artifacts.taskPayloadBytes)[0];
  const evaluator = Object.keys(
    fixture.artifacts.evaluatorImplementationBytes
  )[0];
  const cases = [
    {
      path: "artifacts.releaseAuthorizationBytes",
      replace: (input) => {
        input.artifacts.releaseAuthorizationBytes = Buffer.alloc(0);
      }
    },
    {
      path: `artifacts.officialSourceSnapshotBytes.${source}`,
      replace: (input) => {
        input.artifacts.officialSourceSnapshotBytes[source] =
          Buffer.alloc(0);
      }
    },
    {
      path: `artifacts.evaluatorImplementationBytes.${evaluator}`,
      replace: (input) => {
        input.artifacts.evaluatorImplementationBytes[evaluator] =
          Buffer.alloc(0);
      }
    },
    {
      path: `artifacts.taskMaterialBytes.${taskKey}`,
      replace: (input) => {
        input.artifacts.taskMaterialBytes[taskKey] =
          Buffer.alloc(0);
      }
    },
    {
      path: `artifacts.taskPayloadBytes.${taskKey}`,
      replace: (input) => {
        input.artifacts.taskPayloadBytes[taskKey] =
          Buffer.alloc(0);
      }
    },
    {
      path: `artifacts.promptBytes.${taskKey}`,
      replace: (input) => {
        input.artifacts.promptBytes[taskKey] = Buffer.alloc(0);
      }
    }
  ];

  for (const current of cases) {
    const input = structuredClone(fixture.prepareInput);
    current.replace(input);
    await expectAssemblerRejection(
      prepareFinal50UnsignedApprovalPayload(input),
      current.path
    );
  }
});

test("canonicalizes signed approvals independently of caller order", async () => {
  const fixture = await createFixture();
  const prepared =
    await prepareFinal50UnsignedApprovalPayload(fixture.prepareInput);
  const approvals = fixture.reviewers.map((reviewer) =>
    createApproval(reviewer, prepared.approvalPayloadSha256)
  );
  const first = await attachFinal50SignedApprovals({
    prepared,
    approvals,
    artifacts: fixture.artifacts
  });
  const second = await attachFinal50SignedApprovals({
    prepared,
    approvals: [...approvals].reverse(),
    artifacts: fixture.artifacts
  });

  assert.deepEqual(second.manifestBytes, first.manifestBytes);
  assert.deepEqual(
    second.manifest.approvals.map((approval) => approval.reviewer),
    [...second.manifest.approvals]
      .map((approval) => approval.reviewer)
      .sort()
  );
});

test("rejects duplicate authenticated reviewer approvals before attachment", async () => {
  const fixture = await createFixture();
  const prepared =
    await prepareFinal50UnsignedApprovalPayload(fixture.prepareInput);
  const approval = createApproval(
    fixture.reviewers[0],
    prepared.approvalPayloadSha256
  );

  await expectAssemblerRejection(
    attachFinal50SignedApprovals({
      prepared,
      approvals: [approval, structuredClone(approval)],
      artifacts: fixture.artifacts
    }),
    "approvals[1].reviewer"
  );
});

test("rejects a prepared payload changed after review", async () => {
  const fixture = await createFixture();
  const prepared =
    await prepareFinal50UnsignedApprovalPayload(fixture.prepareInput);
  prepared.unsignedManifest.thresholds.minimumHeadlinePasses = 41;
  const approvals = fixture.reviewers.map((reviewer) =>
    createApproval(reviewer, prepared.approvalPayloadSha256)
  );

  await expectAssemblerRejection(
    attachFinal50SignedApprovals({
      prepared,
      approvals,
      artifacts: fixture.artifacts
    }),
    "prepared.approvalPayload"
  );
});

test("rejects invalid signed approval metadata and signatures", async () => {
  const fixture = await createFixture();
  const prepared =
    await prepareFinal50UnsignedApprovalPayload(fixture.prepareInput);
  const approvals = fixture.reviewers.map((reviewer) =>
    createApproval(reviewer, prepared.approvalPayloadSha256)
  );
  approvals[0].signedAt = "2026-07-24T02:00:00.000Z";

  await expectAssemblerRejection(
    attachFinal50SignedApprovals({
      prepared,
      approvals,
      artifacts: fixture.artifacts
    }),
    "approvals[0].signatureBase64"
  );
});

test("rejects missing and extra verifier artifacts", async () => {
  const fixture = await createFixture();
  const prepared =
    await prepareFinal50UnsignedApprovalPayload(fixture.prepareInput);
  const approvals = fixture.reviewers.map((reviewer) =>
    createApproval(reviewer, prepared.approvalPayloadSha256)
  );
  const missing = { ...fixture.artifacts };
  delete missing.policyBytes;

  await expectAssemblerRejection(
    attachFinal50SignedApprovals({
      prepared,
      approvals,
      artifacts: missing
    }),
    "artifacts"
  );

  await expectAssemblerRejection(
    attachFinal50SignedApprovals({
      prepared,
      approvals,
      artifacts: {
        ...fixture.artifacts,
        ignoredEvidenceBytes: bytes("must-not-be-ignored")
      }
    }),
    "artifacts"
  );
});

test("rejects an untrusted reviewer authorization root", async () => {
  const fixture = await createFixture();
  const prepared =
    await prepareFinal50UnsignedApprovalPayload(fixture.prepareInput);
  const approvals = fixture.reviewers.map((reviewer) =>
    createApproval(reviewer, prepared.approvalPayloadSha256)
  );

  await expectAssemblerRejection(
    attachFinal50SignedApprovals({
      prepared,
      approvals,
      artifacts: {
        ...fixture.artifacts,
        trustedReviewerAuthorizationSha256:
          hash("different-reviewer-root")
      }
    }),
    "artifacts.trustedReviewerAuthorizationSha256"
  );
});

test("rejects missing or substituted signed release roots", async (t) => {
  const bindings = [
    ["policySha256", "policyBytes"],
    ["buildArtifactSha256", "buildArtifactBytes"],
    ["modelConfigSha256", "modelConfigBytes"],
    ["compositionSha256", "compositionBytes"],
    ["toolInventorySha256", "toolInventoryBytes"]
  ];
  for (const [authorizationField, bytesField] of bindings) {
    await t.test(`missing ${authorizationField}`, async () => {
      const fixture = await createFixture();
      rewriteFixtureReleaseAuthorization(fixture, (statement) => {
        delete statement[authorizationField];
      });
      await expectAssemblerRejection(
        prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
        "releaseAuthorization.statement"
      );
    });
    await t.test(`substituted ${bytesField}`, async () => {
      const fixture = await createFixture();
      fixture.prepareInput.artifacts[bytesField] =
        bytes(`substituted-${bytesField}`);
      await expectAssemblerRejectionMatching(
        prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
        (issue) => /artifact digest mismatch/.test(issue.message)
      );
    });
  }
  await t.test("missing registryRootIdentitySha256", async () => {
    const fixture = await createFixture();
    rewriteFixtureReleaseAuthorization(fixture, (statement) => {
      delete statement.registryRootIdentitySha256;
    });
    await expectAssemblerRejectionMatching(
      prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
      (issue) => /registryRootIdentitySha256|must contain exactly/.test(
        `${issue.path}: ${issue.message}`
      )
    );
  });
  await t.test("substituted registryRootIdentitySha256", async () => {
    const fixture = await createFixture();
    rewriteFixtureReleaseAuthorization(fixture, (statement) => {
      statement.registryRootIdentitySha256 =
        hash("substituted-registry-root-identity");
    });
    await expectAssemblerRejection(
      prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
      "selection.registryRootIdentitySha256"
    );
  });
});

test("freeze rejects release-authorization omission, substitution, key swap, and forgery",
  async (t) => {
    await t.test("missing authorization bytes", async () => {
      const fixture = await createFixture();
      delete fixture.artifacts.releaseAuthorizationBytes;
      await expectAssemblerRejection(
        prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
        "artifacts"
      );
    });
    await t.test("authorization substitution", async () => {
      const fixture = await createFixture();
      rewriteFixtureReleaseAuthorization(fixture, (statement) => {
        statement.campaignId = "another-campaign";
      });
      await expectAssemblerRejection(
        prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
        "selection.campaignId"
      );
    });
    await t.test("authority key swap", async () => {
      const fixture = await createFixture();
      const replacement = generateKeyPairSync("ed25519");
      const replacementSpki = Buffer.from(
        replacement.publicKey.export({ format: "der", type: "spki" })
      );
      const statement = structuredClone(
        fixture.releaseAuthorizationStatement
      );
      statement.authorityKeyFingerprintSha256 =
        sha256Hex(replacementSpki);
      fixture.artifacts.releaseAuthorizationBytes =
        signedReleaseAuthorizationBytes(
          statement,
          replacement.privateKey
        );
      fixture.artifacts.releaseAuthorizationAuthoritySpkiBytes =
        replacementSpki;
      await expectAssemblerRejection(
        prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
        "releaseAuthorizationAuthoritySpkiBytes"
      );
    });
    await t.test("signature forgery", async () => {
      const fixture = await createFixture();
      const authorization = JSON.parse(
        fixture.artifacts.releaseAuthorizationBytes.toString("utf8")
      );
      authorization.signature = Buffer.alloc(64).toString("base64");
      fixture.artifacts.releaseAuthorizationBytes =
        canonicalBytes(authorization);
      await expectAssemblerRejection(
        prepareFinal50UnsignedApprovalPayload(fixture.prepareInput),
        "releaseAuthorization.signature"
      );
    });
  });

async function createFixture() {
  const trustedRelease = await trustedRepositoryFixturePromise;
  const policyBytes = bytes("final-50-policy-fixture/v1\n");
  const selectorBytes = Buffer.from(trustedRelease.selectorBytes);
  const buildArtifactBytes = bytes("build-artifact-fixture/v1\n");
  const modelConfigBytes = bytes("model-config-fixture/v1\n");
  const compositionBytes = bytes("composition-fixture/v1\n");
  const toolInventoryBytes = bytes("tool-inventory-fixture/v1\n");
  const evaluatorImplementationBytes = Object.fromEntries(
    FINAL50_SOURCES.map((source) => {
      const implementation = FINAL50_SOURCE_RULES[source].evaluator;
      return [
        implementation,
        bytes(`${implementation}/fixture/v1\n`)
      ];
    })
  );
  evaluatorImplementationBytes.evaluateTerminalBenchTask = await readFile(
    new URL(
      "../bench/harnesses/tui-real-simulation/pty-harness/"
        + "terminal-bench-environment.mjs",
      import.meta.url
    )
  );
  const officialSourceSnapshotBytes =
    sourceArtifactMap("official-snapshot");
  const eligibilityExtractorBytes =
    sourceArtifactMap("eligibility-extractor");
  const readinessSnapshotBytes =
    sourceArtifactMap("readiness-snapshot");
  const quarantineLedgerBytes =
    sourceArtifactMap("quarantine-ledger");
  const priorAttemptLedgerBytes =
    sourceArtifactMap("prior-attempt-ledger");
  const candidateArtifacts = createCandidates(
    evaluatorImplementationBytes
  );
  const sourceLockBytes = {};
  const sourceLockSet = {
    protocol: "omega-final-50-source-lock-set/v1",
    sources: FINAL50_SOURCES.map((source) => {
      const lock = {
        protocol: "omega-final-50-source-lock/v1",
        source,
        sourceRevision: sourceRevisionFor(source),
        officialSnapshotSha256:
          sha256Hex(officialSourceSnapshotBytes[source]),
        eligibilityExtractorSha256:
          sha256Hex(eligibilityExtractorBytes[source]),
        readinessSnapshotSha256:
          sha256Hex(readinessSnapshotBytes[source]),
        quarantineLedgerSha256:
          sha256Hex(quarantineLedgerBytes[source]),
        priorAttemptLedgerSha256:
          sha256Hex(priorAttemptLedgerBytes[source]),
        eligibleTaskMaterialSha256:
          candidateArtifacts.candidates
            .filter((candidate) => candidate.source === source)
            .map((candidate) => candidate.taskMaterialSha256)
            .sort()
      };
      sourceLockBytes[source] = canonicalBytes(lock);
      return {
        source,
        sourceRevision: lock.sourceRevision,
        sourceLockSha256: sha256Hex(sourceLockBytes[source])
      };
    })
  };
  const sourceLockSetBytes = canonicalBytes(sourceLockSet);
  const candidateManifest = {
    protocol: "omega-final-50-candidate-manifest/v1",
    candidates: candidateArtifacts.candidates
      .map((candidate) => ({
        ...candidate,
        sourceLockSha256: sourceLockSet.sources.find(
          (entry) => entry.source === candidate.source
        ).sourceLockSha256
      }))
      .sort(
        (left, right) =>
          left.source.localeCompare(right.source)
          || left.sourceTaskId.localeCompare(right.sourceTaskId)
          || left.taskMaterialSha256.localeCompare(
            right.taskMaterialSha256
          )
      )
  };
  const candidateManifestBytes = canonicalBytes(candidateManifest);
  const release = {
    gitCommit: trustedRelease.gitCommit,
    gitTree: trustedRelease.gitTree,
    launcherSha256: hash("trusted-final-50-launcher"),
    nodeSha256: sha256Hex(await readFile(process.execPath)),
    buildArtifactSha256: sha256Hex(buildArtifactBytes),
    agentCompositionFingerprint: sha256Hex(compositionBytes),
    parityProfile: {
      profileId: "alpha-parity-v1",
      controllerReceiptProtocol: "omega-alpha-parity-receipt/v4",
      toolInventorySha256: sha256Hex(toolInventoryBytes),
      approvalMode: "frozen-policy",
      durabilityBackend: "task-scoped",
      rsiEnabled: false
    },
    model: {
      provider: "openai",
      model: "fixture-model",
      authRoute: "oauth",
      configSha256: sha256Hex(modelConfigBytes)
    }
  };
  const thresholds = {
    minimumHeadlinePasses: 40,
    minimumPassesPerSource: 3,
    minimumPassRatePerSurface: 0.75,
    maximumIntegrityViolations: 0
  };
  const campaignId = "alpha-final-50-fixture";
  const entropyHex = hash("release-security-entropy");
  const {
    publicKey: registryPublicKey,
    privateKey: registryPrivateKey
  } = generateKeyPairSync("ed25519");
  const registryPublicKeySpkiBytes = Buffer.from(
    registryPublicKey.export({
      format: "der",
      type: "spki"
    })
  );
  const trustedRegistryPublicKeyFingerprintSha256 =
    sha256Hex(registryPublicKeySpkiBytes);
  const trustedRegistryRootIdentitySha256 =
    hash("trusted-registry-root-identity");
  const releaseInput = {
    campaignId,
    launcherSha256: release.launcherSha256,
    nodeSha256: release.nodeSha256,
    releaseGitCommit: release.gitCommit,
    releaseGitTree: release.gitTree,
    buildArtifactSha256: release.buildArtifactSha256,
    agentCompositionFingerprint:
      release.agentCompositionFingerprint,
    parityProfile: release.parityProfile,
    model: release.model,
    policySha256: sha256Hex(policyBytes),
    thresholds
  };
  const selectionArtifacts = {
    candidateManifestBytes,
    sourceLockSetBytes,
    sourceLockBytes,
    officialSourceSnapshotBytes,
    eligibilityExtractorBytes,
    readinessSnapshotBytes,
    quarantineLedgerBytes,
    priorAttemptLedgerBytes,
    taskMaterialBytes: candidateArtifacts.taskMaterialBytes,
    promptBytes: candidateArtifacts.promptBytes,
    taskPayloadBytes: candidateArtifacts.taskPayloadBytes,
    evaluatorImplementationBytes
  };
  const {
    privateKey: releaseAuthorityPrivateKey,
    publicKey: releaseAuthorityPublicKey
  } = generateKeyPairSync("ed25519");
  const releaseAuthorizationAuthoritySpkiBytes = Buffer.from(
    releaseAuthorityPublicKey.export({ format: "der", type: "spki" })
  );
  const trustedReleaseAuthorizationAuthorityFingerprintSha256 =
    sha256Hex(releaseAuthorizationAuthoritySpkiBytes);
  const releaseAuthorizationStatement = {
    campaignId,
    launcherSha256: release.launcherSha256,
    nodeSha256: release.nodeSha256,
    releaseGitCommit: release.gitCommit,
    releaseGitTree: release.gitTree,
    selectorSha256: sha256Hex(selectorBytes),
    sourceLockSetSha256: sha256Hex(sourceLockSetBytes),
    registryPublicKeyFingerprintSha256:
      trustedRegistryPublicKeyFingerprintSha256,
    registryRootIdentitySha256:
      trustedRegistryRootIdentitySha256,
    policySha256: sha256Hex(policyBytes),
    buildArtifactSha256: sha256Hex(buildArtifactBytes),
    modelConfigSha256: sha256Hex(modelConfigBytes),
    compositionSha256: sha256Hex(compositionBytes),
    toolInventorySha256: sha256Hex(toolInventoryBytes),
    authorityKeyFingerprintSha256:
      trustedReleaseAuthorizationAuthorityFingerprintSha256,
    authorizedAt: "2026-07-24T00:30:00.000Z"
  };
  const releaseAuthorizationBytes = signedReleaseAuthorizationBytes(
    releaseAuthorizationStatement,
    releaseAuthorityPrivateKey
  );
  const selectorInput = {
    releaseInputBytes: canonicalBytes(releaseInput),
    policyBytes,
    buildArtifactBytes,
    modelConfigBytes,
    compositionBytes,
    toolInventoryBytes,
    selectionArtifacts,
    trustedRepositoryPath: trustedRelease.repositoryPath,
    releaseAuthorizationBytes,
    releaseAuthorizationAuthoritySpkiBytes,
    trustedReleaseAuthorizationAuthorityFingerprintSha256
  };
  const precommitment = await createFinal50Precommitment(
    selectorInput
  );
  const precommitmentArtifactBytes = canonicalBytes(precommitment);
  const precommitPublicationReceiptBytes = signedRegistryReceiptBytes(
    FINAL50_PRECOMMIT_RECEIPT_PROTOCOL,
    {
      campaignId,
      precommitmentSha256: precommitment.precommitmentSha256,
      precommitmentArtifactSha256:
        sha256Hex(precommitmentArtifactBytes),
      publishedAt: "2026-07-24T00:58:00.000Z",
      publisher: "release-registry",
      registryKeyFingerprintSha256:
        trustedRegistryPublicKeyFingerprintSha256,
      registryRootIdentitySha256:
        trustedRegistryRootIdentitySha256
    },
    registryPrivateKey
  );
  const selectionEntropy = {
    protocol: FINAL50_SELECTION_ENTROPY_PROTOCOL,
    campaignId,
    precommitmentSha256: precommitment.precommitmentSha256,
    entropyHex,
    precommitPublicationReceiptSha256:
      sha256Hex(precommitPublicationReceiptBytes),
    issuanceSequence: 1,
    issuedAt: "2026-07-24T00:59:00.000Z",
    issuer: "release-security"
  };
  const selectionEntropyBytes = canonicalBytes(selectionEntropy);
  const selectionIssuanceReceiptBytes = signedRegistryReceiptBytes(
    FINAL50_ISSUANCE_RECEIPT_PROTOCOL,
    {
      campaignId,
      precommitmentSha256: precommitment.precommitmentSha256,
      precommitPublicationReceiptSha256:
        sha256Hex(precommitPublicationReceiptBytes),
      selectionEntropySha256: sha256Hex(selectionEntropyBytes),
      issuanceSequence: 1,
      consumedAt: "2026-07-24T00:59:30.000Z",
      registryKeyFingerprintSha256:
        trustedRegistryPublicKeyFingerprintSha256,
      registryRootIdentitySha256:
        trustedRegistryRootIdentitySha256
    },
    registryPrivateKey
  );
  const selectorFragment = await createFinal50Selection({
    ...selectorInput,
    precommitmentArtifactBytes,
    precommitPublicationReceiptBytes,
    selectionEntropyBytes,
    selectionIssuanceReceiptBytes,
    registryPublicKeySpkiBytes
  });
  const reviewers = [
    createReviewer("reviewer-a", "reviewer-a-key"),
    createReviewer("reviewer-b", "reviewer-b-key")
  ];
  const reviewerAuthorization = {
    protocol: "omega-final-50-reviewer-authorization/v1",
    reviewers: reviewers.map((reviewer) => ({
      reviewer: reviewer.reviewer,
      reviewerKeyId: reviewer.reviewerKeyId,
      publicKeySha256: reviewer.publicKeySha256
    }))
  };
  const reviewerAuthorizationBytes =
    canonicalBytes(reviewerAuthorization);
  const candidatesByIdentity = new Map(
    candidateManifest.candidates.map((candidate) => [
      `${candidate.source}\0${candidate.sourceTaskId}`,
      candidate
    ])
  );
  const taskSurfaceParity = selectorFragment.tasks.map((task) => {
    const candidate = candidatesByIdentity.get(
      `${task.source}\0${task.sourceTaskId}`
    );
    return {
      ordinal: task.ordinal,
      taskId: task.taskId,
      sourceTaskId: task.sourceTaskId,
      source: task.source,
      surface: task.surface,
      surfaceParity: {
        profileId: release.parityProfile.profileId,
        controllerReceiptProtocol:
          release.parityProfile.controllerReceiptProtocol,
        compositionFingerprint:
          release.agentCompositionFingerprint,
        promptSha256: candidate.promptSha256,
        toolInventorySha256:
          release.parityProfile.toolInventorySha256,
        sandboxIdentitySha256:
          hash(`sandbox-${task.ordinal}-${task.taskId}`),
        approvalMode: release.parityProfile.approvalMode,
        durabilityBackend:
          release.parityProfile.durabilityBackend,
        rsiEnabled: false
      }
    };
  });
  const prepareInput = {
    frozenAt: "2026-07-24T01:00:00.000Z",
    policy: {
      path: "tools/final-50-release-gate/README.md",
      sha256: sha256Hex(policyBytes)
    },
    release,
    selectorFragment,
    limits: {
      tokenCap: null,
      costCapUsd: null,
      turnCap: null,
      providerOperationCap: null,
      terminalOperationCap: null,
      continuationCap: null,
      benchmarkNativeTimeouts: true
    },
    campaign: {
      attemptsPerTask: 1,
      modelFallbackAllowed: false,
      crossTaskMemoryPromotion: false,
      onlineAgentMutation: false,
      freshTaskState: true,
      privateGraderIsolation: true
    },
    thresholds,
    taskSurfaceParity,
    reviewerAuthorizationSha256:
      sha256Hex(reviewerAuthorizationBytes)
  };
  const artifacts = {
    releaseAuthorizationBytes,
    releaseAuthorizationAuthoritySpkiBytes,
    trustedReleaseAuthorizationAuthorityFingerprintSha256,
    policyBytes,
    selectorBytes,
    candidateManifestBytes,
    sourceLockSetBytes,
    sourceLockBytes,
    officialSourceSnapshotBytes,
    eligibilityExtractorBytes,
    readinessSnapshotBytes,
    quarantineLedgerBytes,
    priorAttemptLedgerBytes,
    precommitmentArtifactBytes,
    precommitPublicationReceiptBytes,
    selectionEntropyBytes,
    selectionIssuanceReceiptBytes,
    registryPublicKeySpkiBytes,
    reviewerAuthorizationBytes,
    trustedReviewerAuthorizationSha256:
      sha256Hex(reviewerAuthorizationBytes),
    buildArtifactBytes,
    modelConfigBytes,
    compositionBytes,
    toolInventoryBytes,
    evaluatorImplementationBytes,
    taskMaterialBytes: candidateArtifacts.taskMaterialBytes,
    taskPayloadBytes: candidateArtifacts.taskPayloadBytes,
    promptBytes: candidateArtifacts.promptBytes
  };
  prepareInput.artifacts = artifacts;
  return {
    prepareInput,
    artifacts,
    reviewers,
    releaseAuthorizationStatement,
    releaseAuthorityPrivateKey
  };
}

function createCandidates(evaluatorImplementationBytes) {
  const candidates = [];
  const taskMaterialBytes = {};
  const taskPayloadBytes = {};
  const promptBytes = {};
  for (const source of FINAL50_SOURCES) {
    for (let index = 0; index < 5; index += 1) {
      const terminalBench = source === "terminal-bench-2.1";
      const sourceTaskId = terminalBench
        ? `terminal-task-${index + 1}`
        : `${source}-task-${index + 1}`;
      const taskId = terminalBench
        ? `terminal-bench-2-1-${sourceTaskId}`
        : `${source}:release:${index + 1}`;
      const artifactKey = `${source}\0${sourceTaskId}`;
      const implementation = FINAL50_SOURCE_RULES[source].evaluator;
      const terminalMetadata = terminalBench
        ? {
            category: `systems-${index + 1}`,
            difficulty: "medium",
            tags: [`shell-${index + 1}`],
            runtime: "terminal-bench-2-1-task-runtime/v1",
            resources: {
              allowInternet: false,
              cpus: 2,
              memoryMb: 2048,
              storageMb: 10240
            },
            agentTimeoutSec: 600
          }
        : undefined;
      const evaluator = {
        kind: terminalBench
          ? "terminal-bench-2-1-tests/v1"
          : "deterministic",
        implementation,
        implementationSha256:
          sha256Hex(evaluatorImplementationBytes[implementation]),
        authority: terminalBench
          ? "official-runtime"
          : source === "gaia" || source === "assistantbench"
          ? "faithful-official-port"
          : "official-checker",
        privateMaterialIsolated: true
      };
      promptBytes[artifactKey] =
        bytes(
          terminalBench
            ? `Solve terminal task ${index + 1}.`
            : `${source} prompt ${index + 1}\n`
        );
      taskPayloadBytes[artifactKey] = terminalBench
        ? canonicalBytes({
            protocol: "omega-final-50/terminal-bench-2.1-task-payload/v2",
            source,
            sourceRevision: sourceRevisionFor(source),
            sourceTaskId,
            sourceMetadata: {
              category: terminalMetadata.category,
              difficulty: terminalMetadata.difficulty,
              tags: terminalMetadata.tags
            },
            taskMaterial: {
              contentSha256: hash(`terminal-content-${index + 1}`),
              materialSnapshotSha256:
                hash(`terminal-material-${index + 1}`),
              testsSnapshotSha256: hash(`terminal-tests-${index + 1}`),
              dataset: "laude-institute/terminal-bench",
              version: "2.1"
            },
            runtime: {
              kind: terminalMetadata.runtime,
              dockerImage:
                `example/terminal-${index + 1}@sha256:${"a".repeat(64)}`,
              originalImageReference:
                `example/terminal-${index + 1}:20251031`,
              manifestDigest: `sha256:${"a".repeat(64)}`,
              platform: {
                os: "linux",
                architecture: "amd64",
                variant: null
              },
              resources: terminalMetadata.resources,
              timeouts: {
                agentTimeoutSec: terminalMetadata.agentTimeoutSec,
                verifierTimeoutSec: 900
              }
            }
          })
        : bytes(`${source} payload ${index + 1}\n`);
      const taskMaterial = {
        protocol: "omega-final-50-task-material/v1",
        taskId,
        sourceTaskId,
        source,
        sourceRevision: sourceRevisionFor(source),
        jobType: FINAL50_SOURCE_RULES[source].jobType,
        promptSha256: sha256Hex(promptBytes[artifactKey]),
        diversityKeys: diversityKeys(source, index, terminalMetadata),
        evaluator,
        benchmarkTimeoutMs: 3_600_000,
        payloadSha256:
          sha256Hex(taskPayloadBytes[artifactKey])
      };
      taskMaterialBytes[artifactKey] = canonicalBytes(taskMaterial);
      candidates.push({
        taskId,
        sourceTaskId,
        source,
        jobType: taskMaterial.jobType,
        sourceRevision: taskMaterial.sourceRevision,
        taskMaterialSha256:
          sha256Hex(taskMaterialBytes[artifactKey]),
        promptSha256: taskMaterial.promptSha256,
        diversityKeys: taskMaterial.diversityKeys,
        evaluator,
        benchmarkTimeoutMs: taskMaterial.benchmarkTimeoutMs
      });
    }
  }
  return {
    candidates,
    taskMaterialBytes,
    taskPayloadBytes,
    promptBytes
  };
}

function sourceRevisionFor(source) {
  return source === "terminal-bench-2.1"
    ? "a".repeat(40)
    : `${source}-revision`;
}

function diversityKeys(source, index, terminalMetadata) {
  const jobVariantSignature = `${source}-variant-${index + 1}`;
  switch (source) {
    case "terminal-bench-2.1":
      return {
        jobVariantSignature:
          deriveTerminalBench21JobVariantSignature(terminalMetadata),
        categoryTagSignature:
          deriveTerminalBench21CategoryTagSignature({
            category: terminalMetadata.category,
            tags: terminalMetadata.tags
          })
      };
    case "swe-bench-verified":
      return {
        jobVariantSignature,
        repository: `owner/repository-${index + 1}`
      };
    case "bfcl":
      return {
        jobVariantSignature,
        category: [
          "simple",
          "multiple",
          "parallel",
          "irrelevance",
          "live"
        ][index]
      };
    case "tau2":
      return {
        jobVariantSignature,
        evaluationActionSignature: `action-${index + 1}`
      };
    case "webarena":
      return {
        jobVariantSignature,
        site: [
          "shopping",
          "shopping",
          "reddit",
          "reddit",
          "gitlab"
        ][index]
      };
    case "gaia":
      return {
        jobVariantSignature,
        level: [1, 2, 3, 2, 3][index],
        fileBacked: index === 1 || index === 4
      };
    case "coding-bench":
      return {
        jobVariantSignature,
        dataset: [
          "humaneval+",
          "humaneval+",
          "mbpp+",
          "bigcodebench",
          "bigcodebench"
        ][index]
      };
    case "spider2":
      return {
        jobVariantSignature,
        database: `database-${index + 1}`
      };
    case "assistantbench":
      return {
        jobVariantSignature,
        difficulty: index < 3 ? "standard" : "hard"
      };
    case "toolathlon":
      return {
        jobVariantSignature,
        taskName: `toolathlon-task-${index + 1}`,
        toolSetSignature: `tool-set-${index % 3}`
      };
    default:
      throw new Error(`Unhandled source ${source}`);
  }
}

function sourceArtifactMap(kind) {
  return Object.fromEntries(
    FINAL50_SOURCES.map((source) => [
      source,
      bytes(`${source}/${kind}/fixture/v1\n`)
    ])
  );
}

async function createTrustedRepositoryFixture() {
  const dependencies = await Promise.all([
    {
      path: "tools/final-50-selector.mjs",
      url: new URL("./final-50-selector.mjs", import.meta.url)
    },
    {
      path:
        "tools/final-50-release-gate/final50-validator.mjs",
      url: new URL(
        "./final-50-release-gate/final50-validator.mjs",
        import.meta.url
      )
    }
  ].map(async (dependency) => ({
    path: dependency.path,
    bytes: await readFile(dependency.url)
  })));
  dependencies.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0
  );
  const selectorBytes = canonicalBytes({
    protocol: FINAL50_SELECTOR_DEPENDENCY_BUNDLE_PROTOCOL,
    files: dependencies.map((dependency) => ({
      path: dependency.path,
      sha256: sha256Hex(dependency.bytes),
      bytesBase64: dependency.bytes.toString("base64")
    }))
  });
  const repositoryPath = await mkdtemp(
    join(tmpdir(), "omega-final-50-freeze-")
  );

  try {
    await mkdir(join(repositoryPath, "tools"), {
      recursive: true
    });
    await mkdir(
      join(
        repositoryPath,
        "tools/final-50-release-gate"
      ),
      { recursive: true }
    );
    await Promise.all(dependencies.map((dependency) =>
      writeFile(
        join(repositoryPath, dependency.path),
        dependency.bytes
      )
    ));

    const gitEnvironment = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Final-50 fixture",
      GIT_AUTHOR_EMAIL: "final50@example.invalid",
      GIT_COMMITTER_NAME: "Final-50 fixture",
      GIT_COMMITTER_EMAIL: "final50@example.invalid",
      GIT_AUTHOR_DATE: "2026-07-24T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-07-24T00:00:00Z"
    };
    execFileSync("git", ["init", "--quiet", repositoryPath], {
      env: gitEnvironment,
      stdio: ["ignore", "pipe", "pipe"]
    });
    execFileSync(
      "git",
      [
        "-C",
        repositoryPath,
        "add",
        "--",
        ...dependencies.map((dependency) => dependency.path)
      ],
      {
        env: gitEnvironment,
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
    execFileSync(
      "git",
      [
        "-C",
        repositoryPath,
        "commit",
        "--quiet",
        "-m",
        "Final-50 trusted release fixture"
      ],
      {
        env: gitEnvironment,
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
    const gitCommit = execFileSync(
      "git",
      ["-C", repositoryPath, "rev-parse", "HEAD"],
      {
        encoding: "utf8",
        env: gitEnvironment
      }
    ).trim();
    const gitTree = execFileSync(
      "git",
      ["-C", repositoryPath, "rev-parse", "HEAD^{tree}"],
      {
        encoding: "utf8",
        env: gitEnvironment
      }
    ).trim();

    return {
      repositoryPath,
      gitCommit,
      gitTree,
      selectorBytes
    };
  } catch (error) {
    await rm(repositoryPath, {
      recursive: true,
      force: true
    });
    throw error;
  }
}

function signedRegistryReceiptBytes(protocol, statement, privateKey) {
  const signingEnvelope = {
    protocol,
    statement
  };
  return canonicalBytes({
    ...signingEnvelope,
    signature: sign(
      null,
      canonicalBytes(signingEnvelope),
      privateKey
    ).toString("base64")
  });
}

function signedReleaseAuthorizationBytes(statement, privateKey) {
  return signedRegistryReceiptBytes(
    "omega-final-50-release-authorization/v1",
    statement,
    privateKey
  );
}

function rewriteFixtureReleaseAuthorization(fixture, mutate) {
  const statement = structuredClone(
    fixture.releaseAuthorizationStatement
  );
  mutate(statement);
  fixture.releaseAuthorizationStatement = statement;
  fixture.artifacts.releaseAuthorizationBytes =
    signedReleaseAuthorizationBytes(
      statement,
      fixture.releaseAuthorityPrivateKey
    );
}

function createReviewer(reviewer, reviewerKeyId) {
  const { publicKey, privateKey } =
    generateKeyPairSync("ed25519");
  const publicKeyDer = publicKey.export({
    format: "der",
    type: "spki"
  });
  return {
    reviewer,
    reviewerKeyId,
    publicKeyDer,
    publicKeySha256: sha256Hex(publicKeyDer),
    privateKey
  };
}

function createApproval(reviewer, approvalPayloadSha256) {
  const approval = {
    reviewer: reviewer.reviewer,
    reviewerKeyId: reviewer.reviewerKeyId,
    signatureAlgorithm: "ed25519",
    publicKeySpkiDerBase64:
      reviewer.publicKeyDer.toString("base64"),
    publicKeySha256: reviewer.publicKeySha256,
    approvalPayloadSha256,
    signatureBase64: "",
    signedAt: "2026-07-24T01:01:00.000Z"
  };
  approval.signatureBase64 = sign(
    null,
    final50ApprovalMessage(approval),
    reviewer.privateKey
  ).toString("base64");
  return approval;
}

async function expectAssemblerRejection(promise, path) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof Final50FreezeAssemblerError);
    assert.ok(
      error.issues.some((issue) => issue.path === path),
      `expected issue at ${path}, got ${JSON.stringify(error.issues)}`
    );
    return true;
  });
}

async function expectAssemblerRejectionMatching(promise, predicate) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof Final50FreezeAssemblerError);
    assert.ok(
      error.issues.some(predicate),
      `expected matching issue, got ${JSON.stringify(error.issues)}`
    );
    return true;
  });
}
