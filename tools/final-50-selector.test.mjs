import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  chmod, mkdir, mkdtemp, readFile, rm, writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  FINAL50_SOURCES,
  FINAL50_SOURCE_RULES,
  canonicalizeFinal50Json,
  final50SurfacePlan,
  selectFinal50Candidates,
  sha256Hex
} from "./final-50-release-gate/final50-validator.mjs";
import {
  buildFinal50CanonicalArtifacts
} from "./final-50-artifacts.mjs";
import {
  Final50SelectorError,
  FINAL50_DIRECT_API_OUTPUT_PROTOCOL,
  FINAL50_ISSUANCE_RECEIPT_PROTOCOL,
  FINAL50_PRECOMMIT_RECEIPT_PROTOCOL,
  canonicalFinal50ArtifactIndexBytes,
  canonicalFinal50PrecommitmentBytes,
  canonicalFinal50RegistryReceiptSigningBytes,
  canonicalFinal50SelectorDependencyBundleBytes,
  canonicalFinal50SelectionBytes,
  createFinal50Precommitment as createUnattestedFinal50Precommitment,
  createFinal50Selection as createUnattestedFinal50Selection,
  deriveFinal50TrustedLauncherChildArgvSha256,
  verifyFinal50RegistryEvidence
} from "./final-50-selector.mjs";

const selectorPath = fileURLToPath(
  new URL("./final-50-selector.mjs", import.meta.url)
);
const validatorPath = fileURLToPath(new URL(
  "./final-50-release-gate/final50-validator.mjs",
  import.meta.url
));
const bytes = (value) => Buffer.from(value, "utf8");
const canonicalBytes = (value) =>
  bytes(canonicalizeFinal50Json(value));
const hash = (value) => sha256Hex(bytes(value));
const testRoot = await mkdtemp(join(tmpdir(), "final50-selector-tests-"));
const trustedGit = await createTrustedGitFixture({
  directory: join(testRoot, "trusted-git")
});
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const registryPublicKeySpkiBytes = publicKey.export({
  format: "der",
  type: "spki"
});
const trustedRegistryPublicKeyFingerprintSha256 =
  sha256Hex(registryPublicKeySpkiBytes);
const trustedRegistryRootIdentitySha256 =
  hash("trusted-registry-root-identity");
const trustedSelectorSha256 =
  sha256Hex(canonicalFinal50SelectorDependencyBundleBytes());
const executingNodeSha256 = sha256Hex(await readFile(process.execPath));
const trustedLauncherSha256 = hash("trusted-final-50-launcher");
const {
  privateKey: releaseAuthorityPrivateKey,
  publicKey: releaseAuthorityPublicKey
} = generateKeyPairSync("ed25519");
const releaseAuthorizationAuthoritySpkiBytes =
  releaseAuthorityPublicKey.export({ format: "der", type: "spki" });
const trustedReleaseAuthorizationAuthorityFingerprintSha256 =
  sha256Hex(releaseAuthorizationAuthoritySpkiBytes);

async function createFinal50Precommitment(input) {
  return directApiResult(
    await createUnattestedFinal50Precommitment(input),
    "precommitment"
  );
}

async function createFinal50Selection(input) {
  return directApiResult(
    await createUnattestedFinal50Selection(input),
    "selection"
  );
}

function directApiResult(output, kind) {
  assert.deepEqual(Object.keys(output).sort(), [
    "kind", "noGo", "protocol", "releaseEvidence", "result"
  ]);
  assert.equal(output.protocol, FINAL50_DIRECT_API_OUTPUT_PROTOCOL);
  assert.equal(output.kind, kind);
  assert.equal(output.releaseEvidence, "unattested-direct-api");
  assert.match(output.noGo, /native-supervisor-signed execution receipt/);
  return output.result;
}

test.after(async () => {
  await rm(testRoot, { recursive: true, force: true });
});

test("two phases are deterministic and exactly match validator exports",
  async () => {
    const fixture = makeFixture();
    const firstPrecommit = await createFinal50Precommitment(fixture.phaseOne);
    const secondPrecommit = await createFinal50Precommitment(fixture.phaseOne);
    assert.deepEqual(firstPrecommit, secondPrecommit);
    assert.equal(firstPrecommit.selectorPath, "tools/final-50-selector.mjs");
    assert.equal(
      firstPrecommit.selectorSha256,
      trustedSelectorSha256
    );
    assert.equal(
      firstPrecommit.registryPublicKeyFingerprintSha256,
      trustedRegistryPublicKeyFingerprintSha256
    );
    assert.equal(
      firstPrecommit.registryRootIdentitySha256,
      trustedRegistryRootIdentitySha256
    );
    assert.deepEqual(
      canonicalBytes(firstPrecommit.selectorDependencyClosure),
      canonicalFinal50SelectorDependencyBundleBytes()
    );

    const phaseTwo = await phaseTwoInput(fixture, firstPrecommit);
    const first = await createFinal50Selection(phaseTwo);
    const second = await createFinal50Selection(phaseTwo);
    const expected = selectFinal50Candidates(
      fixture.candidateManifest,
      first.selection.derivedSeedSha256
    );
    assert.deepEqual(first, second);
    assert.deepEqual(expected.errors, []);
    assert.equal(first.tasks.length, 50);
    assert.deepEqual(
      first.sourceTotals,
      Object.fromEntries(FINAL50_SOURCES.map((source) => [source, 5]))
    );
    assert.deepEqual(first.surfaceTotals, {
      tui: 17,
      "web-chat": 17,
      "managed-agent": 16
    });
    assert.equal(
      new Set(first.tasks.map(({ jobSignature }) => jobSignature)).size,
      50
    );
    first.tasks.forEach((task, index) => {
      const selected = expected.selected[index];
      assert.equal(task.ordinal, index + 1);
      assert.equal(task.taskId, selected.candidate.taskId);
      assert.equal(task.candidateRankSha256, selected.rank);
      assert.equal(task.jobSignature, selected.signature);
      assert.equal(
        task.surface,
        final50SurfacePlan(
          task.source,
          first.selection.derivedSeedSha256
        )[index % 5]
      );
    });
    assert.equal(
      canonicalFinal50SelectionBytes(first).toString("utf8"),
      canonicalizeFinal50Json(first)
    );
    assert.equal(
      first.selection.precommitPublicationReceiptSha256,
      sha256Hex(phaseTwo.precommitPublicationReceiptBytes)
    );
    assert.equal(
      first.selection.selectionIssuanceReceiptSha256,
      sha256Hex(phaseTwo.selectionIssuanceReceiptBytes)
    );
    assert.equal(
      first.selection.registryPublicKeyFingerprintSha256,
      trustedRegistryPublicKeyFingerprintSha256
    );
    assert.equal(
      first.selection.registryRootIdentitySha256,
      trustedRegistryRootIdentitySha256
    );
    assert.deepEqual(
      verifyFinal50RegistryEvidence({
        campaignId: fixture.releaseInput.campaignId,
        precommitmentSha256: firstPrecommit.precommitmentSha256,
        registryPublicKeyFingerprintSha256:
          trustedRegistryPublicKeyFingerprintSha256,
        precommitmentArtifactBytes: phaseTwo.precommitmentArtifactBytes,
        precommitPublicationReceiptBytes:
          phaseTwo.precommitPublicationReceiptBytes,
        selectionEntropyBytes: phaseTwo.selectionEntropyBytes,
        selectionIssuanceReceiptBytes:
          phaseTwo.selectionIssuanceReceiptBytes,
        registryPublicKeySpkiBytes: phaseTwo.registryPublicKeySpkiBytes
      }),
      {
        precommitPublicationReceiptSha256:
          first.selection.precommitPublicationReceiptSha256,
        selectionEntropySha256: first.selection.selectionEntropySha256,
        selectionIssuanceReceiptSha256:
          first.selection.selectionIssuanceReceiptSha256,
        registryPublicKeyFingerprintSha256:
          first.selection.registryPublicKeyFingerprintSha256,
        registryRootIdentitySha256:
          first.selection.registryRootIdentitySha256
      }
    );
  });

