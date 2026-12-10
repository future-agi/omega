import assert from "node:assert/strict";
import {
  createPublicKey,
  generateKeyPairSync,
  verify as verifySignature
} from "node:crypto";
import {
  cp,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  symlink
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  canonicalizeFinal50Json,
  deriveFinal50Precommitment,
  sha256Hex
} from "./final-50-release-gate/final50-validator.mjs";
import {
  createFinal50Registry,
  Final50RegistryError,
  issueFinal50SelectionEntropy,
  publishFinal50Precommitment
} from "./final-50-registry.mjs";
import {
  FINAL50_ISSUANCE_RECEIPT_PROTOCOL,
  FINAL50_PRECOMMIT_RECEIPT_PROTOCOL,
  FINAL50_SELECTION_ENTROPY_PROTOCOL,
  canonicalFinal50SelectorDependencyBundleBytes
} from "./final-50-selector.mjs";

const CLOCK_BASE = Date.parse("2026-07-24T00:00:00.000Z");
const bytes = (value) => Buffer.from(value, "utf8");
const canonicalBytes = (value) =>
  bytes(canonicalizeFinal50Json(value));
const hash = (value) => sha256Hex(bytes(value));

test("registry generates, persists, and signs one campaign-global issuance",
  async () => {
    const fixture = await makeRegistryFixture();
    try {
      assert.equal(Object.isFrozen(fixture.registry), true);
      assert.match(
        fixture.registry.registryRootIdentitySha256,
        /^[0-9a-f]{64}$/
      );
      assert.equal(
        parse(fixture.precommitmentArtifactBytes)
          .registryRootIdentitySha256,
        fixture.registry.registryRootIdentitySha256
      );
      const publication = await publish(fixture);
      const issued = await issue(fixture, publication);
      assert.deepEqual(
        Object.keys(issued).sort(),
        [
          "selectionEntropyBytes",
          "selectionIssuanceReceiptBytes"
        ]
      );
      assertSignedReceipt(
        publication,
        FINAL50_PRECOMMIT_RECEIPT_PROTOCOL,
        fixture.publicKeyBytes
      );
      assertSignedReceipt(
        issued.selectionIssuanceReceiptBytes,
        FINAL50_ISSUANCE_RECEIPT_PROTOCOL,
        fixture.publicKeyBytes
      );

      const entropy = parse(issued.selectionEntropyBytes);
      const issuance = parse(issued.selectionIssuanceReceiptBytes);
      const publicationReceipt = parse(publication);
      assert.equal(
        entropy.protocol,
        FINAL50_SELECTION_ENTROPY_PROTOCOL
      );
      assert.equal(entropy.campaignId, fixture.campaignId);
      assert.equal(
        entropy.precommitmentSha256,
        fixture.precommitmentSha256
      );
      assert.match(entropy.entropyHex, /^[0-9a-f]{64}$/);
      assert.notEqual(entropy.entropyHex, "0".repeat(64));
      assert.equal(entropy.issuer, "release-security");
      assertCanonicalTimestamp(publicationReceipt.statement.publishedAt);
      assertCanonicalTimestamp(entropy.issuedAt);
      assertCanonicalTimestamp(issuance.statement.consumedAt);
      assert.ok(
        Date.parse(publicationReceipt.statement.publishedAt)
          <= Date.parse(entropy.issuedAt)
      );
      assert.ok(
        Date.parse(entropy.issuedAt)
          <= Date.parse(issuance.statement.consumedAt)
      );
      assert.equal(
        publicationReceipt.statement.registryRootIdentitySha256,
        fixture.registry.registryRootIdentitySha256
      );
      assert.equal(
        issuance.statement.registryRootIdentitySha256,
        fixture.registry.registryRootIdentitySha256
      );
      assert.ok(
        canonicalBytes(entropy).equals(issued.selectionEntropyBytes)
      );
      assert.equal(
        issuance.statement.precommitPublicationReceiptSha256,
        sha256Hex(publication)
      );
      assert.equal(
        issuance.statement.selectionEntropySha256,
        sha256Hex(issued.selectionEntropyBytes)
      );
      assert.equal(issuance.statement.issuanceSequence, 1);

      const storedFiles = await readdir(fixture.directory);
      assert.equal(storedFiles.length, 3);
      const issuanceFile = storedFiles.find((name) =>
        name.startsWith("issuance-"));
      assert.ok(issuanceFile);
      const storedIssuance = parse(await readFile(
        join(fixture.directory, issuanceFile)
      ));
      assert.equal(
        storedIssuance.selectionEntropyBase64,
        issued.selectionEntropyBytes.toString("base64")
      );
      assert.equal(
        storedIssuance.selectionIssuanceReceiptBase64,
        issued.selectionIssuanceReceiptBytes.toString("base64")
      );
      assert.equal(
        storedIssuance.registryRootIdentitySha256,
        fixture.registry.registryRootIdentitySha256
      );
      const claimCopies = await readParentClaimCopies(fixture);
      assert.equal(claimCopies.length, 2);
      for (const claim of claimCopies) {
        const rootFile = storedFiles.find((name) =>
          name.startsWith(
            claim.state.protocol.includes("publication")
              ? "publication-"
              : "issuance-"
          ));
        assert.ok(rootFile);
        assert.ok(
          claim.bytes.equals(await readFile(join(fixture.directory, rootFile)))
        );
      }

      await expectRegistryFailure(
        issue(fixture, publication),
        /campaign selection entropy is already consumed/
      );
    } finally {
      await cleanup(fixture);
    }
  });

