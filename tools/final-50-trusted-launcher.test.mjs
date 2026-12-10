import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  sign
} from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  openSync,
  readdirSync,
  writeFileSync
} from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  FINAL50_SOURCES,
  FINAL50_SOURCE_RULES,
  canonicalizeFinal50Json
} from "./final-50-release-gate/final50-validator.mjs";
import {
  buildFinal50CanonicalArtifacts
} from "./final-50-artifacts.mjs";
import {
  canonicalFinal50ArtifactIndexBytes,
  createFinal50Precommitment
} from "./final-50-selector.mjs";

const launcherPath = fileURLToPath(
  new URL("./final-50-trusted-launcher.cjs", import.meta.url)
);
const currentSelectorPath = fileURLToPath(
  new URL("./final-50-selector.mjs", import.meta.url)
);
const currentValidatorPath = fileURLToPath(new URL(
  "./final-50-release-gate/final50-validator.mjs",
  import.meta.url
));
const bytes = (value) => Buffer.from(value, "utf8");
const MAX_RELEASE_AUTHORIZATION_BYTES = 64 * 1024;
const ROOTS = Object.freeze({
  campaignId: "alpha-2026-07-24",
  sourceLockSetSha256: digestHex(bytes("source-lock-set")),
  registryPublicKeyFingerprintSha256:
    digestHex(bytes("registry-public-key")),
  registryRootIdentitySha256:
    digestHex(bytes("registry-root-identity")),
  policySha256: digestHex(bytes("policy")),
  buildArtifactSha256: digestHex(bytes("build")),
  modelConfigSha256: digestHex(bytes("model")),
  compositionSha256: digestHex(bytes("composition")),
  toolInventorySha256: digestHex(bytes("tools"))
});
const temporaryParent = await realpath(tmpdir());
const testRoot = await mkdtemp(join(
  temporaryParent,
  "final50-trusted-launcher-tests-"
));
const launcherBytes = await readFile(launcherPath);
const launcherSha256 = digestHex(launcherBytes);
const modifiedLauncherPath = join(testRoot, "modified-launcher.cjs");
const modifiedLauncherBytes = Buffer.concat([
  launcherBytes,
  bytes("\n// test-only source modification\n")
]);
await writeFile(modifiedLauncherPath, modifiedLauncherBytes);
const modifiedLauncherSha256 = digestHex(modifiedLauncherBytes);
const validatorBytes = bytes("export const trustedValidator = true;\n");
const selectorBytes = bytes(probeSelectorSource());
const trustedGit = await createTrustedGitFixture({
  directory: join(testRoot, "trusted-release"),
  launcherBytes,
  selectorBytes,
  validatorBytes
});
const trustedSelectorSha256 = dependencyBundleSha256({
  selectorBytes,
  validatorBytes
});
const currentSelectorBytes = await readFile(currentSelectorPath);
const currentValidatorBytes = await readFile(currentValidatorPath);
const currentTrustedGit = await createTrustedGitFixture({
  directory: join(testRoot, "current-trusted-release"),
  launcherBytes,
  selectorBytes: currentSelectorBytes,
  validatorBytes: currentValidatorBytes
});
const currentSelectorSha256 = dependencyBundleSha256({
  selectorBytes: currentSelectorBytes,
  validatorBytes: currentValidatorBytes
});
const nodeSha256 = await hashFile(process.execPath);
const authority = generateKeyPairSync("ed25519");
const authoritySpkiBytes = authority.publicKey.export({
  format: "der",
  type: "spki"
});
const authorityFingerprintSha256 = digestHex(authoritySpkiBytes);
const authoritySpkiPath = join(testRoot, "release-authority.spki");
await writeFile(authoritySpkiPath, authoritySpkiBytes);
const attackerAuthority = generateKeyPairSync("ed25519");
const attackerSpkiBytes = attackerAuthority.publicKey.export({
  format: "der",
  type: "spki"
});
const attackerSpkiPath = join(testRoot, "attacker-authority.spki");
await writeFile(attackerSpkiPath, attackerSpkiBytes);
const authorizationPath = join(testRoot, "release-authorization.json");
await writeFile(
  authorizationPath,
  releaseAuthorizationBytes(releaseAuthorizationStatement())
);
const artifactIndexPath = join(testRoot, "artifact-index.json");
await writeFile(artifactIndexPath, "{}");
const loaderPath = join(testRoot, "mutating-loader.mjs");
await writeFile(loaderPath, [
  'import { Buffer } from "node:buffer";',
  "export async function load(url, context, nextLoad) {",
  "  const loaded = await nextLoad(url, context);",
  '  if (url.endsWith("/final50-validator.mjs")',
  '    && loaded.format === "module") {',
  "    const source = Buffer.from(loaded.source).toString(\"utf8\");",
  "    return {",
  "      ...loaded,",
  "      source: 'process.stdout.write(\"LOADER_MUTATED:\");\\n' + source",
  "    };",
  "  }",
  "  return loaded;",
  "}",
  ""
].join("\n"));
const preloadPath = join(testRoot, "preload.cjs");
await writeFile(preloadPath, '"use strict";\n');

test.after(async () => {
  await rm(testRoot, { recursive: true, force: true });
});

test("preserves exact canonical child stdout, stderr, status, and cleanup",
  () => {
    const temporaryBefore = launcherTemporaryDirectories();
    const result = runLauncher();
    const temporaryAfter = launcherTemporaryDirectories();
    assert.equal(result.status, 0, result.stderr.toString("utf8"));
    assert.equal(result.signal, null);
    assert.deepEqual(
      result.stdout,
      bytes(independentCanonicalJson({
        command: "precommit",
        status: "verified-launcher"
      }))
    );
    assert.equal(result.stderr.length, 0);
    assert.deepEqual(temporaryAfter, temporaryBefore);
  });