test("standalone registry evidence validates the complete precommitment",
  async (t) => {
    const fixture = makeFixture();
    const precommit = await createFinal50Precommitment(fixture.phaseOne);
    const phaseTwo = await phaseTwoInput(fixture, precommit);
    const base = {
      campaignId: fixture.releaseInput.campaignId,
      precommitmentSha256: precommit.precommitmentSha256,
      registryPublicKeyFingerprintSha256:
        trustedRegistryPublicKeyFingerprintSha256,
      precommitmentArtifactBytes: phaseTwo.precommitmentArtifactBytes,
      precommitPublicationReceiptBytes:
        phaseTwo.precommitPublicationReceiptBytes,
      selectionEntropyBytes: phaseTwo.selectionEntropyBytes,
      selectionIssuanceReceiptBytes:
        phaseTwo.selectionIssuanceReceiptBytes,
      registryPublicKeySpkiBytes
    };
    for (const [name, mutate, expected] of [
      ["release input", (value) => {
        value.releaseInput.operatorNonce = "forbidden";
      }, /releaseInput: must contain exactly/],
      ["selector path", (value) => {
        value.selectorPath = "tools/copied-selector.mjs";
      }, /selectorPath/],
      ["dependency closure", (value) => {
        value.selectorDependencyClosure.files[0].bytesBase64 =
          bytes("substituted").toString("base64");
      }, /dependencyClosure|embedded bytes/],
      ["entropy boundary", (value) => {
        value.entropyTrustBoundary = "operator-controlled";
      }, /entropyTrustBoundary/],
      ["precommitment recomputation", (value) => {
        value.releaseInput.policySha256 = hash("substituted-policy");
      }, /precommitmentSha256|does not recompute/]
    ]) {
      await t.test(name, () => {
        const candidate = structuredClone(precommit);
        mutate(candidate);
        assert.throws(
          () => verifyFinal50RegistryEvidence({
            ...base,
            precommitmentArtifactBytes: canonicalBytes(candidate)
          }),
          expected
        );
      });
    }
  });

test("within-source first five are literal and candidate six cannot repair",
  () => {
    const fixture = makeFixture({
      countBySource: { "swe-bench-verified": 6 },
      mutateRaw(input) {
        const tasks = input.candidates.filter(
          ({ source }) => source === "swe-bench-verified"
        );
        tasks[1].diversityKeys =
          structuredClone(tasks[0].diversityKeys);
        tasks[2].diversityKeys =
          structuredClone(tasks[0].diversityKeys);
      }
    });
    const selection = selectFinal50Candidates(
      fixture.candidateManifest,
      hash("literal-first-five-seed")
    );
    assert.ok(selection.errors.some(({ path, message }) =>
      path ===
        "candidateManifest.swe-bench-verified.jobVariantSignature"
      && /five distinct semantic job variants/.test(message)));
  });

test("a shared semantic variant is skipped and the later source fails quota",
  () => {
    const fixture = makeFixture({
      mutateRaw(input) {
        const earlier = input.candidates.find(
          ({ source }) => source === "terminal-bench-2.1"
        );
        const later = input.candidates.find(
          ({ source }) => source === "swe-bench-verified"
        );
        later.diversityKeys.jobVariantSignature =
          earlier.diversityKeys.jobVariantSignature;
      }
    });
    const selection = selectFinal50Candidates(
      fixture.candidateManifest,
      hash("cross-source-semantic-duplicate-seed")
    );
    assert.ok(selection.errors.some(({ path, message }) =>
      path === "candidateManifest.swe-bench-verified"
      && /cannot select five signatures/.test(message)));
    assert.equal(
      selection.selected.filter(({ candidate }) =>
        candidate.source === "swe-bench-verified").length,
      0,
      "a source that cannot satisfy quota must not be partially accepted"
    );
  });

test("artifact builder rejects semantic variant aliases", () => {
  assert.throws(
    () => makeFixture({
      mutateRaw(input) {
        input.candidates[0].diversityKeys.jobVariantSignature =
          "Variant-terminal-bench-2.1-0";
      }
    }),
    /strict lowercase canonical normalized token/
  );
});

test("phase one rejects malformed and incomplete evidence before precommitment",
  async (t) => {
    const cases = [
      ["non-canonical candidate JSON", (fixture) => {
        fixture.phaseOne.selectionArtifacts.candidateManifestBytes =
          bytes(JSON.stringify(fixture.candidateManifest, null, 2));
      }, /canonical encoding/],
      ["extra release-envelope field", (fixture) => {
        const release = parse(fixture.phaseOne.releaseInputBytes);
        release.operatorNonce = "forbidden";
        fixture.phaseOne.releaseInputBytes = canonicalBytes(release);
      }, /releaseInput: must contain exactly/],
      ["lock has six materials but candidates have five", addLockMaterial,
        /exactly the task materials authorized/],
      ["extra source-lock field", (fixture) => {
        const artifacts = fixture.phaseOne.selectionArtifacts;
        const source = FINAL50_SOURCES[0];
        const lock = parse(artifacts.sourceLockBytes[source]);
        lock.operatorNonce = "forbidden";
        artifacts.sourceLockBytes[source] = canonicalBytes(lock);
      }, /must contain exactly/],
      ["extra source-lock-set entry field", (fixture) => {
        const artifacts = fixture.phaseOne.selectionArtifacts;
        const set = parse(artifacts.sourceLockSetBytes);
        set.sources[0].operatorNonce = "forbidden";
        artifacts.sourceLockSetBytes = canonicalBytes(set);
        refreshReleaseAuthorization(fixture);
      }, /must contain exactly/],
      ["extra candidate-record field", (fixture) => mutateCandidate(
        fixture,
        (candidate) => {
          candidate.operatorNonce = "forbidden";
        }
      ), /must contain exactly/],
      ["extra diversity nonce", (fixture) => mutateCandidate(
        fixture,
        (candidate) => {
          candidate.diversityKeys.nonce = "operator-choice";
        }
      ), /must contain exactly/],
      ["reversed candidate order", (fixture) => {
        const manifest = parse(
          fixture.phaseOne.selectionArtifacts.candidateManifestBytes
        );
        manifest.candidates.reverse();
        fixture.phaseOne.selectionArtifacts.candidateManifestBytes =
          canonicalBytes(manifest);
      }, /canonical source.task.material order/],
      ["duplicate task identity", (fixture) => mutateCandidate(
        fixture,
        (candidate, manifest) => {
          candidate.taskId = manifest.candidates[1].taskId;
        }
      ), /value must be unique/],
      ["duplicate material", (fixture) => mutateCandidate(
        fixture,
        (candidate, manifest) => {
          candidate.taskMaterialSha256 =
            manifest.candidates[1].taskMaterialSha256;
        }
      ), /value must be unique|exactly the task materials/],
      ["wrong evaluator", (fixture) => mutateCandidate(
        fixture,
        (candidate) => {
          candidate.evaluator.implementation =
            FINAL50_SOURCE_RULES.bfcl.evaluator;
        }
      ), /evaluator.implementation: must be evaluate/],
      ["candidate and task bytes mismatch", (fixture) => mutateCandidate(
        fixture,
        (candidate) => {
          candidate.promptSha256 = hash("substituted-prompt");
        }
      ), /must match the candidate manifest|artifact digest mismatch/]
    ];
    for (const [name, mutate, expected] of cases) {
      await t.test(name, async () => {
        const fixture = makeFixture();
        mutate(fixture);
        await expectFailure(
          createFinal50Precommitment(fixture.phaseOne),
          expected
        );
      });
    }
  });