test("caller cannot choose entropy or switch registry roots per operation",
  async () => {
    const fixture = await makeRegistryFixture();
    try {
      const publication = await publish(fixture);
      await expectRegistryFailure(
        fixture.registry.issueFinal50SelectionEntropy({
          ...issueInput(fixture, publication),
          selectionEntropyBytes: canonicalBytes({
            entropyHex: "a".repeat(64)
          })
        }),
        /must contain exactly/
      );
      await expectRegistryFailure(
        fixture.registry.issueFinal50SelectionEntropy({
          ...issueInput(fixture, publication),
          registryDirectory: join(fixture.directory, "alternate")
        }),
        /must contain exactly/
      );

      const issued = await issueFinal50SelectionEntropy(
        fixture.registry,
        issueInput(fixture, publication)
      );
      assert.match(
        parse(issued.selectionEntropyBytes).entropyHex,
        /^[0-9a-f]{64}$/
      );
    } finally {
      await cleanup(fixture);
    }
  });

test("same signing key cannot reuse a precommitment in another root",
  async () => {
    const base = await mkdtemp(join(tmpdir(), "final50-two-roots-"));
    const firstDirectory = join(base, "first");
    const secondDirectory = join(base, "second");
    const keys = keyMaterial();
    try {
      const first = await initializeRegistry(firstDirectory, keys);
      const second = await initializeRegistry(secondDirectory, keys);
      assert.notEqual(
        first.registryRootIdentitySha256,
        second.registryRootIdentitySha256
      );
      const artifact = makePrecommitmentArtifact({
        campaignId: "alpha-same-key-two-roots",
        fingerprint: keys.fingerprint,
        registryRootIdentitySha256: first.registryRootIdentitySha256,
        variant: "same-key-two-roots"
      });
      const publication = await first.publishFinal50Precommitment({
        precommitmentArtifactBytes: artifact.bytes,
        publisher: "release-security"
      });
      assertSignedReceipt(
        publication,
        FINAL50_PRECOMMIT_RECEIPT_PROTOCOL,
        keys.publicKeyBytes
      );
      await expectRegistryFailure(
        second.publishFinal50Precommitment({
          precommitmentArtifactBytes: artifact.bytes,
          publisher: "release-security"
        }),
        /registryRootIdentitySha256.*initialized registry-root identity/s
      );
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

test("registry generates timestamps and rejects caller-supplied chronology",
  async (t) => {
    let now = CLOCK_BASE;
    t.mock.method(Date, "now", () => now++);
    const fixture = await makeRegistryFixture();
    try {
      await expectRegistryFailure(
        fixture.registry.publishFinal50Precommitment({
          ...publicationInput(fixture),
          publishedAt: new Date(CLOCK_BASE).toISOString()
        }),
        /must contain exactly: precommitmentArtifactBytes, publisher/
      );
      const publication = await publish(fixture);
      await expectRegistryFailure(
        fixture.registry.issueFinal50SelectionEntropy({
          ...issueInput(fixture, publication),
          issuedAt: new Date(CLOCK_BASE + 1).toISOString(),
          consumedAt: new Date(CLOCK_BASE + 2).toISOString()
        }),
        /must contain exactly.*issuer.*precommitPublicationReceiptBytes/s
      );
      const issued = await issue(fixture, publication);
      assert.equal(
        parse(publication).statement.publishedAt,
        new Date(CLOCK_BASE).toISOString()
      );
      assert.equal(
        parse(issued.selectionEntropyBytes).issuedAt,
        new Date(CLOCK_BASE + 1).toISOString()
      );
      assert.equal(
        parse(issued.selectionIssuanceReceiptBytes).statement.consumedAt,
        new Date(CLOCK_BASE + 2).toISOString()
      );
    } finally {
      await cleanup(fixture);
    }
  });

test("clock rollback fails closed and permanently consumes the claim",
  async (t) => {
    await t.test("rollback against publication receipt", async (context) => {
      let now = CLOCK_BASE;
      context.mock.method(Date, "now", () => now);
      const fixture = await makeRegistryFixture();
      try {
        const publication = await publish(fixture);
        now = CLOCK_BASE - 1;
        await expectRegistryFailure(
          issue(fixture, publication),
          /issuedAt: registry clock moved backward/
        );
        const restarted = await initializeRegistry(
          fixture.directory,
          fixture
        );
        await expectRegistryFailure(
          restarted.issueFinal50SelectionEntropy(
            issueInput(fixture, publication)
          ),
          /campaign claim\/state is incomplete; the operation remains consumed/
        );
      } finally {
        await cleanup(fixture);
      }
    });

    await t.test("rollback against issued timestamp", async (context) => {
      const times = [
        CLOCK_BASE,
        CLOCK_BASE + 2,
        CLOCK_BASE + 1
      ];
      context.mock.method(Date, "now", () => times.shift());
      const fixture = await makeRegistryFixture();
      try {
        const publication = await publish(fixture);
        await expectRegistryFailure(
          issue(fixture, publication),
          /consumedAt: registry clock moved backward/
        );
        const restarted = await initializeRegistry(
          fixture.directory,
          fixture
        );
        await expectRegistryFailure(
          restarted.issueFinal50SelectionEntropy(
            issueInput(fixture, publication)
          ),
          /campaign claim\/state is incomplete; the operation remains consumed/
        );
      } finally {
        await cleanup(fixture);
      }
    });
  });

test("registry recomputes the complete canonical precommitment claim",
  async () => {
    const fixture = await makeRegistryFixture();
    try {
      const canonicalClaim = parse(fixture.precommitmentArtifactBytes);
      assert.deepEqual(
        Object.keys(canonicalClaim).sort(),
        [
          "candidateManifestSha256",
          "entropyTrustBoundary",
          "precommitmentSha256",
          "protocol",
          "registryPublicKeyFingerprintSha256",
          "registryRootIdentitySha256",
          "releaseAuthorizationAuthorityFingerprintSha256",
          "releaseAuthorizationSha256",
          "releaseInput",
          "selectorDependencyClosure",
          "selectorPath",
          "selectorSha256",
          "sourceLockSetSha256"
        ].sort()
      );
      assert.deepEqual(
        Object.keys(canonicalClaim.releaseInput).sort(),
        [
          "agentCompositionFingerprint",
          "buildArtifactSha256",
          "campaignId",
          "launcherSha256",
          "model",
          "nodeSha256",
          "parityProfile",
          "policySha256",
          "releaseGitCommit",
          "releaseGitTree",
          "thresholds"
        ].sort()
      );

      const staleClaim = parse(fixture.precommitmentArtifactBytes);
      staleClaim.candidateManifestSha256 = hash(
        "substituted-candidate-manifest"
      );
      await expectRegistryFailure(
        fixture.registry.publishFinal50Precommitment({
          ...publicationInput(fixture),
          precommitmentArtifactBytes: canonicalBytes(staleClaim)
        }),
        /does not recompute from the complete canonical release claim/
      );

      for (const [scope, field] of [
        ["releaseInput", "launcherSha256"],
        ["releaseInput", "nodeSha256"],
        [null, "releaseAuthorizationSha256"],
        [null, "releaseAuthorizationAuthorityFingerprintSha256"]
      ]) {
        const substituted = parse(fixture.precommitmentArtifactBytes);
        const target = scope === null ? substituted : substituted[scope];
        target[field] = hash(`substituted-${field}`);
        await expectRegistryFailure(
          fixture.registry.publishFinal50Precommitment({
            ...publicationInput(fixture),
            precommitmentArtifactBytes: canonicalBytes(substituted)
          }),
          /does not recompute from the complete canonical release claim/
        );
      }

      const invalidClosure = parse(fixture.precommitmentArtifactBytes);
      invalidClosure.selectorDependencyClosure.files[0].bytesBase64 =
        bytes("substituted-validator").toString("base64");
      await expectRegistryFailure(
        fixture.registry.publishFinal50Precommitment({
          ...publicationInput(fixture),
          precommitmentArtifactBytes: canonicalBytes(invalidClosure)
        }),
        /must bind the embedded dependency bytes|exact canonical selector dependency closure/
      );

      const publication = await publish(fixture);
      assertSignedReceipt(
        publication,
        FINAL50_PRECOMMIT_RECEIPT_PROTOCOL,
        fixture.publicKeyBytes
      );
    } finally {
      await cleanup(fixture);
    }
  });

test("registry root identity rejects symlink and inode substitution",
  async (t) => {
    await t.test("symlink root", async () => {
      const base = await mkdtemp(join(tmpdir(), "final50-root-"));
      const actual = join(base, "actual");
      const linked = join(base, "linked");
      const keys = keyMaterial();
      try {
        await mkdir(actual);
        await symlink(actual, linked, "dir");
        await expectRegistryFailure(
          initializeRegistry(linked, keys),
          /symbolic-link registry roots are forbidden/
        );
      } finally {
        await rm(base, { recursive: true, force: true });
      }
    });

    await t.test("live handle path replacement", async () => {
      const fixture = await makeRegistryFixture();
      const moved = `${fixture.directory}-moved`;
      try {
        await rename(fixture.directory, moved);
        await mkdir(fixture.directory);
        await expectRegistryFailure(
          fixture.registry.publishFinal50Precommitment(
            publicationInput(fixture)
          ),
          /replaced inode|persisted registry-root identity/
        );
        await expectRegistryFailure(
          initializeRegistry(fixture.directory, fixture),
          /does not match the current registry-root identity/
        );
      } finally {
        await cleanup(fixture);
      }
    });

    await t.test("copied identity on a replacement inode", async () => {
      const fixture = await makeRegistryFixture();
      const moved = `${fixture.directory}-moved`;
      try {
        await rename(fixture.directory, moved);
        await cp(moved, fixture.directory, { recursive: true });
        await expectRegistryFailure(
          fixture.registry.publishFinal50Precommitment(
            publicationInput(fixture)
          ),
          /replaced inode/
        );
        await expectRegistryFailure(
          initializeRegistry(fixture.directory, fixture),
          /does not match the current registry-root identity/
        );
      } finally {
        await cleanup(fixture);
      }
    });
  });

test("one campaign cannot publish a second precommitment",
  async () => {
    const fixture = await makeRegistryFixture();
    try {
      await publish(fixture);
      const secondRegistry = await initializeRegistry(
        fixture.directory,
        fixture
      );
      const secondArtifact = makePrecommitmentArtifact({
        campaignId: fixture.campaignId,
        fingerprint: fixture.fingerprint,
        registryRootIdentitySha256:
          fixture.registry.registryRootIdentitySha256,
        variant: "second-precommitment"
      });
      await expectRegistryFailure(
        publishFinal50Precommitment(secondRegistry, {
          precommitmentArtifactBytes: secondArtifact.bytes,
          publisher: "release-security"
        }),
        /campaign already has a published precommitment/
      );
    } finally {
      await cleanup(fixture);
    }
  });

test("restarted handles share campaign-global publication and issuance",
  async () => {
    const fixture = await makeRegistryFixture();
    try {
      const publicationPeer = await initializeRegistry(
        fixture.directory,
        fixture
      );
      const publications = await Promise.allSettled([
        publish(fixture),
        publicationPeer.publishFinal50Precommitment(
          publicationInput(fixture)
        )
      ]);
      assert.equal(
        publications.filter(({ status }) => status === "fulfilled").length,
        1
      );
      assert.equal(
        publications.filter(({ status }) => status === "rejected").length,
        1
      );
      const publication = publications.find(
        ({ status }) => status === "fulfilled"
      ).value;

      const issuancePeerOne = await initializeRegistry(
        fixture.directory,
        fixture
      );
      const issuancePeerTwo = await initializeRegistry(
        fixture.directory,
        fixture
      );
      const issuances = await Promise.allSettled([
        issuancePeerOne.issueFinal50SelectionEntropy(
          issueInput(fixture, publication)
        ),
        issuancePeerTwo.issueFinal50SelectionEntropy(
          issueInput(fixture, publication)
        )
      ]);
      assert.equal(
        issuances.filter(({ status }) => status === "fulfilled").length,
        1
      );
      assert.equal(
        issuances.filter(({ status }) => status === "rejected").length,
        1
      );
      const issued = issuances.find(
        ({ status }) => status === "fulfilled"
      ).value;
      assertSignedReceipt(
        issued.selectionIssuanceReceiptBytes,
        FINAL50_ISSUANCE_RECEIPT_PROTOCOL,
        fixture.publicKeyBytes
      );
      const restarted = await initializeRegistry(
        fixture.directory,
        fixture
      );
      await expectRegistryFailure(
        restarted.issueFinal50SelectionEntropy(
          issueInput(fixture, publication)
        ),
        /campaign selection entropy is already consumed/
      );
    } finally {
      await cleanup(fixture);
    }
  });

test("parent claims keep deleted root state consumed after restart",
  async (t) => {
    // Removing both copies is storage compromise, not a supported recovery
    // operation. These cases remove exactly one independently durable copy.
    await t.test("deleted publication state", async () => {
      const fixture = await makeRegistryFixture();
      try {
        await publish(fixture);
        await removeRootCampaignState(fixture, "publication-");
        const restarted = await initializeRegistry(
          fixture.directory,
          fixture
        );
        await expectRegistryFailure(
          restarted.publishFinal50Precommitment(publicationInput(fixture)),
          /campaign claim\/state is incomplete; the operation remains consumed/
        );
      } finally {
        await cleanup(fixture);
      }
    });

    await t.test("deleted issuance state", async () => {
      const fixture = await makeRegistryFixture();
      try {
        const publication = await publish(fixture);
        await issue(fixture, publication);
        await removeRootCampaignState(fixture, "issuance-");
        const restarted = await initializeRegistry(
          fixture.directory,
          fixture
        );
        await expectRegistryFailure(
          restarted.issueFinal50SelectionEntropy(
            issueInput(fixture, publication)
          ),
          /campaign claim\/state is incomplete; the operation remains consumed/
        );
      } finally {
        await cleanup(fixture);
      }
    });
  });

test("registry rejects forged receipts and swapped signing identities",
  async (t) => {
    await t.test("forged publication receipt", async () => {
      const fixture = await makeRegistryFixture();
      try {
        const publication = await publish(fixture);
        const forged = parse(publication);
        forged.signature = Buffer.alloc(64).toString("base64");
        await expectRegistryFailure(
          issue(fixture, canonicalBytes(forged)),
          /signature is invalid/
        );
      } finally {
        await cleanup(fixture);
      }
    });

    await t.test("private and public key swap", async () => {
      const location = await makeRegistryLocation();
      const first = keyMaterial();
      const second = keyMaterial();
      try {
        await expectRegistryFailure(
          createFinal50Registry({
            registryDirectory: location.directory,
            registryPrivateKeyPkcs8Bytes: first.privateKeyBytes,
            registryPublicKeySpkiBytes: second.publicKeyBytes,
            trustedRegistryPublicKeyFingerprintSha256:
              second.fingerprint
          }),
          /signing keys are required/
        );
      } finally {
        await rm(location.base, { recursive: true, force: true });
      }
    });

    await t.test("alternate registry identity", async () => {
      const fixture = await makeRegistryFixture();
      try {
        const replacement = keyMaterial();
        await expectRegistryFailure(
          initializeRegistry(fixture.directory, replacement),
          /signature is invalid|initialized registry signing key/
        );
      } finally {
        await cleanup(fixture);
      }
    });
  });

test("registry snapshots inputs before I/O and rejects shared buffers",
  async (t) => {
    await t.test("publication mutation after invocation", async () => {
      const fixture = await makeRegistryFixture();
      try {
        const artifact = Buffer.from(
          fixture.precommitmentArtifactBytes
        );
        const pending = fixture.registry.publishFinal50Precommitment({
          precommitmentArtifactBytes: artifact,
          publisher: "release-security"
        });
        artifact.fill(0);
        const publication = await pending;
        assertSignedReceipt(
          publication,
          FINAL50_PRECOMMIT_RECEIPT_PROTOCOL,
          fixture.publicKeyBytes
        );
      } finally {
        await cleanup(fixture);
      }
    });

    await t.test("issuance mutation after invocation", async () => {
      const fixture = await makeRegistryFixture();
      try {
        const publication = await publish(fixture);
        const artifact = Buffer.from(
          fixture.precommitmentArtifactBytes
        );
        const publicationCopy = Buffer.from(publication);
        const pending = fixture.registry.issueFinal50SelectionEntropy({
          ...issueInput(fixture, publicationCopy),
          precommitmentArtifactBytes: artifact
        });
        artifact.fill(0);
        publicationCopy.fill(0);
        const issued = await pending;
        assertSignedReceipt(
          issued.selectionIssuanceReceiptBytes,
          FINAL50_ISSUANCE_RECEIPT_PROTOCOL,
          fixture.publicKeyBytes
        );
      } finally {
        await cleanup(fixture);
      }
    });

    await t.test("initialization mutation after invocation", async () => {
      const location = await makeRegistryLocation();
      const keys = keyMaterial();
      const privateKeyBytes = Buffer.from(keys.privateKeyBytes);
      const publicKeyBytes = Buffer.from(keys.publicKeyBytes);
      try {
        const pending = createFinal50Registry({
          registryDirectory: location.directory,
          registryPrivateKeyPkcs8Bytes: privateKeyBytes,
          registryPublicKeySpkiBytes: publicKeyBytes,
          trustedRegistryPublicKeyFingerprintSha256: keys.fingerprint
        });
        privateKeyBytes.fill(0);
        publicKeyBytes.fill(0);
        const registry = await pending;
        const artifact = makePrecommitmentArtifact({
          campaignId: "alpha-init-mutation",
          fingerprint: keys.fingerprint,
          registryRootIdentitySha256:
            registry.registryRootIdentitySha256,
          variant: "init-mutation"
        });
        const publication = await registry.publishFinal50Precommitment({
          precommitmentArtifactBytes: artifact.bytes,
          publisher: "release-security"
        });
        assertSignedReceipt(
          publication,
          FINAL50_PRECOMMIT_RECEIPT_PROTOCOL,
          keys.publicKeyBytes
        );
      } finally {
        await rm(location.base, { recursive: true, force: true });
      }
    });

    await t.test("SharedArrayBuffer operation input", async () => {
      if (typeof SharedArrayBuffer === "undefined") return;
      const fixture = await makeRegistryFixture();
      try {
        const shared = sharedCopy(
          fixture.precommitmentArtifactBytes
        );
        await expectRegistryFailure(
          fixture.registry.publishFinal50Precommitment({
            precommitmentArtifactBytes: shared,
            publisher: "release-security"
          }),
          /SharedArrayBuffer-backed input is forbidden/
        );
      } finally {
        await cleanup(fixture);
      }
    });

    await t.test("SharedArrayBuffer initialization input", async () => {
      if (typeof SharedArrayBuffer === "undefined") return;
      const location = await makeRegistryLocation();
      const keys = keyMaterial();
      try {
        await expectRegistryFailure(
          createFinal50Registry({
            registryDirectory: location.directory,
            registryPrivateKeyPkcs8Bytes:
              sharedCopy(keys.privateKeyBytes),
            registryPublicKeySpkiBytes: keys.publicKeyBytes,
            trustedRegistryPublicKeyFingerprintSha256:
              keys.fingerprint
          }),
          /SharedArrayBuffer-backed input is forbidden/
        );
      } finally {
        await rm(location.base, { recursive: true, force: true });
      }
    });
  });

test("registry bounds malformed operation inputs before durable claims",
  async () => {
    const fixture = await makeRegistryFixture();
    try {
      const cyclic = publicationInput(fixture);
      cyclic.extra = cyclic;
      await expectRegistryFailure(
        fixture.registry.publishFinal50Precommitment(cyclic),
        /cyclic input is forbidden/
      );
      await expectRegistryFailure(
        fixture.registry.publishFinal50Precommitment({
          precommitmentArtifactBytes: Buffer.alloc(2 * 1024 * 1024 + 1),
          publisher: "release-security"
        }),
        /exceed.*registry limit/
      );
      await expectRegistryFailure(
        fixture.registry.publishFinal50Precommitment({
          ...publicationInput(fixture),
          publisher: "a".repeat(129)
        }),
        /at most 128 characters/
      );
      const publication = await publish(fixture);
      assertSignedReceipt(
        publication,
        FINAL50_PRECOMMIT_RECEIPT_PROTOCOL,
        fixture.publicKeyBytes
      );
    } finally {
      await cleanup(fixture);
    }
  });

async function makeRegistryFixture() {
  const keys = keyMaterial();
  const campaignId = "alpha-2026-07-24";
  const location = await makeRegistryLocation();
  const registry = await initializeRegistry(location.directory, keys);
  const artifact = makePrecommitmentArtifact({
    campaignId,
    fingerprint: keys.fingerprint,
    registryRootIdentitySha256: registry.registryRootIdentitySha256,
    variant: "first-precommitment"
  });
  return {
    ...keys,
    campaignId,
    precommitmentArtifactBytes: artifact.bytes,
    precommitmentSha256: artifact.precommitmentSha256,
    baseDirectory: location.base,
    directory: location.directory,
    registry
  };
}

async function makeRegistryLocation() {
  const base = await mkdtemp(join(tmpdir(), "final50-registry-"));
  return {
    base,
    directory: join(base, "registry")
  };
}

function keyMaterial() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privateKeyBytes = privateKey.export({
    format: "der",
    type: "pkcs8"
  });
  const publicKeyBytes = publicKey.export({
    format: "der",
    type: "spki"
  });
  return {
    privateKeyBytes,
    publicKeyBytes,
    fingerprint: sha256Hex(publicKeyBytes)
  };
}

function makePrecommitmentArtifact({
  campaignId,
  fingerprint,
  registryRootIdentitySha256,
  variant
}) {
  const selectorDependencyClosure = parse(
    canonicalFinal50SelectorDependencyBundleBytes()
  );
  const selectorSha256 = sha256Hex(
    canonicalBytes(selectorDependencyClosure)
  );
  const sourceLockSetSha256 = hash("source-locks");
  const candidateManifestSha256 = hash(
    `candidate-manifest:${variant}`
  );
  const releaseAuthorizationSha256 = hash("release-authorization");
  const releaseAuthorizationAuthorityFingerprintSha256 =
    hash("release-authorization-authority");
  const releaseInput = {
    campaignId,
    launcherSha256: hash("trusted-launcher"),
    nodeSha256: hash("trusted-node"),
    releaseGitCommit: "1".repeat(40),
    releaseGitTree: "2".repeat(40),
    buildArtifactSha256: hash("build-artifact"),
    agentCompositionFingerprint: hash("agent-composition"),
    parityProfile: {
      profileId: "alpha-parity-v1",
      controllerReceiptProtocol: "omega-alpha-parity-receipt/v4",
      toolInventorySha256: hash("tool-inventory"),
      approvalMode: "frozen-policy",
      durabilityBackend: "task-scoped",
      rsiEnabled: false
    },
    model: {
      provider: "openai",
      model: "gpt-test",
      authRoute: "oauth",
      configSha256: hash("model-config")
    },
    policySha256: hash("policy"),
    thresholds: {
      minimumHeadlinePasses: 40,
      minimumPassesPerSource: 3,
      minimumPassRatePerSurface: 0.75,
      maximumIntegrityViolations: 0
    }
  };
  const precommitmentSha256 = deriveFinal50Precommitment({
    selection: {
      campaignId,
      selectorSha256,
      sourceLockSetSha256,
      candidateManifestSha256,
      registryPublicKeyFingerprintSha256: fingerprint,
      registryRootIdentitySha256,
      releaseAuthorizationSha256,
      releaseAuthorizationAuthorityFingerprintSha256
    },
    release: {
      launcherSha256: releaseInput.launcherSha256,
      nodeSha256: releaseInput.nodeSha256,
      gitCommit: releaseInput.releaseGitCommit,
      gitTree: releaseInput.releaseGitTree,
      buildArtifactSha256: releaseInput.buildArtifactSha256,
      agentCompositionFingerprint:
        releaseInput.agentCompositionFingerprint,
      parityProfile: releaseInput.parityProfile,
      model: releaseInput.model
    },
    policy: {
      sha256: releaseInput.policySha256
    },
    thresholds: releaseInput.thresholds
  });
  return {
    precommitmentSha256,
    bytes: canonicalBytes({
      protocol: "omega-final-50-selector-precommitment/v1",
      releaseInput,
      selectorPath: "tools/final-50-selector.mjs",
      selectorSha256,
      selectorDependencyClosure,
      sourceLockSetSha256,
      candidateManifestSha256,
      precommitmentSha256,
      entropyTrustBoundary:
        "signed-precommit-and-single-issuance-registry/v1",
      registryPublicKeyFingerprintSha256: fingerprint,
      registryRootIdentitySha256,
      releaseAuthorizationSha256,
      releaseAuthorizationAuthorityFingerprintSha256
    })
  };
}

function initializeRegistry(directory, keys) {
  return createFinal50Registry({
    registryDirectory: directory,
    registryPrivateKeyPkcs8Bytes: keys.privateKeyBytes,
    registryPublicKeySpkiBytes: keys.publicKeyBytes,
    trustedRegistryPublicKeyFingerprintSha256: keys.fingerprint
  });
}

function publish(fixture) {
  return fixture.registry.publishFinal50Precommitment(
    publicationInput(fixture)
  );
}

function publicationInput(fixture) {
  return {
    precommitmentArtifactBytes: fixture.precommitmentArtifactBytes,
    publisher: "release-security"
  };
}

function issueInput(fixture, publication) {
  return {
    precommitmentArtifactBytes: fixture.precommitmentArtifactBytes,
    precommitPublicationReceiptBytes: publication,
    issuer: "release-security"
  };
}

function issue(fixture, publication) {
  return fixture.registry.issueFinal50SelectionEntropy(
    issueInput(fixture, publication)
  );
}

function assertSignedReceipt(receiptBytes, protocol, publicKeyBytes) {
  const receipt = parse(receiptBytes);
  assert.equal(receipt.protocol, protocol);
  assert.ok(canonicalBytes(receipt).equals(receiptBytes));
  assert.equal(
    verifySignature(
      null,
      canonicalBytes({
        protocol: receipt.protocol,
        statement: receipt.statement
      }),
      createPublicKey({
        key: publicKeyBytes,
        format: "der",
        type: "spki"
      }),
      Buffer.from(receipt.signature, "base64")
    ),
    true
  );
}

function assertCanonicalTimestamp(value) {
  assert.equal(new Date(value).toISOString(), value);
}

async function readParentClaimCopies(fixture) {
  const names = (await readdir(fixture.baseDirectory)).filter((name) =>
    name.startsWith(".omega-final50-campaign-claim-"));
  return Promise.all(names.map(async (name) => {
    const value = await readFile(join(fixture.baseDirectory, name));
    return {
      name,
      bytes: value,
      state: parse(value)
    };
  }));
}

async function removeRootCampaignState(fixture, prefix) {
  const name = (await readdir(fixture.directory)).find((entry) =>
    entry.startsWith(prefix));
  assert.ok(name);
  await rm(join(fixture.directory, name));
}

function sharedCopy(value) {
  const shared = new SharedArrayBuffer(value.byteLength);
  const view = new Uint8Array(shared);
  view.set(value);
  return view;
}

function parse(value) {
  return JSON.parse(Buffer.from(value).toString("utf8"));
}

async function cleanup(fixture) {
  await rm(
    fixture.baseDirectory ?? fixture.directory,
    { recursive: true, force: true }
  );
}

async function expectRegistryFailure(promise, expected) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof Final50RegistryError, String(error));
    assert.match(error.message, expected);
    return true;
  });
}