test("release authorization size boundary is exactly 64 KiB", async () => {
  const atLimitPath = join(testRoot, "authorization-at-size-limit.json");
  const overLimitPath = join(testRoot, "authorization-over-size-limit.json");
  await Promise.all([
    writeFile(
      atLimitPath,
      bytes(JSON.stringify(
        "a".repeat(MAX_RELEASE_AUTHORIZATION_BYTES - 2)
      ))
    ),
    writeFile(
      overLimitPath,
      bytes(JSON.stringify(
        "a".repeat(MAX_RELEASE_AUTHORIZATION_BYTES - 1)
      ))
    )
  ]);

  const atLimit = runLauncher({ authorizationPath: atLimitPath });
  assert.equal(atLimit.status, 1);
  assert.match(
    atLimit.stderr.toString("utf8"),
    /release authorization must be an object/
  );
  assert.doesNotMatch(atLimit.stderr.toString("utf8"), /exceeds its size limit/);

  const overLimit = runLauncher({ authorizationPath: overLimitPath });
  assert.equal(overLimit.status, 1);
  assert.match(
    overLimit.stderr.toString("utf8"),
    /release authorization exceeds its size limit/
  );
});

test("signed campaignId accepts 128 and rejects 129 characters", () => {
  const acceptedPath = writeAuthorization({
    campaignId: "a".repeat(128)
  });
  const accepted = runLauncher({ authorizationPath: acceptedPath });
  assert.equal(accepted.status, 0, accepted.stderr.toString("utf8"));

  const rejectedPath = writeAuthorization({
    campaignId: "a".repeat(129)
  });
  const rejected = runLauncher({ authorizationPath: rejectedPath });
  assert.equal(rejected.status, 1);
  assert.match(
    rejected.stderr.toString("utf8"),
    /campaignId must be normalized and at most 128 characters/
  );
});

test("launches the current selector precommit with exact canonical output",
  async () => {
    const fixture = createCurrentSelectorFixture();
    const currentIndexPath = join(testRoot, "current-artifact-index.json");
    const currentAuthorizationPath = join(
      testRoot,
      "current-release-authorization.json"
    );
    await Promise.all([
      writeFile(currentIndexPath, fixture.artifactIndexBytes),
      writeFile(
        currentAuthorizationPath,
        fixture.phaseOne.releaseAuthorizationBytes
      )
    ]);
    const overrides = {
      repositoryPath: currentTrustedGit.directory,
      commit: currentTrustedGit.commit,
      tree: currentTrustedGit.tree,
      selectorSha256: currentSelectorSha256,
      authorizationPath: currentAuthorizationPath
    };
    const result = runLauncher(overrides, {
      forwardedArguments: selectorArguments({
        artifactIndex: currentIndexPath
      })
    });
    const directApi = await createFinal50Precommitment(fixture.phaseOne);
    assert.equal(directApi.releaseEvidence, "unattested-direct-api");
    assert.equal(directApi.kind, "precommitment");
    const expected = directApi.result;
    assert.equal(result.status, 0, result.stderr.toString("utf8"));
    assert.equal(result.signal, null);
    assert.deepEqual(
      result.stdout,
      bytes(canonicalizeFinal50Json(expected))
    );
    assert.equal(result.stdout.at(-1), 0x7d);
    assert.equal(result.stderr.length, 0);

    const directEnvironment = {
      ...process.env,
      OMEGA_FINAL50_TRUSTED_LAUNCHER_ATTESTATION_FD: "3"
    };
    delete directEnvironment.NODE_OPTIONS;
    const direct = spawnSync(process.execPath, [
      currentTrustedGit.selectorPath,
      ...selectorArguments({ artifactIndex: currentIndexPath }),
      ...selectorBootstrapArguments({
        repositoryPath: currentTrustedGit.directory,
        commit: currentTrustedGit.commit,
        tree: currentTrustedGit.tree,
        selectorSha256: currentSelectorSha256,
        authorizationPath: currentAuthorizationPath,
        attestationFd: "3"
      })
    ], {
      encoding: null,
      env: directEnvironment,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe", "ignore"]
    });
    assert.notEqual(direct.status, 0);
    assert.equal(direct.stdout.length, 0);
    assert.match(direct.stderr.toString("utf8"), /attestation/i);
  });

test("a loader-mutated working-tree module cannot affect extracted execution",
  () => {
    const direct = spawnSync(process.execPath, [
      "--experimental-loader",
      loaderPath,
      trustedGit.selectorPath,
      ...selectorArguments()
    ], processOptions());
    assert.notEqual(direct.status, 0);
    assert.match(direct.stdout.toString("utf8"), /^LOADER_MUTATED:/);

    const launched = runLauncher();
    assert.equal(launched.status, 0, launched.stderr.toString("utf8"));
    assert.doesNotMatch(launched.stdout.toString("utf8"), /LOADER_MUTATED/);
  });