test("Git and registry trust boundaries reject substitutions",
  async (t) => {
    await t.test("programmatic fake selector bytes are impossible", async () => {
      const fixture = makeFixture();
      await expectFailure(createFinal50Precommitment({
        ...fixture.phaseOne,
        selectorBytes: bytes("fake-selector")
      }), /must contain exactly/);
    });
    await t.test(
      "validator mutation changes the bundle while selector stays unchanged",
      async () => {
        const mutatedValidatorBytes = Buffer.concat([
          await readFile(validatorPath),
          bytes("\n// adversarial dependency substitution\n")
        ]);
        const mutatedGit = await createTrustedGitFixture({
          directory: join(testRoot, "mutated-validator-git"),
          validatorBytes: mutatedValidatorBytes
        });
        const fixture = makeFixture();
        bindFixtureToGit(fixture, mutatedGit, {
          selectorSha256: sha256Hex(dependencyBundleBytes({
            selectorBytes: await readFile(selectorPath),
            validatorBytes: mutatedValidatorBytes
          }))
        });
        await expectFailure(
          createFinal50Precommitment(fixture.phaseOne),
          /dependency bytes are dirty or substituted/
        );
      }
    );
    await t.test("commit and tree must have an object relationship", async () => {
      const second = await addTrustedGitCommit(trustedGit.directory);
      const fixture = makeFixture();
      const release = parse(fixture.phaseOne.releaseInputBytes);
      release.releaseGitTree = second.tree;
      fixture.phaseOne.releaseInputBytes = canonicalBytes(release);
      fixture.releaseInput = release;
      refreshReleaseAuthorization(fixture);
      await expectFailure(
        createFinal50Precommitment(fixture.phaseOne),
        /commit does not resolve to the trusted release tree/
      );
    });
    await t.test("phase two rechecks the trusted selector root", async () => {
      const fixture = makeFixture();
      const precommit = await createFinal50Precommitment(fixture.phaseOne);
      const input = await phaseTwoInput(fixture, precommit);
      rewriteReleaseAuthorization(input, (statement) => {
        statement.selectorSha256 = hash("different-selector");
      });
      await expectFailure(
        createFinal50Selection(input),
        /selector dependency bundle/
      );
    });
    await t.test("phase-two precommitment substitution", async () => {
      const fixture = makeFixture();
      const precommit = await createFinal50Precommitment(fixture.phaseOne);
      const input = await phaseTwoInput(fixture, precommit);
      const substituted = structuredClone(precommit);
      substituted.precommitmentSha256 = hash("substitution");
      input.precommitmentArtifactBytes = canonicalBytes(substituted);
      await expectFailure(
        createFinal50Selection(input),
        /exact phase-one result/
      );
    });
    await t.test("unsigned publication receipt is rejected", async () => {
      const fixture = makeFixture();
      const precommit = await createFinal50Precommitment(fixture.phaseOne);
      const input = await phaseTwoInput(fixture, precommit);
      const receipt = parse(input.precommitPublicationReceiptBytes);
      delete receipt.signature;
      input.precommitPublicationReceiptBytes = canonicalBytes(receipt);
      await expectFailure(
        createFinal50Selection(input),
        /must contain exactly|signature/
      );
    });
    await t.test("forged issuance receipt is rejected", async () => {
      const fixture = makeFixture();
      const precommit = await createFinal50Precommitment(fixture.phaseOne);
      const input = await phaseTwoInput(fixture, precommit);
      const receipt = parse(input.selectionIssuanceReceiptBytes);
      receipt.signature = Buffer.alloc(64).toString("base64");
      input.selectionIssuanceReceiptBytes = canonicalBytes(receipt);
      await expectFailure(
        createFinal50Selection(input),
        /Ed25519 signature is invalid/
      );
    });
    await t.test("swapped registry key and root are rejected", async () => {
      const fixture = makeFixture();
      const precommit = await createFinal50Precommitment(fixture.phaseOne);
      const input = await phaseTwoInput(fixture, precommit);
      const replacement = generateKeyPairSync("ed25519").publicKey.export({
        format: "der",
        type: "spki"
      });
      input.registryPublicKeySpkiBytes = replacement;
      await expectFailure(
        createFinal50Selection(input),
        /externally trusted registry key fingerprint/
      );
    });
    for (const [name, receiptField] of [
      ["publication", "precommitPublicationReceiptBytes"],
      ["issuance", "selectionIssuanceReceiptBytes"]
    ]) {
      await t.test(`${name} receipt root identity mismatch is rejected`,
        async () => {
          const fixture = makeFixture();
          const precommit = await createFinal50Precommitment(fixture.phaseOne);
          const input = await phaseTwoInput(fixture, precommit);
          const receipt = parse(input[receiptField]);
          receipt.statement.registryRootIdentitySha256 =
            hash(`substituted-${name}-registry-root`);
          input[receiptField] = signedRegistryReceiptBytes(
            receipt.protocol,
            receipt.statement
          );
          await expectFailure(
            createFinal50Selection(input),
            /registryRootIdentitySha256|signed registry root identity/
          );
        });
    }
    await t.test("entropy substitution is rejected by issuance receipt", async () => {
      const fixture = makeFixture();
      const precommit = await createFinal50Precommitment(fixture.phaseOne);
      const input = await phaseTwoInput(fixture, precommit);
      const entropy = parse(input.selectionEntropyBytes);
      entropy.entropyHex = hash("substituted-entropy");
      input.selectionEntropyBytes = canonicalBytes(entropy);
      await expectFailure(
        createFinal50Selection(input),
        /must bind the exact selection entropy artifact/
      );
    });
    await t.test("entropy fields cannot be silently ignored", async () => {
      const fixture = makeFixture();
      const precommit = await createFinal50Precommitment(fixture.phaseOne);
      const input = await phaseTwoInput(fixture, precommit);
      const entropy = parse(input.selectionEntropyBytes);
      entropy.operatorNonce = "forbidden";
      input.selectionEntropyBytes = canonicalBytes(entropy);
      await expectFailure(
        createFinal50Selection(input),
        /selectionEntropy: must contain exactly/
      );
    });
  });

test("release artifact bytes and signed roots are mandatory before precommit",
  async (t) => {
    const bindings = [
      {
        bytesField: "policyBytes",
        authorizationField: "policySha256",
        mutateRelease: (release) => {
          release.policySha256 = hash("different-policy");
        }
      },
      {
        bytesField: "buildArtifactBytes",
        authorizationField: "buildArtifactSha256",
        mutateRelease: (release) => {
          release.buildArtifactSha256 = hash("different-build");
        }
      },
      {
        bytesField: "modelConfigBytes",
        authorizationField: "modelConfigSha256",
        mutateRelease: (release) => {
          release.model.configSha256 = hash("different-model-config");
        }
      },
      {
        bytesField: "compositionBytes",
        authorizationField: "compositionSha256",
        mutateRelease: (release) => {
          release.agentCompositionFingerprint =
            hash("different-composition");
        }
      },
      {
        bytesField: "toolInventoryBytes",
        authorizationField: "toolInventorySha256",
        mutateRelease: (release) => {
          release.parityProfile.toolInventorySha256 =
            hash("different-tool-inventory");
        }
      }
    ];
    for (const { bytesField, authorizationField, mutateRelease } of bindings) {
      await t.test(`rejects missing signed ${authorizationField}`, async () => {
        const fixture = makeFixture();
        rewriteReleaseAuthorization(fixture.phaseOne, (statement) => {
          delete statement[authorizationField];
        });
        await expectFailure(
          createFinal50Precommitment(fixture.phaseOne),
          /must contain exactly/
        );
      });
      await t.test(`rejects substituted ${bytesField}`, async () => {
        const fixture = makeFixture();
        fixture.phaseOne[bytesField] = bytes(`substituted-${bytesField}`);
        await expectFailure(
          createFinal50Precommitment(fixture.phaseOne),
          new RegExp(authorizationField)
        );
      });
      await t.test(`rejects release digest outside ${authorizationField}`, async () => {
        const fixture = makeFixture();
        const release = parse(fixture.phaseOne.releaseInputBytes);
        mutateRelease(release);
        fixture.phaseOne.releaseInputBytes = canonicalBytes(release);
        await expectFailure(
          createFinal50Precommitment(fixture.phaseOne),
          new RegExp(`releaseAuthorization.statement.${authorizationField}`)
        );
      });
    }
  });

test("signed release authorization rejects substitution, key swap, omission, and forgery",
  async (t) => {
    await t.test("authorization bytes are required", async () => {
      const fixture = makeFixture();
      delete fixture.phaseOne.releaseAuthorizationBytes;
      await expectFailure(
        createFinal50Precommitment(fixture.phaseOne),
        /releaseAuthorizationBytes/
      );
    });
    await t.test("a valid authorization for another campaign is rejected",
      async () => {
        const fixture = makeFixture();
        rewriteReleaseAuthorization(fixture.phaseOne, (statement) => {
          statement.campaignId = "another-campaign";
        });
        await expectFailure(
          createFinal50Precommitment(fixture.phaseOne),
          /releaseInput.campaignId/
        );
      });
    await t.test("missing registry root identity is rejected", async () => {
      const fixture = makeFixture();
      rewriteReleaseAuthorization(fixture.phaseOne, (statement) => {
        delete statement.registryRootIdentitySha256;
      });
      await expectFailure(
        createFinal50Precommitment(fixture.phaseOne),
        /registryRootIdentitySha256|must contain exactly/
      );
    });
    await t.test("unsigned registry root substitution is rejected", async () => {
      const fixture = makeFixture();
      const authorization = parse(
        fixture.phaseOne.releaseAuthorizationBytes
      );
      authorization.statement.registryRootIdentitySha256 =
        hash("substituted-registry-root");
      fixture.phaseOne.releaseAuthorizationBytes =
        canonicalBytes(authorization);
      await expectFailure(
        createFinal50Precommitment(fixture.phaseOne),
        /signature is invalid/
      );
    });
    await t.test("phase two rejects a newly authorized different root",
      async () => {
        const fixture = makeFixture();
        const precommit = await createFinal50Precommitment(fixture.phaseOne);
        const input = await phaseTwoInput(fixture, precommit);
        rewriteReleaseAuthorization(input, (statement) => {
          statement.registryRootIdentitySha256 =
            hash("different-authorized-registry-root");
        });
        await expectFailure(
          createFinal50Selection(input),
          /exact phase-one result|registryRootIdentitySha256/
        );
      });
    await t.test("authority key swap cannot replace the external pin",
      async () => {
        const fixture = makeFixture();
        const replacement = generateKeyPairSync("ed25519");
        const replacementSpki = replacement.publicKey.export({
          format: "der",
          type: "spki"
        });
        const statement = parse(
          fixture.phaseOne.releaseAuthorizationBytes
        ).statement;
        statement.authorityKeyFingerprintSha256 =
          sha256Hex(replacementSpki);
        fixture.phaseOne.releaseAuthorizationBytes =
          signReleaseAuthorization(statement, replacement.privateKey);
        fixture.phaseOne.releaseAuthorizationAuthoritySpkiBytes =
          replacementSpki;
        await expectFailure(
          createFinal50Precommitment(fixture.phaseOne),
          /externally pinned|must match trustedRelease/
        );
      });
    await t.test("signature substitution is rejected", async () => {
      const fixture = makeFixture();
      const authorization = parse(
        fixture.phaseOne.releaseAuthorizationBytes
      );
      authorization.signature = Buffer.alloc(64).toString("base64");
      fixture.phaseOne.releaseAuthorizationBytes =
        canonicalBytes(authorization);
      await expectFailure(
        createFinal50Precommitment(fixture.phaseOne),
        /signature is invalid/
      );
    });
  });

test("phase one snapshots caller bytes before asynchronous file access",
  async () => {
    const fixture = makeFixture();
    const candidateBytes =
      fixture.phaseOne.selectionArtifacts.candidateManifestBytes;
    const pending = createFinal50Precommitment(fixture.phaseOne);
    candidateBytes.fill(0);
    const result = await pending;
    assert.match(result.precommitmentSha256, /^[0-9a-f]{64}$/);
  });