test("rejects nonempty NODE_OPTIONS and process.execArgv injection", async (t) => {
  await t.test("NODE_OPTIONS", () => {
    const result = runLauncher({}, {
      environment: {
        NODE_OPTIONS: `--experimental-loader=${loaderPath}`
      }
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout.length, 0);
    assert.match(result.stderr.toString("utf8"), /NODE_OPTIONS must be empty/);
  });
  await t.test("process.execArgv", () => {
    const result = spawnSync(process.execPath, [
      "--require",
      preloadPath,
      launcherPath,
      ...launcherArguments()
    ], processOptions());
    assert.equal(result.status, 1);
    assert.equal(result.stdout.length, 0);
    assert.match(
      result.stderr.toString("utf8"),
      /process\.execArgv must be empty/
    );
  });
});

test("rejects deprecated loose release-root arguments after --", async (t) => {
  const deprecated = [
    "--trusted-campaign-id",
    "--trusted-source-lock-set-sha256",
    "--trusted-registry-public-key-fingerprint-sha256",
    "--trusted-policy-sha256",
    "--trusted-build-artifact-sha256",
    "--trusted-model-config-sha256",
    "--trusted-composition-sha256",
    "--trusted-tool-inventory-sha256"
  ];
  for (const option of deprecated) {
    await t.test(option, () => {
      const result = runLauncher({}, {
        forwardedArguments: [
          ...selectorArguments(),
          option,
          "deprecated-loose-root"
        ]
      });
      assert.equal(result.status, 64);
      assert.equal(result.stdout.length, 0);
      assert.match(
        result.stderr.toString("utf8"),
        new RegExp(`deprecated loose root ${option}`)
      );
    });
  }
});

test("registry root identity is never a loose selector option", () => {
  const result = runLauncher({}, {
    forwardedArguments: [
      ...selectorArguments(),
      "--trusted-registry-root-identity-sha256",
      ROOTS.registryRootIdentitySha256
    ]
  });
  assert.equal(result.status, 64);
  assert.equal(result.stdout.length, 0);
  assert.match(
    result.stderr.toString("utf8"),
    /not an operational precommit option/
  );
});

test("rejects modified launcher source and launcher self-hash swaps",
  async (t) => {
    await t.test("modified source under the trusted original digest", () => {
      const result = runLauncher({}, {
        executablePath: modifiedLauncherPath
      });
      assert.equal(result.status, 1);
      assert.match(
        result.stderr.toString("utf8"),
        /launcher SHA-256 does not match exact __filename bytes/
      );
    });
    await t.test("modified digest against the original signed bundle", () => {
      const result = runLauncher({
        launcherSha256: modifiedLauncherSha256
      }, {
        executablePath: modifiedLauncherPath
      });
      assert.equal(result.status, 1);
      assert.match(
        result.stderr.toString("utf8"),
        /authorization launcherSha256 does not match/
      );
    });
  });

test("fails closed on independently signed wrong runtime and Git roots",
  async (t) => {
    await t.test("wrong Node digest", () => {
      const wrong = "0".repeat(64);
      const alternate = writeAuthorization({
        nodeSha256: wrong
      });
      const result = runLauncher({
        nodeSha256: wrong,
        authorizationPath: alternate
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr.toString("utf8"), /trusted Node SHA-256/);
    });
    await t.test("wrong commit-to-tree pair", () => {
      const alternate = writeAuthorization({
        releaseGitCommit: trustedGit.otherCommit
      });
      const result = runLauncher({
        commit: trustedGit.otherCommit,
        authorizationPath: alternate
      });
      assert.equal(result.status, 1);
      assert.match(
        result.stderr.toString("utf8"),
        /commit does not resolve to the trusted tree/
      );
    });
    await t.test("wrong tree", () => {
      const alternate = writeAuthorization({
        releaseGitTree: trustedGit.otherTree
      });
      const result = runLauncher({
        tree: trustedGit.otherTree,
        authorizationPath: alternate
      });
      assert.equal(result.status, 1);
      assert.match(
        result.stderr.toString("utf8"),
        /commit does not resolve to the trusted tree/
      );
    });
    await t.test("wrong selector bundle digest", () => {
      const wrong = "0".repeat(64);
      const alternate = writeAuthorization({
        selectorSha256: wrong
      });
      const result = runLauncher({
        selectorSha256: wrong,
        authorizationPath: alternate
      });
      assert.equal(result.status, 1);
      assert.match(
        result.stderr.toString("utf8"),
        /selector SHA-256 does not match the Git dependency bundle/
      );
    });
    await t.test("release tree launcher content drift", () => {
      const alternate = writeAuthorization({
        releaseGitCommit: trustedGit.driftCommit,
        releaseGitTree: trustedGit.driftTree
      });
      const result = runLauncher({
        commit: trustedGit.driftCommit,
        tree: trustedGit.driftTree,
        authorizationPath: alternate
      });
      assert.equal(result.status, 1);
      assert.match(
        result.stderr.toString("utf8"),
        /release launcher blob SHA-256 does not match/
      );
    });
    await t.test("release tree missing launcher blob", () => {
      const alternate = writeAuthorization({
        releaseGitCommit: trustedGit.missingCommit,
        releaseGitTree: trustedGit.missingTree
      });
      const result = runLauncher({
        commit: trustedGit.missingCommit,
        tree: trustedGit.missingTree,
        authorizationPath: alternate
      });
      assert.equal(result.status, 1);
      assert.match(
        result.stderr.toString("utf8"),
        /missing regular file tools\/final-50-trusted-launcher\.cjs/
      );
    });
    await t.test("release tree launcher is not a regular blob", () => {
      const alternate = writeAuthorization({
        releaseGitCommit: trustedGit.symlinkCommit,
        releaseGitTree: trustedGit.symlinkTree
      });
      const result = runLauncher({
        commit: trustedGit.symlinkCommit,
        tree: trustedGit.symlinkTree,
        authorizationPath: alternate
      });
      assert.equal(result.status, 1);
      assert.match(
        result.stderr.toString("utf8"),
        /entry for tools\/final-50-trusted-launcher\.cjs must be a regular blob/
      );
    });
  });

test("rejects signed-bundle, root, authority key, and fingerprint substitution",
  async (t) => {
    await t.test("missing registry root identity", async () => {
      const statement = releaseAuthorizationStatement();
      delete statement.registryRootIdentitySha256;
      const missingPath = join(testRoot, "missing-registry-root.json");
      await writeFile(
        missingPath,
        releaseAuthorizationBytes(statement)
      );
      const result = runLauncher({ authorizationPath: missingPath });
      assert.equal(result.status, 1);
      assert.match(
        result.stderr.toString("utf8"),
        /registryRootIdentitySha256|must contain exactly/
      );
    });
    await t.test("registry root identity changed without resigning", async () => {
      const original = JSON.parse(
        (await readFile(authorizationPath)).toString("utf8")
      );
      original.statement.registryRootIdentitySha256 =
        digestHex(bytes("substituted-registry-root"));
      const substitutedPath = join(
        testRoot,
        "substituted-registry-root.json"
      );
      await writeFile(
        substitutedPath,
        independentCanonicalJson(original)
      );
      const result = runLauncher({ authorizationPath: substitutedPath });
      assert.equal(result.status, 1);
      assert.match(
        result.stderr.toString("utf8"),
        /authorization signature verification failed/
      );
    });
    await t.test("authorization bytes changed without resigning", async () => {
      const original = JSON.parse(
        (await readFile(authorizationPath)).toString("utf8")
      );
      original.statement.modelConfigSha256 = "f".repeat(64);
      const substitutedPath = join(testRoot, "substituted-bundle.json");
      await writeFile(
        substitutedPath,
        independentCanonicalJson(original)
      );
      const result = runLauncher({
        authorizationPath: substitutedPath
      });
      assert.equal(result.status, 1);
      assert.match(
        result.stderr.toString("utf8"),
        /authorization signature verification failed/
      );
    });
    await t.test("bootstrap root differs from signed statement", () => {
      const result = runLauncher({ tree: trustedGit.otherTree });
      assert.equal(result.status, 1);
      assert.match(
        result.stderr.toString("utf8"),
        /authorization releaseGitTree does not match/
      );
    });
    await t.test("authority SPKI substitution", () => {
      const result = runLauncher({
        authorizationAuthoritySpkiPath: attackerSpkiPath
      });
      assert.equal(result.status, 1);
      assert.match(
        result.stderr.toString("utf8"),
        /SPKI does not match the externally trusted fingerprint/
      );
    });
    await t.test("authority fingerprint substitution", () => {
      const result = runLauncher({
        authorizationAuthorityFingerprintSha256:
          digestHex(attackerSpkiBytes),
        authorizationAuthoritySpkiPath: attackerSpkiPath
      });
      assert.equal(result.status, 1);
      assert.match(
        result.stderr.toString("utf8"),
        /authorization signature verification failed/
      );
    });
  });

test("ordinary and preloaded direct selector CLI invocation are rejected",
  async (t) => {
    await t.test("ordinary direct invocation", () => {
      const result = spawnSync(process.execPath, [
        trustedGit.selectorPath,
        ...selectorArguments()
      ], processOptions());
      assert.equal(result.status, 74);
      assert.match(
        result.stderr.toString("utf8"),
        /trusted launcher attestation FD is required/
      );
    });
    await t.test("preloaded direct invocation", () => {
      const result = spawnSync(process.execPath, [
        "--require",
        preloadPath,
        trustedGit.selectorPath,
        ...selectorArguments()
      ], processOptions());
      assert.equal(result.status, 74);
      assert.match(
        result.stderr.toString("utf8"),
        /selector process\.execArgv must be empty/
      );
    });
  });

test("attestation FD is one-use, nonce-bearing, and replay fails PID binding",
  () => {
    const firstCapture = join(testRoot, "attestation-capture-one.json");
    const secondCapture = join(testRoot, "attestation-capture-two.json");
    const firstDirective = writeProbeDirective({
      captureAttestation: firstCapture
    });
    const secondDirective = writeProbeDirective({
      captureAttestation: secondCapture
    });
    const first = runLauncher({}, {
      forwardedArguments: selectorArguments({
        artifactIndex: firstDirective
      })
    });
    const second = runLauncher({}, {
      forwardedArguments: selectorArguments({
        artifactIndex: secondDirective
      })
    });
    assert.equal(first.status, 0, first.stderr.toString("utf8"));
    assert.equal(second.status, 0, second.stderr.toString("utf8"));
    const firstRecord = JSON.parse(
      readFileSyncUtf8(firstCapture)
    );
    const secondRecord = JSON.parse(
      readFileSyncUtf8(secondCapture)
    );
    const firstAttestation = JSON.parse(
      Buffer.from(firstRecord.attestationBase64, "base64").toString("utf8")
    );
    const secondAttestation = JSON.parse(
      Buffer.from(secondRecord.attestationBase64, "base64").toString("utf8")
    );
    assert.match(firstAttestation.nonceHex, /^[0-9a-f]{64}$/);
    assert.notEqual(firstAttestation.nonceHex, secondAttestation.nonceHex);

    const replayPath = join(testRoot, "replayed-attestation.json");
    writeFileSync(
      replayPath,
      Buffer.from(firstRecord.attestationBase64, "base64")
    );
    const descriptor = openSync(replayPath, "r");
    try {
      const replay = spawnSync(process.execPath, [
        trustedGit.selectorPath,
        ...firstRecord.argv.slice(1)
      ], {
        ...processOptions({
          OMEGA_FINAL50_TRUSTED_LAUNCHER_ATTESTATION_FD: "3"
        }),
        stdio: ["ignore", "pipe", "pipe", descriptor]
      });
      assert.equal(replay.status, 74);
      assert.match(
        replay.stderr.toString("utf8"),
        /attestation child PID does not match/
      );
    } finally {
      closeSync(descriptor);
    }
  });

test("catchable termination cleans private state and terminates the child",
  async () => {
    const readyPath = join(testRoot, "signal-ready.json");
    const directivePath = writeProbeDirective({
      blockAfterAttestation: true,
      readyFile: readyPath
    });
    const temporaryBefore = launcherTemporaryDirectories();
    const child = spawn(process.execPath, [
      launcherPath,
      ...launcherArguments({}, selectorArguments({
        artifactIndex: directivePath
      }))
    ], {
      ...processOptions(),
      stdio: ["pipe", "pipe", "pipe"]
    });
    await waitUntil(() => existsSync(readyPath), 5_000);
    const ready = JSON.parse(readFileSyncUtf8(readyPath));
    child.kill("SIGTERM");
    const outcome = await childOutcome(child);
    assert.equal(outcome.signal, "SIGTERM");
    await waitUntil(() => !processExists(ready.childPid), 5_000);
    assert.deepEqual(
      launcherTemporaryDirectories(),
      temporaryBefore
    );
  });

test("preserves an attested selector failure status and exact streams", () => {
  const directivePath = writeProbeDirective({
    failCode: 23,
    failMessage: "probe selector failure"
  });
  const temporaryBefore = launcherTemporaryDirectories();
  const result = runLauncher({}, {
    forwardedArguments: selectorArguments({
      artifactIndex: directivePath
    })
  });
  assert.equal(result.status, 23);
  assert.equal(result.stdout.length, 0);
  assert.equal(result.stderr.toString("utf8"), "probe selector failure\n");
  assert.deepEqual(launcherTemporaryDirectories(), temporaryBefore);
});

function runLauncher(overrides = {}, options = {}) {
  return spawnSync(
    process.execPath,
    [
      options.executablePath ?? launcherPath,
      ...launcherArguments(
        overrides,
        options.forwardedArguments ?? selectorArguments()
      )
    ],
    processOptions(options.environment)
  );
}

function launcherArguments(
  overrides = {},
  forwardedArguments = selectorArguments()
) {
  const trust = {
    launcherSha256,
    nodeSha256,
    repositoryPath: trustedGit.directory,
    commit: trustedGit.commit,
    tree: trustedGit.tree,
    selectorSha256: trustedSelectorSha256,
    authorizationPath,
    authorizationAuthoritySpkiPath: authoritySpkiPath,
    authorizationAuthorityFingerprintSha256:
      authorityFingerprintSha256,
    ...overrides
  };
  return [
    "--trusted-launcher-sha256", trust.launcherSha256,
    "--trusted-node-sha256", trust.nodeSha256,
    "--trusted-repository-path", trust.repositoryPath,
    "--trusted-release-git-commit", trust.commit,
    "--trusted-release-git-tree", trust.tree,
    "--trusted-selector-sha256", trust.selectorSha256,
    "--release-authorization", trust.authorizationPath,
    "--release-authorization-authority-spki",
    trust.authorizationAuthoritySpkiPath,
    "--trusted-release-authorization-authority-fingerprint-sha256",
    trust.authorizationAuthorityFingerprintSha256,
    "--",
    ...forwardedArguments
  ];
}

function selectorArguments({
  artifactIndex = artifactIndexPath,
  command = "precommit"
} = {}) {
  return [
    command,
    "--artifact-index", artifactIndex
  ];
}

function selectorBootstrapArguments({
  repositoryPath,
  commit,
  tree,
  selectorSha256,
  authorizationPath: trustedAuthorizationPath,
  attestationFd
}) {
  return [
    "--trusted-launcher-sha256", launcherSha256,
    "--trusted-node-sha256", nodeSha256,
    "--trusted-repository-path", repositoryPath,
    "--trusted-release-git-commit", commit,
    "--trusted-release-git-tree", tree,
    "--trusted-selector-sha256", selectorSha256,
    "--release-authorization", trustedAuthorizationPath,
    "--release-authorization-authority-spki", authoritySpkiPath,
    "--trusted-release-authorization-authority-fingerprint-sha256",
    authorityFingerprintSha256,
    "--trusted-launcher-attestation-fd", attestationFd
  ];
}

let probeDirectiveSequence = 0;
function writeProbeDirective(directive) {
  probeDirectiveSequence += 1;
  const path = join(
    testRoot,
    `probe-directive-${probeDirectiveSequence}.json`
  );
  writeFileSync(path, independentCanonicalJson(directive));
  return path;
}

function releaseAuthorizationStatement(overrides = {}) {
  return {
    campaignId: ROOTS.campaignId,
    launcherSha256,
    nodeSha256,
    releaseGitCommit: trustedGit.commit,
    releaseGitTree: trustedGit.tree,
    selectorSha256: trustedSelectorSha256,
    sourceLockSetSha256: ROOTS.sourceLockSetSha256,
    registryPublicKeyFingerprintSha256:
      ROOTS.registryPublicKeyFingerprintSha256,
    registryRootIdentitySha256:
      ROOTS.registryRootIdentitySha256,
    policySha256: ROOTS.policySha256,
    buildArtifactSha256: ROOTS.buildArtifactSha256,
    modelConfigSha256: ROOTS.modelConfigSha256,
    compositionSha256: ROOTS.compositionSha256,
    toolInventorySha256: ROOTS.toolInventorySha256,
    authorityKeyFingerprintSha256: authorityFingerprintSha256,
    authorizedAt: "2026-07-24T12:00:00.000Z",
    ...overrides
  };
}

function releaseAuthorizationBytes(statement, privateKey = authority.privateKey) {
  const protocol = "omega-final-50-release-authorization/v1";
  const signature = sign(
    null,
    bytes(independentCanonicalJson({ protocol, statement })),
    privateKey
  ).toString("base64");
  return bytes(independentCanonicalJson({
    protocol,
    statement,
    signature
  }));
}

function createCurrentSelectorFixture() {
  const built = buildFinal50CanonicalArtifacts(currentRawFixture());
  const policyBytes = bytes("Final-50 launcher policy fixture\n");
  const buildArtifactBytes = bytes("Final-50 launcher build fixture\n");
  const modelConfigBytes = bytes("Final-50 launcher model fixture\n");
  const compositionBytes = bytes("Final-50 launcher composition fixture\n");
  const toolInventoryBytes = bytes("Final-50 launcher tools fixture\n");
  const releaseInput = {
    campaignId: ROOTS.campaignId,
    launcherSha256,
    nodeSha256,
    releaseGitCommit: currentTrustedGit.commit,
    releaseGitTree: currentTrustedGit.tree,
    buildArtifactSha256: digestHex(buildArtifactBytes),
    agentCompositionFingerprint: digestHex(compositionBytes),
    parityProfile: {
      profileId: "alpha-parity-v1",
      controllerReceiptProtocol: "omega-alpha-parity-receipt/v4",
      toolInventorySha256: digestHex(toolInventoryBytes),
      approvalMode: "frozen-policy",
      durabilityBackend: "task-scoped",
      rsiEnabled: false
    },
    model: {
      provider: "openai",
      model: "frozen-model",
      authRoute: "oauth",
      configSha256: digestHex(modelConfigBytes)
    },
    policySha256: digestHex(policyBytes),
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
  const releaseInputBytes = bytes(canonicalizeFinal50Json(releaseInput));
  const statement = releaseAuthorizationStatement({
    campaignId: releaseInput.campaignId,
    releaseGitCommit: releaseInput.releaseGitCommit,
    releaseGitTree: releaseInput.releaseGitTree,
    selectorSha256: currentSelectorSha256,
    sourceLockSetSha256: digestHex(built.sourceLockSetBytes),
    registryPublicKeyFingerprintSha256:
      ROOTS.registryPublicKeyFingerprintSha256,
    policySha256: digestHex(policyBytes),
    buildArtifactSha256: digestHex(buildArtifactBytes),
    modelConfigSha256: digestHex(modelConfigBytes),
    compositionSha256: digestHex(compositionBytes),
    toolInventorySha256: digestHex(toolInventoryBytes)
  });
  const phaseOne = {
    releaseInputBytes,
    policyBytes,
    buildArtifactBytes,
    modelConfigBytes,
    compositionBytes,
    toolInventoryBytes,
    selectionArtifacts,
    releaseAuthorizationBytes: releaseAuthorizationBytes(statement),
    releaseAuthorizationAuthoritySpkiBytes: authoritySpkiBytes,
    trustedReleaseAuthorizationAuthorityFingerprintSha256:
      authorityFingerprintSha256,
    trustedRepositoryPath: currentTrustedGit.directory
  };
  return {
    phaseOne,
    artifactIndexBytes: canonicalFinal50ArtifactIndexBytes({
      releaseInputBytes,
      policyBytes,
      buildArtifactBytes,
      modelConfigBytes,
      compositionBytes,
      toolInventoryBytes,
      selectionArtifacts
    })
  };
}

function currentRawFixture() {
  return {
    sources: FINAL50_SOURCES.map((source) => ({
      source,
      sourceRevision: `${source}-revision`,
      officialSnapshotBytes: bytes(`official:${source}`),
      eligibilityExtractorBytes: bytes(`extractor:${source}`),
      readinessSnapshotBytes: bytes(`readiness:${source}`),
      quarantineLedgerBytes: bytes(`quarantine:${source}`),
      priorAttemptLedgerBytes: bytes(`attempts:${source}`),
      eligibleSourceTaskIds: Array.from(
        { length: 5 },
        (_, index) => `${source}-task-${index}`
      )
    })),
    candidates: FINAL50_SOURCES.flatMap((source) =>
      Array.from(
        { length: 5 },
        (_, index) => currentRawCandidate(source, index)
      )
    )
  };
}

function currentRawCandidate(source, index) {
  const rule = FINAL50_SOURCE_RULES[source];
  return {
    taskId: `${source}:release:${index}`,
    sourceTaskId: `${source}-task-${index}`,
    source,
    sourceRevision: `${source}-revision`,
    jobType: rule.jobType,
    promptBytes: bytes(`prompt:${source}:${index}`),
    payloadBytes: bytes(`payload:${source}:${index}`),
    diversityKeys: currentDiversity(source, index),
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

function currentDiversity(source, index) {
  const jobVariantSignature = `variant-${source}-${index}`;
  return {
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
      category: ["parallel", "simple", "java", "python", "rest"][index]
    },
    tau2: {
      jobVariantSignature,
      evaluationActionSignature: `action-${index}`
    },
    webarena: {
      jobVariantSignature,
      site: ["shop", "shop", "forum", "forum", "wiki"][index]
    },
    gaia: {
      jobVariantSignature,
      level: [1, 2, 3, 1, 2][index],
      fileBacked: index < 2
    },
    "coding-bench": {
      jobVariantSignature,
      dataset: [
        "humaneval+",
        "humaneval+",
        "mbpp+",
        "bigcodebench",
        "bigcodebench"
      ][index]
    },
    spider2: {
      jobVariantSignature,
      database: `database-${index}`
    },
    assistantbench: {
      jobVariantSignature,
      difficulty: index % 2 === 0 ? "easy" : "hard"
    },
    toolathlon: {
      jobVariantSignature,
      taskName: `tool-task-${index}`,
      toolSetSignature: `tool-set-${index % 3}`
    }
  }[source];
}

let alternateAuthorizationSequence = 0;
function writeAuthorization(statementOverrides) {
  alternateAuthorizationSequence += 1;
  const path = join(
    testRoot,
    `alternate-authorization-${alternateAuthorizationSequence}.json`
  );
  writeFileSync(
    path,
    releaseAuthorizationBytes(
      releaseAuthorizationStatement(statementOverrides)
    )
  );
  return path;
}

function processOptions(environmentOverrides = {}) {
  return {
    encoding: null,
    env: {
      ...process.env,
      NODE_OPTIONS: "",
      GIT_CONFIG: "/dev/null",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
      ...environmentOverrides
    },
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  };
}

function launcherTemporaryDirectories() {
  return readdirSync(temporaryParent)
    .filter((name) => name.startsWith("omega-final50-launcher-"))
    .sort();
}

async function createTrustedGitFixture({
  directory,
  launcherBytes: launcher,
  selectorBytes: selector,
  validatorBytes: validator
}) {
  const launcherFixturePath = join(
    directory,
    "tools/final-50-trusted-launcher.cjs"
  );
  const selectorPath = join(directory, "tools/final-50-selector.mjs");
  const validatorPath = join(
    directory,
    "tools/final-50-release-gate/final50-validator.mjs"
  );
  await Promise.all([
    mkdir(dirname(selectorPath), { recursive: true }),
    mkdir(dirname(validatorPath), { recursive: true })
  ]);
  await Promise.all([
    writeFile(launcherFixturePath, launcher),
    writeFile(selectorPath, selector),
    writeFile(validatorPath, validator)
  ]);
  git(directory, ["init", "--quiet"]);
  git(directory, [
    "add", "--",
    "tools/final-50-trusted-launcher.cjs",
    "tools/final-50-selector.mjs",
    "tools/final-50-release-gate/final50-validator.mjs"
  ]);
  git(directory, ["commit", "--quiet", "-m", "trusted selector release"]);
  const commit = git(directory, ["rev-parse", "HEAD"]).trim();
  const tree = git(directory, ["rev-parse", "HEAD^{tree}"]).trim();
  await writeFile(join(directory, "unrelated.txt"), "different tree\n");
  git(directory, ["add", "--", "unrelated.txt"]);
  git(directory, ["commit", "--quiet", "-m", "different release"]);
  const otherCommit = git(directory, ["rev-parse", "HEAD"]).trim();
  const otherTree = git(directory, ["rev-parse", "HEAD^{tree}"]).trim();

  await writeFile(
    launcherFixturePath,
    Buffer.concat([launcher, bytes("\n// unauthorized tree drift\n")])
  );
  git(directory, ["add", "--", "tools/final-50-trusted-launcher.cjs"]);
  git(directory, ["commit", "--quiet", "-m", "launcher content drift"]);
  const driftCommit = git(directory, ["rev-parse", "HEAD"]).trim();
  const driftTree = git(directory, ["rev-parse", "HEAD^{tree}"]).trim();

  await rm(launcherFixturePath);
  git(directory, ["add", "-u", "--", "tools/final-50-trusted-launcher.cjs"]);
  git(directory, ["commit", "--quiet", "-m", "launcher missing"]);
  const missingCommit = git(directory, ["rev-parse", "HEAD"]).trim();
  const missingTree = git(directory, ["rev-parse", "HEAD^{tree}"]).trim();

  await symlink("final-50-selector.mjs", launcherFixturePath);
  git(directory, ["add", "--", "tools/final-50-trusted-launcher.cjs"]);
  git(directory, ["commit", "--quiet", "-m", "launcher symlink"]);
  const symlinkCommit = git(directory, ["rev-parse", "HEAD"]).trim();
  const symlinkTree = git(directory, ["rev-parse", "HEAD^{tree}"]).trim();

  git(directory, ["replace", commit, otherCommit]);
  return {
    directory: await realpath(directory),
    selectorPath,
    commit,
    tree,
    otherCommit,
    otherTree,
    driftCommit,
    driftTree,
    missingCommit,
    missingTree,
    symlinkCommit,
    symlinkTree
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

function dependencyBundleSha256({ selectorBytes, validatorBytes }) {
  const files = [
    {
      path: "tools/final-50-selector.mjs",
      bytes: selectorBytes
    },
    {
      path:
        "tools/final-50-release-gate/final50-validator.mjs",
      bytes: validatorBytes
    }
  ]
    .sort((left, right) => left.path < right.path ? -1 : 1)
    .map(({ path, bytes: fileBytes }) => ({
      path,
      sha256: digestHex(fileBytes),
      bytesBase64: fileBytes.toString("base64")
    }));
  return digestHex(bytes(independentCanonicalJson({
    protocol: "omega-final-50-selector-dependency-bundle/v1",
    files
  })));
}

async function hashFile(path) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    digest.update(chunk);
  }
  return digest.digest("hex");
}

function digestHex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function independentCanonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(independentCanonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) =>
        `${JSON.stringify(key)}:${independentCanonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function readFileSyncUtf8(path) {
  return Buffer.from(readFileSyncBytes(path)).toString("utf8");
}

function readFileSyncBytes(path) {
  const result = spawnSync(process.execPath, [
    "-e",
    "process.stdout.write(require('node:fs').readFileSync(process.argv[1]))",
    path
  ], processOptions());
  assert.equal(result.status, 0, result.stderr.toString("utf8"));
  return result.stdout;
}

async function waitUntil(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("timed out waiting for test condition");
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
}

function childOutcome(child) {
  return new Promise((resolveOutcome, rejectOutcome) => {
    child.once("error", rejectOutcome);
    child.once("close", (code, signal) => {
      resolveOutcome({ code, signal });
    });
  });
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function probeSelectorSource() {
  return String.raw`#!/usr/bin/env node
import "./final-50-release-gate/final50-validator.mjs";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const ATTESTATION_FIELDS = [
  "protocol", "nonceHex", "authorizationSha256", "launcherSha256",
  "nodeSha256", "releaseGitCommit", "releaseGitTree", "selectorSha256",
  "parentPid", "childPid", "childArgvSha256"
];

function canonical(value) {
  if (Array.isArray(value)) {
    return "[" + value.map(canonical).join(",") + "]";
  }
  if (value !== null && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((key) =>
      JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function fail(message, code = 74) {
  process.stderr.write(message + "\n");
  process.exit(code);
}

if (typeof process.env.NODE_OPTIONS === "string"
  && process.env.NODE_OPTIONS.length > 0) {
  fail("selector NODE_OPTIONS must be empty");
}
if (process.execArgv.length > 0) {
  fail("selector process.execArgv must be empty");
}

const args = process.argv.slice(2);
if (args.length < 1 || (args.length - 1) % 2 !== 0) {
  fail("selector arguments malformed");
}
const options = Object.create(null);
for (let index = 1; index < args.length; index += 2) {
  options[args[index]] = args[index + 1];
}
let directive;
try {
  directive = JSON.parse(
    readFileSync(options["--artifact-index"], "utf8")
  );
} catch {
  fail("probe artifact index cannot be read");
}
if (options["--trusted-launcher-attestation-fd"] === undefined) {
  fail("trusted launcher attestation FD is required");
}
if (options["--trusted-launcher-attestation-fd"] !== "3"
  || process.env.OMEGA_FINAL50_TRUSTED_LAUNCHER_ATTESTATION_FD !== "3") {
  fail("trusted launcher attestation FD contract mismatch");
}

let attestationBytes;
try {
  attestationBytes = readFileSync(3);
} catch {
  fail("trusted launcher attestation FD cannot be read");
}
if (readFileSync(3).length !== 0) {
  fail("trusted launcher attestation FD must be one-use");
}
let attestation;
try {
  const text = attestationBytes.toString("utf8");
  attestation = JSON.parse(text);
  if (canonical(attestation) !== text) {
    fail("trusted launcher attestation must be canonical");
  }
} catch {
  fail("trusted launcher attestation is malformed");
}
if (canonical(Object.keys(attestation).sort())
  !== canonical(ATTESTATION_FIELDS.sort())) {
  fail("trusted launcher attestation fields mismatch");
}
if (attestation.protocol
  !== "omega-final-50-trusted-launcher-attestation/v1") {
  fail("trusted launcher attestation protocol mismatch");
}
if (attestation.childPid !== process.pid) {
  fail("attestation child PID does not match");
}
if (attestation.parentPid !== process.ppid) {
  fail("attestation parent PID does not match");
}
const childArgvSha256 = createHash("sha256")
  .update("omega-final-50-trusted-launcher-child-argv/v1\n", "utf8")
  .update(canonical(process.argv.slice(1)), "utf8")
  .digest("hex");
if (attestation.childArgvSha256 !== childArgvSha256) {
  fail("attestation child argv does not match");
}
if (attestation.authorizationSha256
  !== digest(readFileSync(options["--release-authorization"]))) {
  fail("attestation authorization digest does not match");
}
for (const [field, option] of [
  ["launcherSha256", "--trusted-launcher-sha256"],
  ["nodeSha256", "--trusted-node-sha256"],
  ["releaseGitCommit", "--trusted-release-git-commit"],
  ["releaseGitTree", "--trusted-release-git-tree"],
  ["selectorSha256", "--trusted-selector-sha256"]
]) {
  if (attestation[field] !== options[option]) {
    fail("attestation root does not match " + field);
  }
}
if (typeof directive.captureAttestation === "string") {
  writeFileSync(
    directive.captureAttestation,
    canonical({
      attestationBase64: attestationBytes.toString("base64"),
      argv: process.argv.slice(1)
    })
  );
}
if (typeof directive.readyFile === "string") {
  writeFileSync(
    directive.readyFile,
    canonical({ childPid: process.pid })
  );
}
if (directive.blockAfterAttestation === true) {
  readFileSync(0);
}
if (Number.isSafeInteger(directive.failCode)) {
  fail(directive.failMessage, directive.failCode);
}
process.stdout.write(canonical({
  command: args[0],
  status: "verified-launcher"
}));
`;
}