test("exported selector APIs remain explicitly unattested outside the launcher",
  async () => {
    const fixture = makeFixture();
    const direct = await createUnattestedFinal50Precommitment(
      fixture.phaseOne
    );
    assert.equal(direct.protocol, FINAL50_DIRECT_API_OUTPUT_PROTOCOL);
    assert.equal(direct.kind, "precommitment");
    assert.equal(direct.releaseEvidence, "unattested-direct-api");
    assert.equal(direct.selectorPath, undefined);
    assert.equal(direct.precommitmentSha256, undefined);
    assert.match(direct.noGo, /JavaScript cannot authenticate launcher provenance/);

    const trustedShape = await createFinal50Precommitment(fixture.phaseOne);
    const phaseTwo = await phaseTwoInput(fixture, trustedShape);
    phaseTwo.precommitmentArtifactBytes =
      canonicalFinal50PrecommitmentBytes(direct);
    await expectFailure(
      createUnattestedFinal50Selection(phaseTwo),
      /precommitmentArtifact: must contain exactly/
    );

    const directory = await mkdtemp(join(tmpdir(), "final50-direct-api-"));
    try {
      const inputPath = join(directory, "input.json");
      const runnerPath = join(directory, "run-direct-api.mjs");
      const preloadPath = join(directory, "preload.mjs");
      await Promise.all([
        writeFile(
          inputPath,
          canonicalBytes(encodeDirectApiInput(fixture.phaseOne))
        ),
        writeFile(
          preloadPath,
          "globalThis.__omegaFinal50Preloaded = true;\n"
        ),
        writeFile(runnerPath, directApiRunnerSource())
      ]);
      const preloaded = spawnSync(
        process.execPath,
        [
          "--import", pathToFileURL(preloadPath).href,
          runnerPath,
          inputPath
        ],
        {
          encoding: "utf8",
          env: {
            ...withoutNodeOptions(process.env),
            OMEGA_TEST_EXPECT_PRELOAD: "1"
          }
        }
      );
      assert.equal(preloaded.status, 0, preloaded.stderr);
      const preloadedOutput = JSON.parse(preloaded.stdout);
      assert.equal(preloadedOutput.protocol, FINAL50_DIRECT_API_OUTPUT_PROTOCOL);
      assert.equal(preloadedOutput.releaseEvidence, "unattested-direct-api");
      assert.equal(
        preloadedOutput.result.selectorPath,
        "tools/final-50-selector.mjs"
      );

      const hostileBin = join(directory, "hostile-bin");
      await mkdir(hostileBin);
      const hostileGit = join(hostileBin, "git");
      await writeFile(hostileGit, "#!/bin/sh\nexit 97\n");
      await chmod(hostileGit, 0o755);
      const hostile = spawnSync(
        process.execPath,
        [runnerPath, inputPath],
        {
          encoding: "utf8",
          env: {
            ...withoutNodeOptions(process.env),
            PATH: hostileBin
          }
        }
      );
      assert.notEqual(hostile.status, 0);
      assert.match(hostile.stderr, /could not resolve required objects/);
      assert.doesNotMatch(
        hostile.stdout,
        /omega-final-50-selector-precommitment\/v1/
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

test("phase two snapshots ordinary bytes and rejects shared backing stores",
  async (t) => {
    await t.test("ordinary bytes are copied before the returned promise", async () => {
      const fixture = makeFixture();
      const precommit = await createFinal50Precommitment(fixture.phaseOne);
      const input = await phaseTwoInput(fixture, precommit);
      const entropyBytes = input.selectionEntropyBytes;
      const pending = createFinal50Selection(input);
      entropyBytes.fill(0);
      const result = await pending;
      assert.equal(result.tasks.length, 50);
    });
    await t.test("SharedArrayBuffer-backed phase-one bytes fail closed",
      async () => {
        if (typeof SharedArrayBuffer === "undefined") return;
        const fixture = makeFixture();
        const source = fixture.phaseOne.releaseInputBytes;
        const shared = new SharedArrayBuffer(source.byteLength);
        new Uint8Array(shared).set(source);
        fixture.phaseOne.releaseInputBytes = new Uint8Array(shared);
        await expectFailure(
          createFinal50Precommitment(fixture.phaseOne),
          /SharedArrayBuffer-backed input is forbidden/
        );
      });
    await t.test("a byte subclass cannot mask shared backing storage",
      async () => {
        if (typeof SharedArrayBuffer === "undefined") return;
        class MaskedSharedBytes extends Uint8Array {
          get buffer() {
            return new ArrayBuffer(super.byteLength);
          }

          get byteLength() {
            return 0;
          }
        }
        const fixture = makeFixture();
        const source = fixture.phaseOne.releaseInputBytes;
        const shared = new SharedArrayBuffer(source.byteLength);
        const disguised = new MaskedSharedBytes(shared);
        new Uint8Array(shared).set(source);
        fixture.phaseOne.releaseInputBytes = disguised;
        await expectFailure(
          createUnattestedFinal50Precommitment(fixture.phaseOne),
          /SharedArrayBuffer-backed input is forbidden/
        );
      });
  });

test("selector CLI bounds file and decoded artifact-index input", async () => {
  const fixture = makeFixture();
  const directory = await mkdtemp(join(tmpdir(), "final50-selector-limits-"));
  try {
    const authorizationPath = join(directory, "authorization.json");
    const authoritySpkiPath = join(directory, "authority.der");
    await Promise.all([
      writeFile(authorizationPath, fixture.phaseOne.releaseAuthorizationBytes),
      writeFile(
        authoritySpkiPath,
        fixture.phaseOne.releaseAuthorizationAuthoritySpkiBytes
      )
    ]);
    const commonArguments = selectorCliTrustArguments(fixture, {
      authorizationPath,
      authoritySpkiPath
    });
    const tooLargeFile = join(directory, "too-large-index.json");
    await writeFile(tooLargeFile, Buffer.alloc(33 * 1024 * 1024, 0x20));
    const tooLarge = await runTrustedSelector([
      "precommit", "--artifact-index", tooLargeFile, ...commonArguments
    ], fixture);
    assert.notEqual(tooLarge.status, 0);
    assert.match(tooLarge.stderr, /artifact index exceeds the per-file byte limit/);

    const perArtifactPath = join(directory, "per-artifact-index.json");
    const perArtifactIndex = artifactIndexValue(fixture);
    perArtifactIndex.selectionArtifacts.candidateManifestBytes =
      Buffer.alloc((2 * 1024 * 1024) + 1, 0x61).toString("base64");
    await writeFile(perArtifactPath, canonicalBytes(perArtifactIndex));
    const perArtifact = await runTrustedSelector([
      "precommit", "--artifact-index", perArtifactPath, ...commonArguments
    ], fixture);
    assert.notEqual(perArtifact.status, 0);
    assert.match(perArtifact.stderr, /decoded artifact must not exceed 2097152 bytes/);

    const aggregatePath = join(directory, "aggregate-index.json");
    const aggregateIndex = artifactIndexValue(fixture);
    const maxArtifact = Buffer.alloc(2 * 1024 * 1024, 0x61).toString("base64");
    aggregateIndex.selectionArtifacts.sourceLockBytes = Object.fromEntries(
      Array.from({ length: 9 }, (_, index) => [
        `source-${index}`,
        maxArtifact
      ])
    );
    await writeFile(aggregatePath, canonicalBytes(aggregateIndex));
    const aggregate = await runTrustedSelector([
      "precommit", "--artifact-index", aggregatePath, ...commonArguments
    ], fixture);
    assert.notEqual(aggregate.status, 0);
    assert.match(aggregate.stderr, /decoded artifact index exceeds the aggregate byte limit/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("trusted-launcher CLI preserves exact canonical cross-layer bytes",
  async () => {
    const fixture = makeFixture();
    const directory = await mkdtemp(join(tmpdir(), "final50-selector-"));
    try {
      const indexPath = join(directory, "artifacts.json");
      const authorizationPath = join(directory, "authorization.json");
      const authoritySpkiPath = join(directory, "authority.der");
      await writeFile(indexPath, canonicalFinal50ArtifactIndexBytes({
        releaseInputBytes: fixture.phaseOne.releaseInputBytes,
        policyBytes: fixture.phaseOne.policyBytes,
        buildArtifactBytes: fixture.phaseOne.buildArtifactBytes,
        modelConfigBytes: fixture.phaseOne.modelConfigBytes,
        compositionBytes: fixture.phaseOne.compositionBytes,
        toolInventoryBytes: fixture.phaseOne.toolInventoryBytes,
        selectionArtifacts: fixture.phaseOne.selectionArtifacts
      }));
      await Promise.all([
        writeFile(
          authorizationPath,
          fixture.phaseOne.releaseAuthorizationBytes
        ),
        writeFile(
          authoritySpkiPath,
          fixture.phaseOne.releaseAuthorizationAuthoritySpkiBytes
        )
      ]);
      const commonArguments = selectorCliTrustArguments(fixture, {
        authorizationPath,
        authoritySpkiPath
      });
      const precommitArguments = [
        "precommit",
        "--artifact-index", indexPath,
        ...commonArguments
      ];
      const direct = spawnSync(
        process.execPath,
        [selectorPath, ...precommitArguments],
        { encoding: "utf8", env: withoutNodeOptions(process.env) }
      );
      assert.notEqual(direct.status, 0);
      assert.match(direct.stderr, /OS supervisor must restrict/);

      const result = await runTrustedSelector(
        precommitArguments,
        fixture
      );
      const expected = await createFinal50Precommitment(fixture.phaseOne);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.equal(
        result.stdout,
        canonicalizeFinal50Json(expected)
      );
      assert.equal(
        result.stdout.endsWith("\n"),
        false,
        "precommit stdout must be exact canonical JSON with no trailing newline"
      );

      const phaseTwo = await phaseTwoInput(
        fixture,
        Buffer.from(result.stdout, "utf8")
      );
      const precommitPath = join(directory, "precommitment.json");
      const publicationPath = join(directory, "publication.json");
      const entropyPath = join(directory, "entropy.json");
      const issuancePath = join(directory, "issuance.json");
      const publicKeyPath = join(directory, "registry-public-key.der");
      await Promise.all([
        writeFile(
          precommitPath,
          phaseTwo.precommitmentArtifactBytes
        ),
        writeFile(
          publicationPath,
          phaseTwo.precommitPublicationReceiptBytes
        ),
        writeFile(entropyPath, phaseTwo.selectionEntropyBytes),
        writeFile(
          issuancePath,
          phaseTwo.selectionIssuanceReceiptBytes
        ),
        writeFile(publicKeyPath, phaseTwo.registryPublicKeySpkiBytes)
      ]);
      const selected = await runTrustedSelector([
        "select",
        "--artifact-index", indexPath,
        "--precommitment", precommitPath,
        "--precommit-publication-receipt", publicationPath,
        "--selection-entropy", entropyPath,
        "--selection-issuance-receipt", issuancePath,
        "--registry-public-key-spki", publicKeyPath,
        ...commonArguments
      ], fixture);
      const expectedSelection = await createFinal50Selection(phaseTwo);
      assert.equal(selected.status, 0, selected.stderr);
      assert.equal(
        selected.stdout,
        canonicalizeFinal50Json(expectedSelection)
      );
      assert.equal(
        selected.stdout.endsWith("\n"),
        false,
        "selection stdout must be exact canonical JSON with no trailing newline"
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

test("selector CLI rejects NODE_OPTIONS and process.execArgv", () => {
  const withNodeOptions = spawnSync(
    process.execPath,
    [selectorPath, "precommit"],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_OPTIONS: "--no-warnings"
      }
    }
  );
  assert.notEqual(withNodeOptions.status, 0);
  assert.match(withNodeOptions.stderr, /NODE_OPTIONS: must be absent/);

  const withExecArgv = spawnSync(
    process.execPath,
    ["--no-warnings", selectorPath, "precommit"],
    { encoding: "utf8", env: withoutNodeOptions(process.env) }
  );
  assert.notEqual(withExecArgv.status, 0);
  assert.match(withExecArgv.stderr, /process\.execArgv/);
});

test("receipt protocols expose canonical signing bytes for freeze validation",
  async () => {
    const fixture = makeFixture();
    const precommit = await createFinal50Precommitment(fixture.phaseOne);
    const input = await phaseTwoInput(fixture, precommit);
    for (const [receiptBytes, protocol] of [
      [
        input.precommitPublicationReceiptBytes,
        FINAL50_PRECOMMIT_RECEIPT_PROTOCOL
      ],
      [
        input.selectionIssuanceReceiptBytes,
        FINAL50_ISSUANCE_RECEIPT_PROTOCOL
      ]
    ]) {
      const receipt = parse(receiptBytes);
      assert.equal(receipt.protocol, protocol);
      assert.deepEqual(
        canonicalFinal50RegistryReceiptSigningBytes(receipt),
        canonicalBytes({
          protocol: receipt.protocol,
          statement: receipt.statement
        })
      );
    }
  });

function makeFixture({ countBySource = {}, mutateRaw } = {}) {
  const raw = rawFixture(countBySource);
  mutateRaw?.(raw);
  const built = buildFinal50CanonicalArtifacts(raw);
  const policyBytes = bytes("Final-50 policy fixture\n");
  const buildArtifactBytes = bytes("Final-50 build fixture\n");
  const modelConfigBytes = bytes("Final-50 model config fixture\n");
  const compositionBytes = bytes("Final-50 composition fixture\n");
  const toolInventoryBytes = bytes("Final-50 tool inventory fixture\n");
  const releaseInput = {
    campaignId: "alpha-2026-07-24",
    launcherSha256: trustedLauncherSha256,
    nodeSha256: executingNodeSha256,
    releaseGitCommit: trustedGit.commit,
    releaseGitTree: trustedGit.tree,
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
      model: "frozen-model",
      authRoute: "oauth",
      configSha256: sha256Hex(modelConfigBytes)
    },
    policySha256: sha256Hex(policyBytes),
    thresholds: {
      minimumHeadlinePasses: 40,
      minimumPassesPerSource: 3,
      minimumPassRatePerSurface: 0.75,
      maximumIntegrityViolations: 0
    }
  };
  const selectionArtifacts = Object.fromEntries([
    "candidateManifestBytes",
    "sourceLockSetBytes",
    "sourceLockBytes",
    "officialSourceSnapshotBytes",
    "eligibilityExtractorBytes",
    "readinessSnapshotBytes",
    "quarantineLedgerBytes",
    "priorAttemptLedgerBytes",
    "taskMaterialBytes",
    "promptBytes",
    "taskPayloadBytes",
    "evaluatorImplementationBytes"
  ].map((field) => [field, built[field]]));
  const fixture = {
    built,
    releaseInput,
    candidateManifest: parse(built.candidateManifestBytes),
    phaseOne: {
      releaseInputBytes: canonicalBytes(releaseInput),
      policyBytes,
      buildArtifactBytes,
      modelConfigBytes,
      compositionBytes,
      toolInventoryBytes,
      selectionArtifacts,
      trustedRepositoryPath: trustedGit.directory,
      releaseAuthorizationAuthoritySpkiBytes:
        releaseAuthorizationAuthoritySpkiBytes,
      trustedReleaseAuthorizationAuthorityFingerprintSha256
    }
  };
  refreshReleaseAuthorization(fixture);
  return fixture;
}

async function phaseTwoInput(
  fixture,
  precommit
) {
  const precommitmentArtifactBytes = Buffer.isBuffer(precommit)
    ? Buffer.from(precommit)
    : canonicalFinal50PrecommitmentBytes(precommit);
  const parsedPrecommit = parse(precommitmentArtifactBytes);
  const precommitPublicationReceiptBytes = signedRegistryReceiptBytes(
    FINAL50_PRECOMMIT_RECEIPT_PROTOCOL,
    {
      campaignId: fixture.releaseInput.campaignId,
      precommitmentSha256: parsedPrecommit.precommitmentSha256,
      precommitmentArtifactSha256:
        sha256Hex(precommitmentArtifactBytes),
      publishedAt: "2026-07-24T00:00:00.000Z",
      publisher: "release-security",
      registryKeyFingerprintSha256:
        trustedRegistryPublicKeyFingerprintSha256,
      registryRootIdentitySha256:
        trustedRegistryRootIdentitySha256
    }
  );
  const selectionEntropy = {
    protocol: "omega-final-50-selection-entropy/v2",
    campaignId: fixture.releaseInput.campaignId,
    precommitmentSha256: parsedPrecommit.precommitmentSha256,
    entropyHex: hash("selector-test-entropy"),
    precommitPublicationReceiptSha256:
      sha256Hex(precommitPublicationReceiptBytes),
    issuanceSequence: 1,
    issuedAt: "2026-07-24T00:00:01.000Z",
    issuer: "release-security"
  };
  const selectionEntropyBytes = canonicalBytes(selectionEntropy);
  const selectionIssuanceReceiptBytes = signedRegistryReceiptBytes(
    FINAL50_ISSUANCE_RECEIPT_PROTOCOL,
    {
      campaignId: fixture.releaseInput.campaignId,
      precommitmentSha256: parsedPrecommit.precommitmentSha256,
      precommitPublicationReceiptSha256:
        sha256Hex(precommitPublicationReceiptBytes),
      selectionEntropySha256: sha256Hex(selectionEntropyBytes),
      issuanceSequence: 1,
      consumedAt: "2026-07-24T00:00:02.000Z",
      registryKeyFingerprintSha256:
        trustedRegistryPublicKeyFingerprintSha256,
      registryRootIdentitySha256:
        trustedRegistryRootIdentitySha256
    }
  );
  return {
    ...fixture.phaseOne,
    precommitmentArtifactBytes,
    precommitPublicationReceiptBytes,
    selectionEntropyBytes,
    selectionIssuanceReceiptBytes,
    registryPublicKeySpkiBytes
  };
}

function signedRegistryReceiptBytes(protocol, statement) {
  const envelope = {
    protocol,
    statement
  };
  return canonicalBytes({
    ...envelope,
    signature: sign(
      null,
      canonicalFinal50RegistryReceiptSigningBytes({
        ...envelope,
        signature: Buffer.alloc(64).toString("base64")
      }),
      privateKey
    ).toString("base64")
  });
}

function rawFixture(countBySource) {
  const sources = FINAL50_SOURCES.map((source) => {
    const count = countBySource[source] ?? 5;
    return {
      source,
      sourceRevision: `${source}-revision`,
      officialSnapshotBytes: bytes(`official:${source}`),
      eligibilityExtractorBytes: bytes(`extractor:${source}`),
      readinessSnapshotBytes: bytes(`readiness:${source}`),
      quarantineLedgerBytes: bytes(`quarantine:${source}`),
      priorAttemptLedgerBytes: bytes(`attempts:${source}`),
      eligibleSourceTaskIds: Array.from(
        { length: count },
        (_, index) => `${source}-task-${index}`
      )
    };
  });
  const candidates = FINAL50_SOURCES.flatMap((source) =>
    Array.from(
      { length: countBySource[source] ?? 5 },
      (_, index) => rawCandidate(source, index)
    )
  );
  return { sources, candidates };
}

function rawCandidate(source, index) {
  const rule = FINAL50_SOURCE_RULES[source];
  return {
    taskId: `${source}:release:${index}`,
    sourceTaskId: `${source}-task-${index}`,
    source,
    sourceRevision: `${source}-revision`,
    jobType: rule.jobType,
    promptBytes: bytes(`prompt:${source}:${index}`),
    payloadBytes: bytes(`payload:${source}:${index}`),
    diversityKeys: diversity(source, index),
    evaluator: {
      kind: "benchmark-native",
      implementation: rule.evaluator,
      implementationBytes: bytes(`evaluator:${rule.evaluator}`),
      authority: "official-runtime",
      privateMaterialIsolated: true
    },
    benchmarkTimeoutMs: 60_000 + index
  };
}

function diversity(source, index) {
  const jobVariantSignature = `variant-${source}-${index}`;
  const values = {
    "terminal-bench-2.1": {
      jobVariantSignature,
      categoryTagSignature: `category-${index % 4}`
    },
    "swe-bench-verified": {
      jobVariantSignature,
      repository: `repo-${index}`
    },
    bfcl: {
      jobVariantSignature,
      category: ["parallel", "simple", "java", "python", "rest", "live"][index]
    },
    tau2: {
      jobVariantSignature,
      evaluationActionSignature: `action-${index}`
    },
    webarena: {
      jobVariantSignature,
      site: ["shop", "shop", "forum", "forum", "wiki", "admin"][index]
    },
    gaia: {
      jobVariantSignature,
      level: [1, 2, 3, 1, 2, 3][index],
      fileBacked: index < 2
    },
    "coding-bench": {
      jobVariantSignature,
      dataset: [
        "humaneval+",
        "humaneval+",
        "mbpp+",
        "bigcodebench",
        "bigcodebench",
        "mbpp+"
      ][index]
    },
    spider2: { jobVariantSignature, database: `database-${index}` },
    assistantbench: {
      jobVariantSignature,
      difficulty: index % 2 === 0 ? "easy" : "hard"
    },
    toolathlon: {
      jobVariantSignature,
      taskName: `tool-task-${index}`,
      toolSetSignature: `tool-set-${index % 3}`
    }
  };
  return values[source];
}

function mutateCandidate(fixture, operation) {
  const manifest = parse(
    fixture.phaseOne.selectionArtifacts.candidateManifestBytes
  );
  operation(manifest.candidates[0], manifest);
  fixture.phaseOne.selectionArtifacts.candidateManifestBytes =
    canonicalBytes(manifest);
}

function addLockMaterial(fixture) {
  const source = FINAL50_SOURCES[0];
  const artifacts = fixture.phaseOne.selectionArtifacts;
  const lock = parse(artifacts.sourceLockBytes[source]);
  lock.eligibleTaskMaterialSha256.push(hash("sixth-material"));
  lock.eligibleTaskMaterialSha256.sort();
  artifacts.sourceLockBytes[source] = canonicalBytes(lock);
  const set = parse(artifacts.sourceLockSetBytes);
  set.sources[0].sourceLockSha256 =
    sha256Hex(artifacts.sourceLockBytes[source]);
  artifacts.sourceLockSetBytes = canonicalBytes(set);
  refreshReleaseAuthorization(fixture);
}

async function createTrustedGitFixture({
  directory,
  selectorBytes,
  validatorBytes
}) {
  const selector = selectorBytes ?? await readFile(selectorPath);
  const validator = validatorBytes ?? await readFile(validatorPath);
  await Promise.all([
    mkdir(dirname(join(directory, "tools/final-50-selector.mjs")), {
      recursive: true
    }),
    mkdir(dirname(join(directory,
      "tools/final-50-release-gate/final50-validator.mjs")), {
      recursive: true
    })
  ]);
  await Promise.all([
    writeFile(join(directory, "tools/final-50-selector.mjs"), selector),
    writeFile(join(
      directory,
      "tools/final-50-release-gate/final50-validator.mjs"
    ), validator)
  ]);
  git(directory, ["init", "--quiet"]);
  git(directory, [
    "add",
    "--",
    "tools/final-50-selector.mjs",
    "tools/final-50-release-gate/final50-validator.mjs"
  ]);
  git(directory, ["commit", "--quiet", "-m", "trusted selector fixture"]);
  return {
    directory,
    commit: git(directory, ["rev-parse", "HEAD"]).trim(),
    tree: git(directory, ["rev-parse", "HEAD^{tree}"]).trim()
  };
}

async function addTrustedGitCommit(directory) {
  await writeFile(join(directory, "release-marker.txt"), "second tree\n");
  git(directory, ["add", "--", "release-marker.txt"]);
  git(directory, ["commit", "--quiet", "-m", "second tree"]);
  return {
    commit: git(directory, ["rev-parse", "HEAD"]).trim(),
    tree: git(directory, ["rev-parse", "HEAD^{tree}"]).trim()
  };
}

function git(directory, arguments_) {
  const result = spawnSync("git", ["-C", directory, ...arguments_], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_EMAIL: "release-security@example.invalid",
      GIT_AUTHOR_NAME: "Release Security",
      GIT_COMMITTER_EMAIL: "release-security@example.invalid",
      GIT_COMMITTER_NAME: "Release Security"
    }
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function bindFixtureToGit(fixture, trusted, options = {}) {
  const release = parse(fixture.phaseOne.releaseInputBytes);
  release.releaseGitCommit = trusted.commit;
  release.releaseGitTree = trusted.tree;
  fixture.phaseOne.releaseInputBytes = canonicalBytes(release);
  fixture.releaseInput = release;
  fixture.phaseOne.trustedRepositoryPath = trusted.directory;
  refreshReleaseAuthorization(fixture, options);
}

function refreshReleaseAuthorization(fixture, options = {}) {
  const phaseOne = fixture.phaseOne;
  const release = parse(phaseOne.releaseInputBytes);
  const selectorSha256 =
    options.selectorSha256
      ?? fixture.authorizedSelectorSha256
      ?? trustedSelectorSha256;
  fixture.authorizedSelectorSha256 = selectorSha256;
  const statement = {
    campaignId: release.campaignId,
    launcherSha256: release.launcherSha256,
    nodeSha256: release.nodeSha256,
    releaseGitCommit: release.releaseGitCommit,
    releaseGitTree: release.releaseGitTree,
    selectorSha256,
    sourceLockSetSha256:
      sha256Hex(phaseOne.selectionArtifacts.sourceLockSetBytes),
    registryPublicKeyFingerprintSha256:
      trustedRegistryPublicKeyFingerprintSha256,
    registryRootIdentitySha256:
      trustedRegistryRootIdentitySha256,
    policySha256: sha256Hex(phaseOne.policyBytes),
    buildArtifactSha256: sha256Hex(phaseOne.buildArtifactBytes),
    modelConfigSha256: sha256Hex(phaseOne.modelConfigBytes),
    compositionSha256: sha256Hex(phaseOne.compositionBytes),
    toolInventorySha256: sha256Hex(phaseOne.toolInventoryBytes),
    authorityKeyFingerprintSha256:
      trustedReleaseAuthorizationAuthorityFingerprintSha256,
    authorizedAt: "2026-07-24T00:00:00.000Z"
  };
  phaseOne.releaseAuthorizationBytes =
    signReleaseAuthorization(statement);
}

function rewriteReleaseAuthorization(input, mutate) {
  const authorization = parse(input.releaseAuthorizationBytes);
  mutate(authorization.statement);
  input.releaseAuthorizationBytes =
    signReleaseAuthorization(authorization.statement);
}

function signReleaseAuthorization(
  statement,
  privateKey = releaseAuthorityPrivateKey
) {
  const envelope = {
    protocol: "omega-final-50-release-authorization/v1",
    statement: structuredClone(statement)
  };
  return canonicalBytes({
    ...envelope,
    signature: sign(
      null,
      canonicalBytes(envelope),
      privateKey
    ).toString("base64")
  });
}

function selectorCliTrustArguments(fixture, {
  authorizationPath,
  authoritySpkiPath
}) {
  const statement = parse(
    fixture.phaseOne.releaseAuthorizationBytes
  ).statement;
  return [
    "--trusted-launcher-sha256", statement.launcherSha256,
    "--trusted-node-sha256", statement.nodeSha256,
    "--trusted-repository-path",
    fixture.phaseOne.trustedRepositoryPath,
    "--trusted-release-git-commit", statement.releaseGitCommit,
    "--trusted-release-git-tree", statement.releaseGitTree,
    "--trusted-selector-sha256", statement.selectorSha256,
    "--release-authorization", authorizationPath,
    "--release-authorization-authority-spki", authoritySpkiPath,
    "--trusted-release-authorization-authority-fingerprint-sha256",
    fixture.phaseOne
      .trustedReleaseAuthorizationAuthorityFingerprintSha256,
    "--trusted-launcher-attestation-fd", "3"
  ];
}

function artifactIndexValue(fixture) {
  return parse(canonicalFinal50ArtifactIndexBytes({
    releaseInputBytes: fixture.phaseOne.releaseInputBytes,
    policyBytes: fixture.phaseOne.policyBytes,
    buildArtifactBytes: fixture.phaseOne.buildArtifactBytes,
    modelConfigBytes: fixture.phaseOne.modelConfigBytes,
    compositionBytes: fixture.phaseOne.compositionBytes,
    toolInventoryBytes: fixture.phaseOne.toolInventoryBytes,
    selectionArtifacts: fixture.phaseOne.selectionArtifacts
  }));
}

function encodeDirectApiInput(value) {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return { __omegaFinal50BytesBase64: Buffer.from(value).toString("base64") };
  }
  if (Array.isArray(value)) return value.map(encodeDirectApiInput);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      encodeDirectApiInput(item)
    ]));
  }
  return value;
}

function directApiRunnerSource() {
  return [
    "import { readFile } from 'node:fs/promises';",
    `import { createFinal50Precommitment } from ${JSON.stringify(
      pathToFileURL(selectorPath).href
    )};`,
    "function revive(value) {",
    "  if (Array.isArray(value)) return value.map(revive);",
    "  if (value !== null && typeof value === 'object') {",
    "    if (Object.keys(value).length === 1",
    "      && typeof value.__omegaFinal50BytesBase64 === 'string') {",
    "      return Buffer.from(value.__omegaFinal50BytesBase64, 'base64');",
    "    }",
    "    return Object.fromEntries(Object.entries(value).map(([key, item]) => [",
    "      key, revive(item)",
    "    ]));",
    "  }",
    "  return value;",
    "}",
    "try {",
    "  if (process.env.OMEGA_TEST_EXPECT_PRELOAD === '1'",
    "    && globalThis.__omegaFinal50Preloaded !== true) {",
    "    throw new Error('expected preload did not execute');",
    "  }",
    "  const input = revive(JSON.parse(await readFile(process.argv[2], 'utf8')));",
    "  const output = await createFinal50Precommitment(input);",
    "  process.stdout.write(JSON.stringify(output));",
    "} catch (error) {",
    "  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\\n`);",
    "  process.exitCode = 1;",
    "}"
  ].join("\n");
}

async function runTrustedSelector(arguments_, fixture) {
  const childArgv = [selectorPath, ...arguments_];
  const child = spawn(process.execPath, childArgv, {
    env: {
      ...withoutNodeOptions(process.env),
      OMEGA_FINAL50_TRUSTED_LAUNCHER_ATTESTATION_FD: "3"
    },
    stdio: ["ignore", "pipe", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const statement = parse(
    fixture.phaseOne.releaseAuthorizationBytes
  ).statement;
  child.stdio[3].end(canonicalBytes({
    protocol: "omega-final-50-trusted-launcher-attestation/v1",
    nonceHex: hash(`selector-test-capability-${child.pid}`),
    authorizationSha256:
      sha256Hex(fixture.phaseOne.releaseAuthorizationBytes),
    launcherSha256: statement.launcherSha256,
    nodeSha256: statement.nodeSha256,
    releaseGitCommit: statement.releaseGitCommit,
    releaseGitTree: statement.releaseGitTree,
    selectorSha256: statement.selectorSha256,
    parentPid: process.pid,
    childPid: child.pid,
    childArgvSha256:
      deriveFinal50TrustedLauncherChildArgvSha256(childArgv)
  }));
  const status = await new Promise((resolveClose, rejectClose) => {
    child.once("error", rejectClose);
    child.once("close", resolveClose);
  });
  return { status, stdout, stderr };
}

function withoutNodeOptions(environment) {
  const result = { ...environment };
  delete result.NODE_OPTIONS;
  delete result.OMEGA_FINAL50_TRUSTED_LAUNCHER_ATTESTATION_FD;
  return result;
}

function dependencyBundleBytes({ selectorBytes, validatorBytes }) {
  return canonicalBytes({
    protocol: "omega-final-50-selector-dependency-bundle/v1",
    files: [
      {
        path:
          "tools/final-50-release-gate/final50-validator.mjs",
        sha256: sha256Hex(validatorBytes),
        bytesBase64: Buffer.from(validatorBytes).toString("base64")
      },
      {
        path: "tools/final-50-selector.mjs",
        sha256: sha256Hex(selectorBytes),
        bytesBase64: Buffer.from(selectorBytes).toString("base64")
      }
    ]
  });
}

function parse(value) {
  return JSON.parse(Buffer.from(value).toString("utf8"));
}

async function expectFailure(promise, expected) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof Final50SelectorError, String(error));
    assert.match(error.message, expected);
    return true;
  });
}
