#!/usr/bin/env node
"use strict";

const invocationExecArgv = Array.from(process.execArgv);
const invocationNodeOptions = process.env.NODE_OPTIONS;
const invocationWorkingDirectory = process.cwd();

const { spawn, spawnSync } = require("node:child_process");
const {
  createHash,
  createPublicKey,
  randomBytes,
  verify: verifySignature
} = require("node:crypto");
const {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeSync
} = require("node:fs");
const { tmpdir } = require("node:os");
const {
  dirname,
  isAbsolute,
  join,
  resolve
} = require("node:path");
const { TextDecoder } = require("node:util");

const LAUNCHER_PATH = "tools/final-50-trusted-launcher.cjs";
const SELECTOR_PATH = "tools/final-50-selector.mjs";
const VALIDATOR_PATH =
  "tools/final-50-release-gate/final50-validator.mjs";
const DEPENDENCY_BUNDLE_PROTOCOL =
  "omega-final-50-selector-dependency-bundle/v1";
const AUTHORIZATION_PROTOCOL =
  "omega-final-50-release-authorization/v1";
const ATTESTATION_PROTOCOL =
  "omega-final-50-trusted-launcher-attestation/v1";
const CHILD_ARGV_PROTOCOL =
  "omega-final-50-trusted-launcher-child-argv/v1";
const MAX_RELEASE_AUTHORIZATION_BYTES = 64 * 1024;
const MAX_CAMPAIGN_ID_CHARACTERS = 128;
const SHA256 = /^[0-9a-f]{64}$/;
const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TRUST_OPTIONS = Object.freeze([
  "--trusted-launcher-sha256",
  "--trusted-node-sha256",
  "--trusted-repository-path",
  "--trusted-release-git-commit",
  "--trusted-release-git-tree",
  "--trusted-selector-sha256",
  "--release-authorization",
  "--release-authorization-authority-spki",
  "--trusted-release-authorization-authority-fingerprint-sha256"
]);
const SELECTOR_TRUST_OPTIONS = Object.freeze([
  "--trusted-launcher-sha256",
  "--trusted-node-sha256",
  "--trusted-repository-path",
  "--trusted-release-git-commit",
  "--trusted-release-git-tree",
  "--trusted-selector-sha256",
  "--release-authorization",
  "--release-authorization-authority-spki",
  "--trusted-release-authorization-authority-fingerprint-sha256",
  "--trusted-launcher-attestation-fd"
]);
const DEPRECATED_SELECTOR_ROOT_OPTIONS = Object.freeze([
  "--trusted-campaign-id",
  "--trusted-source-lock-set-sha256",
  "--trusted-registry-public-key-fingerprint-sha256",
  "--trusted-policy-sha256",
  "--trusted-build-artifact-sha256",
  "--trusted-model-config-sha256",
  "--trusted-composition-sha256",
  "--trusted-tool-inventory-sha256"
]);
const SELECTOR_OPERATIONAL_OPTIONS = Object.freeze({
  precommit: Object.freeze([
    "--artifact-index"
  ]),
  select: Object.freeze([
    "--artifact-index",
    "--precommitment",
    "--precommit-publication-receipt",
    "--selection-entropy",
    "--selection-issuance-receipt",
    "--registry-public-key-spki"
  ])
});
const AUTHORIZATION_FIELDS = Object.freeze([
  "protocol", "statement", "signature"
]);
const AUTHORIZATION_STATEMENT_FIELDS = Object.freeze([
  "campaignId",
  "launcherSha256",
  "nodeSha256",
  "releaseGitCommit",
  "releaseGitTree",
  "selectorSha256",
  "sourceLockSetSha256",
  "registryPublicKeyFingerprintSha256",
  "registryRootIdentitySha256",
  "policySha256",
  "buildArtifactSha256",
  "modelConfigSha256",
  "compositionSha256",
  "toolInventorySha256",
  "authorityKeyFingerprintSha256",
  "authorizedAt"
]);
const TERMINATION_SIGNALS = Object.freeze(["SIGHUP", "SIGINT", "SIGTERM"]);

let activePrivateRoot;
let activeSelectorChild;
let handlingTerminationSignal = false;
const terminationHandlers = new Map();

class LauncherError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "LauncherError";
    this.exitCode = exitCode;
  }
}

function usage() {
  return [
    "Usage:",
    "  node tools/final-50-trusted-launcher.cjs",
    "    --trusted-launcher-sha256 <sha256>",
    "    --trusted-node-sha256 <sha256>",
    "    --trusted-repository-path <absolute-path>",
    "    --trusted-release-git-commit <object-id>",
    "    --trusted-release-git-tree <object-id>",
    "    --trusted-selector-sha256 <sha256>",
    "    --release-authorization <canonical-signed-json>",
    "    --release-authorization-authority-spki <ed25519-der-spki>",
    "    --trusted-release-authorization-authority-fingerprint-sha256 <sha256>",
    "    -- precommit --artifact-index <file>",
    "  Or use these arguments after --:",
    "    select --artifact-index <file> --precommitment <file>",
    "      --precommit-publication-receipt <file>",
    "      --selection-entropy <file> --selection-issuance-receipt <file>",
    "      --registry-public-key-spki <file>",
    "",
    "Bootstrap trust and authorization arguments are injected by this launcher",
    "and must not be repeated after --. Loose root flags are forbidden; every",
    "release root comes from the signed authorization. The supervisor must",
    "start this file without Node preloads, loaders, or process.execArgv flags."
  ].join("\n");
}

function assertPristineInvocation() {
  if (typeof invocationNodeOptions === "string"
    && invocationNodeOptions.length > 0) {
    throw new LauncherError("NODE_OPTIONS must be empty");
  }
  if (invocationExecArgv.length > 0) {
    throw new LauncherError(
      "process.execArgv must be empty; Node injection flags are forbidden"
    );
  }
}

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === "--help") {
    return { help: true };
  }
  const separator = argv.indexOf("--");
  if (separator < 0) {
    throw new LauncherError(
      "CLI argument error: a single -- must separate bootstrap trust arguments "
        + "from selector arguments",
      64
    );
  }
  if (argv.indexOf("--", separator + 1) >= 0) {
    throw new LauncherError(
      "CLI argument error: the -- separator may appear only once",
      64
    );
  }
  const bootstrapArguments = argv.slice(0, separator);
  const selectorArguments = argv.slice(separator + 1);
  if (bootstrapArguments.length % 2 !== 0) {
    throw new LauncherError(
      "CLI argument error: every bootstrap trust option needs one value",
      64
    );
  }
  if (selectorArguments.length === 0) {
    throw new LauncherError(
      "CLI argument error: selector arguments are required after --",
      64
    );
  }

  const values = Object.create(null);
  for (let index = 0; index < bootstrapArguments.length; index += 2) {
    const option = bootstrapArguments[index];
    const value = bootstrapArguments[index + 1];
    if (!TRUST_OPTIONS.includes(option)) {
      throw new LauncherError(
        `CLI argument error: unknown bootstrap option ${option}`,
        64
      );
    }
    if (values[option] !== undefined) {
      throw new LauncherError(
        `CLI argument error: duplicate bootstrap option ${option}`,
        64
      );
    }
    if (value.length === 0) {
      throw new LauncherError(
        `CLI argument error: ${option} cannot be empty`,
        64
      );
    }
    values[option] = value;
  }
  for (const option of TRUST_OPTIONS) {
    if (values[option] === undefined) {
      throw new LauncherError(
        `CLI argument error: missing ${option}`,
        64
      );
    }
  }
  validateSelectorArguments(selectorArguments);

  return {
    help: false,
    launcherSha256: values["--trusted-launcher-sha256"],
    nodeSha256: values["--trusted-node-sha256"],
    repositoryPath: values["--trusted-repository-path"],
    commit: values["--trusted-release-git-commit"],
    tree: values["--trusted-release-git-tree"],
    selectorSha256: values["--trusted-selector-sha256"],
    authorizationPath: values["--release-authorization"],
    authorizationAuthoritySpkiPath:
      values["--release-authorization-authority-spki"],
    authorizationAuthorityFingerprintSha256:
      values[
        "--trusted-release-authorization-authority-fingerprint-sha256"
      ],
    selectorArguments
  };
}

function validateSelectorArguments(selectorArguments) {
  const command = selectorArguments[0];
  if (!Object.hasOwn(SELECTOR_OPERATIONAL_OPTIONS, command)) {
    throw new LauncherError(
      "CLI argument error: selector command must be precommit or select",
      64
    );
  }
  const required = SELECTOR_OPERATIONAL_OPTIONS[command];
  if ((selectorArguments.length - 1) % 2 !== 0) {
    throw new LauncherError(
      "CLI argument error: selector operational options need one value",
      64
    );
  }
  const seen = new Set();
  for (let index = 1; index < selectorArguments.length; index += 2) {
    const option = selectorArguments[index];
    const value = selectorArguments[index + 1];
    if (SELECTOR_TRUST_OPTIONS.includes(option)) {
      throw new LauncherError(
        `CLI argument error: ${option} is bootstrap-owned and forbidden `
          + "after --",
        64
      );
    }
    if (DEPRECATED_SELECTOR_ROOT_OPTIONS.includes(option)) {
      throw new LauncherError(
        `CLI argument error: deprecated loose root ${option} is forbidden `
          + "after --; use the signed release authorization",
        64
      );
    }
    if (!required.includes(option)) {
      throw new LauncherError(
        `CLI argument error: ${option} is not an operational ${command} option`,
        64
      );
    }
    if (seen.has(option)) {
      throw new LauncherError(
        `CLI argument error: duplicate selector option ${option}`,
        64
      );
    }
    if (value.length === 0) {
      throw new LauncherError(
        `CLI argument error: ${option} cannot be empty`,
        64
      );
    }
    seen.add(option);
  }
  for (const option of required) {
    if (!seen.has(option)) {
      throw new LauncherError(
        `CLI argument error: missing selector option ${option}`,
        64
      );
    }
  }
}

function validateTrustArguments(input) {
  if (!SHA256.test(input.launcherSha256)) {
    throw new LauncherError(
      "trusted launcher SHA-256 must be 64 lowercase hexadecimal characters"
    );
  }
  if (!SHA256.test(input.nodeSha256)) {
    throw new LauncherError(
      "trusted Node SHA-256 must be 64 lowercase hexadecimal characters"
    );
  }
  if (!SHA256.test(input.selectorSha256)) {
    throw new LauncherError(
      "trusted selector SHA-256 must be 64 lowercase hexadecimal characters"
    );
  }
  if (!SHA256.test(input.authorizationAuthorityFingerprintSha256)) {
    throw new LauncherError(
      "trusted release-authorization authority fingerprint must be "
        + "64 lowercase hexadecimal characters"
    );
  }
  if (!GIT_OBJECT_ID.test(input.commit)) {
    throw new LauncherError(
      "trusted release Git commit must be a complete lowercase object ID"
    );
  }
  if (!GIT_OBJECT_ID.test(input.tree)) {
    throw new LauncherError(
      "trusted release Git tree must be a complete lowercase object ID"
    );
  }
  if (input.commit.length !== input.tree.length) {
    throw new LauncherError(
      "trusted release Git commit and tree must use the same object format"
    );
  }
  if (!isAbsolute(input.repositoryPath)) {
    throw new LauncherError(
      "trusted repository path must be absolute"
    );
  }
  if (!isAbsolute(input.authorizationPath)
    || !isAbsolute(input.authorizationAuthoritySpkiPath)) {
    throw new LauncherError(
      "release authorization and authority SPKI paths must be absolute"
    );
  }
  const repositoryPath = realpathSync.native(resolve(input.repositoryPath));
  const repositoryStat = statSync(repositoryPath);
  if (!repositoryStat.isDirectory()) {
    throw new LauncherError(
      "trusted repository path must resolve to a directory"
    );
  }
  return {
    ...input,
    repositoryPath,
    authorizationPath:
      realpathSync.native(resolve(input.authorizationPath)),
    authorizationAuthoritySpkiPath:
      realpathSync.native(resolve(input.authorizationAuthoritySpkiPath))
  };
}

function hashRegularFile(path) {
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY | noFollow);
    const identity = fstatSync(descriptor, { bigint: true });
    if (!identity.isFile()) {
      throw new LauncherError("verified Node executable is not a regular file");
    }
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const length = readSync(
        descriptor, buffer, 0, buffer.length, null
      );
      if (length === 0) break;
      digest.update(buffer.subarray(0, length));
    }
    return { sha256: digest.digest("hex"), identity };
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function verifyLauncherSource(expectedSha256, firstIdentity) {
  if (!SHA256.test(expectedSha256)) {
    throw new LauncherError(
      "trusted launcher SHA-256 must be 64 lowercase hexadecimal characters"
    );
  }
  if (!isAbsolute(__filename) || !lstatSync(__filename).isFile()) {
    throw new LauncherError(
      "__filename must be an absolute regular launcher source file"
    );
  }
  const verified = hashRegularFile(__filename);
  if (verified.sha256 !== expectedSha256) {
    throw new LauncherError(
      "trusted launcher SHA-256 does not match exact __filename bytes"
    );
  }
  if (firstIdentity !== undefined
    && !sameFileIdentity(firstIdentity, verified.identity)) {
    throw new LauncherError(
      "verified launcher source changed during bootstrap"
    );
  }
  return verified;
}

function readTrustedRegularFile(path, label, maximumBytes) {
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let descriptor;
  try {
    if (!lstatSync(path).isFile()) {
      throw new LauncherError(`${label} must be a regular file`);
    }
    descriptor = openSync(path, constants.O_RDONLY | noFollow);
    const identity = fstatSync(descriptor, { bigint: true });
    if (!identity.isFile()) {
      throw new LauncherError(`${label} must be a regular file`);
    }
    const chunks = [];
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      const length = readSync(
        descriptor, buffer, 0, buffer.length, null
      );
      if (length === 0) break;
      total += length;
      if (total > maximumBytes) {
        throw new LauncherError(`${label} exceeds its size limit`);
      }
      chunks.push(Buffer.from(buffer.subarray(0, length)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function exactFields(value, expected, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new LauncherError(`${label} must be an object`);
  }
  const actual = Object.keys(value).sort(compareText);
  const required = [...expected].sort(compareText);
  if (canonicalJson(actual) !== canonicalJson(required)) {
    throw new LauncherError(
      `${label} must contain exactly ${required.join(", ")}`
    );
  }
}

function decodeCanonicalJson(bytesValue, label) {
  let text;
  let value;
  try {
    text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true
    }).decode(bytesValue);
    value = JSON.parse(text);
  } catch {
    throw new LauncherError(`${label} is not valid UTF-8 JSON`);
  }
  if (canonicalJson(value) !== text) {
    throw new LauncherError(`${label} must use exact canonical JSON`);
  }
  return value;
}

function strictBase64(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new LauncherError(`${label} must be nonempty base64`);
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) {
    throw new LauncherError(`${label} must use strict canonical base64`);
  }
  return decoded;
}

function verifyReleaseAuthorization(input) {
  const authorizationBytes = readTrustedRegularFile(
    input.authorizationPath,
    "release authorization",
    MAX_RELEASE_AUTHORIZATION_BYTES
  );
  const authoritySpkiBytes = readTrustedRegularFile(
    input.authorizationAuthoritySpkiPath,
    "release-authorization authority SPKI",
    16 * 1024
  );
  const authorityFingerprint = createHash("sha256")
    .update(authoritySpkiBytes)
    .digest("hex");
  if (authorityFingerprint
    !== input.authorizationAuthorityFingerprintSha256) {
    throw new LauncherError(
      "release-authorization authority SPKI does not match the externally "
        + "trusted fingerprint"
    );
  }

  let authorityKey;
  try {
    authorityKey = createPublicKey({
      key: authoritySpkiBytes,
      format: "der",
      type: "spki"
    });
  } catch {
    throw new LauncherError(
      "release-authorization authority SPKI is invalid"
    );
  }
  if (authorityKey.asymmetricKeyType !== "ed25519") {
    throw new LauncherError(
      "release-authorization authority key must be Ed25519"
    );
  }
  const canonicalSpki = authorityKey.export({
    format: "der",
    type: "spki"
  });
  if (!Buffer.from(canonicalSpki).equals(authoritySpkiBytes)) {
    throw new LauncherError(
      "release-authorization authority SPKI must use canonical DER"
    );
  }

  const authorization = decodeCanonicalJson(
    authorizationBytes,
    "release authorization"
  );
  exactFields(
    authorization,
    AUTHORIZATION_FIELDS,
    "release authorization"
  );
  if (authorization.protocol !== AUTHORIZATION_PROTOCOL) {
    throw new LauncherError(
      "release authorization uses an unsupported protocol"
    );
  }
  exactFields(
    authorization.statement,
    AUTHORIZATION_STATEMENT_FIELDS,
    "release authorization statement"
  );
  const statement = authorization.statement;
  const signature = strictBase64(
    authorization.signature,
    "release authorization signature"
  );
  if (signature.length !== 64 || !verifySignature(
    null,
    Buffer.from(canonicalJson({
      protocol: authorization.protocol,
      statement
    }), "utf8"),
    authorityKey,
    signature
  )) {
    throw new LauncherError(
      "release authorization signature verification failed"
    );
  }

  const signedRoots = {
    launcherSha256: input.launcherSha256,
    nodeSha256: input.nodeSha256,
    releaseGitCommit: input.commit,
    releaseGitTree: input.tree,
    selectorSha256: input.selectorSha256
  };
  for (const [field, actual] of Object.entries(signedRoots)) {
    if (statement[field] !== actual) {
      throw new LauncherError(
        `release authorization ${field} does not match the trusted invocation`
      );
    }
  }
  if (statement.authorityKeyFingerprintSha256
    !== input.authorizationAuthorityFingerprintSha256) {
    throw new LauncherError(
      "release authorization authority fingerprint does not match the "
        + "externally trusted authority"
    );
  }
  if (typeof statement.authorizedAt !== "string"
    || Number.isNaN(Date.parse(statement.authorizedAt))
    || new Date(statement.authorizedAt).toISOString()
      !== statement.authorizedAt) {
    throw new LauncherError(
      "release authorization authorizedAt must be canonical UTC time"
    );
  }
  for (const field of [
    "launcherSha256",
    "nodeSha256",
    "selectorSha256",
    "sourceLockSetSha256",
    "registryPublicKeyFingerprintSha256",
    "registryRootIdentitySha256",
    "policySha256",
    "buildArtifactSha256",
    "modelConfigSha256",
    "compositionSha256",
    "toolInventorySha256",
    "authorityKeyFingerprintSha256"
  ]) {
    if (!SHA256.test(statement[field])) {
      throw new LauncherError(
        `release authorization ${field} must be a SHA-256 digest`
      );
    }
  }
  if (!GIT_OBJECT_ID.test(statement.releaseGitCommit)
    || !GIT_OBJECT_ID.test(statement.releaseGitTree)
    || statement.releaseGitCommit.length
      !== statement.releaseGitTree.length) {
    throw new LauncherError(
      "release authorization Git roots must be complete matching object IDs"
    );
  }
  if (typeof statement.campaignId !== "string"
    || statement.campaignId.length > MAX_CAMPAIGN_ID_CHARACTERS
    || !/^[a-z0-9][a-z0-9._+/:@-]*$/i.test(statement.campaignId)) {
    throw new LauncherError(
      "release authorization campaignId must be normalized and at most "
        + `${MAX_CAMPAIGN_ID_CHARACTERS} characters`
    );
  }
  return {
    artifactBytes: authorizationBytes,
    artifactSha256: createHash("sha256")
      .update(authorizationBytes)
      .digest("hex"),
    authoritySpkiBytes,
    statement
  };
}

function verifyNodeExecutable(expectedSha256, firstIdentity) {
  const executablePath = realpathSync.native(process.execPath);
  if (!isAbsolute(executablePath)) {
    throw new LauncherError("process.execPath must resolve to an absolute path");
  }
  const pathStat = lstatSync(executablePath);
  if (!pathStat.isFile()) {
    throw new LauncherError(
      "process.execPath must resolve directly to a regular file"
    );
  }
  const verified = hashRegularFile(executablePath);
  if (verified.sha256 !== expectedSha256) {
    throw new LauncherError(
      "trusted Node SHA-256 does not match exact process.execPath bytes"
    );
  }
  if (firstIdentity !== undefined
    && !sameFileIdentity(firstIdentity, verified.identity)) {
    throw new LauncherError(
      "verified Node executable changed during bootstrap"
    );
  }
  return {
    executablePath,
    identity: verified.identity
  };
}

function sameFileIdentity(left, right) {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

function findSystemGit() {
  const candidates = process.platform === "darwin"
    ? ["/usr/bin/git"]
    : process.platform === "linux"
      ? ["/usr/bin/git", "/bin/git"]
      : [];
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      const resolved = realpathSync.native(candidate);
      if (lstatSync(resolved).isFile()) return resolved;
    } catch {
      // Continue to the next fixed system path.
    }
  }
  throw new LauncherError(
    "a fixed system Git executable is required on this platform"
  );
}

function gitEnvironment(objectIdLength, gitPath) {
  const environment = {
    PATH: dirname(gitPath),
    HOME: "/nonexistent",
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    GIT_CONFIG: "/dev/null",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: objectIdLength === 64 ? "2" : "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0"
  };
  if (objectIdLength === 64) {
    environment.GIT_CONFIG_KEY_0 = "core.repositoryFormatVersion";
    environment.GIT_CONFIG_VALUE_0 = "1";
    environment.GIT_CONFIG_KEY_1 = "extensions.objectFormat";
    environment.GIT_CONFIG_VALUE_1 = "sha256";
  }
  return environment;
}

function runGit(context, arguments_) {
  const result = spawnSync(
    context.gitPath,
    [
      "--no-replace-objects",
      "-C",
      context.repositoryPath,
      ...arguments_
    ],
    {
      encoding: null,
      env: context.environment,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  if (result.error || result.status !== 0 || result.signal !== null) {
    throw new LauncherError(
      "could not resolve required objects from the trusted Git store"
    );
  }
  return Buffer.from(result.stdout);
}

function verifyGitObject(type, objectId, bytes) {
  const algorithm = objectId.length === 64 ? "sha256" : "sha1";
  const header = Buffer.from(`${type} ${bytes.length}\0`, "utf8");
  const actual = createHash(algorithm)
    .update(header)
    .update(bytes)
    .digest("hex");
  if (actual !== objectId) {
    throw new LauncherError(
      `trusted Git ${type} bytes do not match object ID`
    );
  }
}

function exactGitType(context, objectId, expectedType) {
  const actual = runGit(context, ["cat-file", "-t", objectId])
    .toString("ascii")
    .trim();
  if (actual !== expectedType) {
    throw new LauncherError(
      `trusted release Git object must resolve to a ${expectedType}`
    );
  }
}

function parseGitTreeEntries(treeBytes, objectIdBytes) {
  const entries = [];
  let offset = 0;
  while (offset < treeBytes.length) {
    const space = treeBytes.indexOf(0x20, offset);
    const nul = space < 0 ? -1 : treeBytes.indexOf(0x00, space + 1);
    const objectEnd = nul + 1 + objectIdBytes;
    if (space <= offset
      || nul <= space + 1
      || objectEnd > treeBytes.length) {
      throw new LauncherError("trusted Git tree bytes are malformed");
    }
    const mode = treeBytes.subarray(offset, space).toString("ascii");
    const name = treeBytes.subarray(space + 1, nul);
    if (!/^[0-7]{5,6}$/.test(mode)
      || name.length === 0
      || name.includes(0x2f)) {
      throw new LauncherError("trusted Git tree bytes are malformed");
    }
    entries.push({
      mode,
      name,
      objectId: treeBytes
        .subarray(nul + 1, objectEnd)
        .toString("hex")
    });
    offset = objectEnd;
  }
  return entries;
}

function readTreeBlob(context, tree, path) {
  const components = path.split("/");
  const objectIdBytes = tree.length / 2;
  let currentTree = tree;
  for (let index = 0; index < components.length; index += 1) {
    const treeBytes = runGit(context, ["cat-file", "tree", currentTree]);
    verifyGitObject("tree", currentTree, treeBytes);
    const expectedName = Buffer.from(components[index], "utf8");
    const matches = parseGitTreeEntries(treeBytes, objectIdBytes)
      .filter((entry) => entry.name.equals(expectedName));
    if (matches.length === 0) {
      throw new LauncherError(
        `trusted release tree is missing regular file ${path}`
      );
    }
    if (matches.length !== 1) {
      throw new LauncherError(
        `trusted release tree must contain exactly one ${path}`
      );
    }
    const entry = matches[0];
    const final = index === components.length - 1;
    if (!final) {
      if (entry.mode !== "40000") {
        throw new LauncherError(
          `trusted release tree path for ${path} must contain only trees`
        );
      }
      currentTree = entry.objectId;
      continue;
    }
    if (!["100644", "100755"].includes(entry.mode)) {
      throw new LauncherError(
        `trusted release tree entry for ${path} must be a regular blob`
      );
    }
    const bytes = runGit(context, ["cat-file", "blob", entry.objectId]);
    verifyGitObject("blob", entry.objectId, bytes);
    return bytes;
  }
  throw new LauncherError(
    `trusted release tree is missing regular file ${path}`
  );
}

function loadTrustedDependencyBundle(input, gitPath) {
  const context = {
    gitPath,
    repositoryPath: input.repositoryPath,
    environment: gitEnvironment(input.commit.length, gitPath)
  };
  exactGitType(context, input.commit, "commit");
  const commitBytes = runGit(context, ["cat-file", "commit", input.commit]);
  verifyGitObject("commit", input.commit, commitBytes);
  const firstNewline = commitBytes.indexOf(0x0a);
  const firstLine = commitBytes
    .subarray(0, firstNewline < 0 ? commitBytes.length : firstNewline)
    .toString("ascii");
  if (firstLine !== `tree ${input.tree}`) {
    throw new LauncherError(
      "trusted release Git commit does not resolve to the trusted tree"
    );
  }

  exactGitType(context, input.tree, "tree");
  const treeBytes = runGit(context, ["cat-file", "tree", input.tree]);
  verifyGitObject("tree", input.tree, treeBytes);
  const launcherBytes = readTreeBlob(
    context,
    input.tree,
    LAUNCHER_PATH
  );
  const releaseLauncherSha256 = createHash("sha256")
    .update(launcherBytes)
    .digest("hex");
  if (releaseLauncherSha256 !== input.launcherSha256
    || releaseLauncherSha256 !== input.launcherVerification.sha256) {
    throw new LauncherError(
      "trusted release launcher blob SHA-256 does not match "
      + "the signed and executing launcher"
    );
  }
  const entries = [
    {
      path: SELECTOR_PATH,
      bytes: readTreeBlob(context, input.tree, SELECTOR_PATH)
    },
    {
      path: VALIDATOR_PATH,
      bytes: readTreeBlob(context, input.tree, VALIDATOR_PATH)
    }
  ];
  const bundle = {
    protocol: DEPENDENCY_BUNDLE_PROTOCOL,
    files: entries
      .slice()
      .sort((left, right) => compareText(left.path, right.path))
      .map(({ path, bytes }) => ({
        path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytesBase64: bytes.toString("base64")
      }))
  };
  const bundleBytes = Buffer.from(canonicalJson(bundle), "utf8");
  const selectorSha256 = createHash("sha256")
    .update(bundleBytes)
    .digest("hex");
  if (selectorSha256 !== input.selectorSha256) {
    throw new LauncherError(
      "trusted selector SHA-256 does not match the Git dependency bundle"
    );
  }
  return { entries, gitEnvironment: context.environment };
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) {
    throw new LauncherError("dependency bundle is not canonically encodable");
  }
  return encoded;
}

function compareText(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function writeExclusive(path, bytes) {
  const noFollow = constants.O_NOFOLLOW ?? 0;
  const descriptor = openSync(
    path,
    constants.O_WRONLY
      | constants.O_CREAT
      | constants.O_EXCL
      | noFollow,
    0o400
  );
  try {
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(
        descriptor,
        bytes,
        offset,
        bytes.length - offset,
        null
      );
    }
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  chmodSync(path, 0o400);
  const written = hashRegularFile(path);
  const expected = createHash("sha256").update(bytes).digest("hex");
  if (written.sha256 !== expected) {
    throw new LauncherError("private checkout file verification failed");
  }
}

function copyVerifiedNodeExecutable(
  sourcePath,
  destination,
  expectedSha256,
  expectedIdentity
) {
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let source;
  let target;
  try {
    source = openSync(sourcePath, constants.O_RDONLY | noFollow);
    const sourceIdentity = fstatSync(source, { bigint: true });
    if (!sourceIdentity.isFile()
      || !sameFileIdentity(sourceIdentity, expectedIdentity)) {
      throw new LauncherError(
        "verified Node executable changed during bootstrap"
      );
    }
    target = openSync(
      destination,
      constants.O_WRONLY
        | constants.O_CREAT
        | constants.O_EXCL
        | noFollow,
      0o500
    );
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const length = readSync(source, buffer, 0, buffer.length, null);
      if (length === 0) break;
      digest.update(buffer.subarray(0, length));
      let offset = 0;
      while (offset < length) {
        const written = writeSync(
          target,
          buffer,
          offset,
          length - offset,
          null
        );
        if (written === 0) {
          throw new LauncherError(
            "could not materialize the verified Node executable"
          );
        }
        offset += written;
      }
    }
    fsyncSync(target);
    if (digest.digest("hex") !== expectedSha256) {
      throw new LauncherError(
        "verified Node executable changed while being materialized"
      );
    }
  } finally {
    if (target !== undefined) closeSync(target);
    if (source !== undefined) closeSync(source);
  }
  chmodSync(destination, 0o500);
  if (hashRegularFile(destination).sha256 !== expectedSha256) {
    throw new LauncherError(
      "private Node executable verification failed"
    );
  }
}

function materializePrivateCheckout(
  entries,
  nodeVerification,
  nodeSha256,
  authorization
) {
  const temporaryParent = realpathSync.native(tmpdir());
  let root;
  try {
    root = mkdtempSync(join(temporaryParent, "omega-final50-launcher-"));
    chmodSync(root, 0o700);
    const checkout = join(root, "checkout");
    const home = join(root, "home");
    const temporary = join(root, "tmp");
    const runtime = join(root, "runtime");
    const runtimeBin = join(runtime, "bin");
    const authorizationDirectory = join(root, "authorization");
    mkdirSync(checkout, { mode: 0o700 });
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(temporary, { mode: 0o700 });
    mkdirSync(runtime, { mode: 0o700 });
    mkdirSync(runtimeBin, { mode: 0o700 });
    mkdirSync(authorizationDirectory, { mode: 0o700 });
    for (const { path, bytes } of entries) {
      const destination = join(checkout, path);
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      writeExclusive(destination, bytes);
    }
    const executablePath = join(runtimeBin, "node");
    copyVerifiedNodeExecutable(
      nodeVerification.executablePath,
      executablePath,
      nodeSha256,
      nodeVerification.identity
    );
    const authorizationPath = join(
      authorizationDirectory,
      "release-authorization.json"
    );
    const authorizationAuthoritySpkiPath = join(
      authorizationDirectory,
      "authority.spki"
    );
    writeExclusive(authorizationPath, authorization.artifactBytes);
    writeExclusive(
      authorizationAuthoritySpkiPath,
      authorization.authoritySpkiBytes
    );
    const sourceLibraryDirectory = resolve(
      dirname(nodeVerification.executablePath),
      "../lib"
    );
    try {
      if (statSync(sourceLibraryDirectory).isDirectory()) {
        symlinkSync(sourceLibraryDirectory, join(runtime, "lib"), "dir");
      }
    } catch {
      // Self-contained and absolute-library Node builds need no sibling lib.
    }
    return {
      root,
      checkout,
      home,
      temporary,
      executablePath,
      authorizationPath,
      authorizationAuthoritySpkiPath,
      selectorPath: join(checkout, SELECTOR_PATH)
    };
  } catch (error) {
    if (root !== undefined) {
      rmSync(root, {
        force: true,
        maxRetries: 3,
        recursive: true,
        retryDelay: 20
      });
    }
    throw error;
  }
}

function childEnvironment(input, gitPath, privateState) {
  return {
    ...gitEnvironment(input.commit.length, gitPath),
    HOME: privateState.home,
    TMPDIR: privateState.temporary,
    OMEGA_FINAL50_TRUSTED_LAUNCHER_ATTESTATION_FD: "3"
  };
}

function selectorArguments(input, privateState) {
  return [
    ...input.selectorArguments,
    "--trusted-launcher-sha256",
    input.launcherSha256,
    "--trusted-node-sha256",
    input.nodeSha256,
    "--trusted-repository-path",
    input.repositoryPath,
    "--trusted-release-git-commit",
    input.commit,
    "--trusted-release-git-tree",
    input.tree,
    "--trusted-selector-sha256",
    input.selectorSha256,
    "--release-authorization",
    privateState.authorizationPath,
    "--release-authorization-authority-spki",
    privateState.authorizationAuthoritySpkiPath,
    "--trusted-release-authorization-authority-fingerprint-sha256",
    input.authorizationAuthorityFingerprintSha256,
    "--trusted-launcher-attestation-fd",
    "3"
  ];
}

function childArgvSha256(childArgv) {
  return createHash("sha256")
    .update(`${CHILD_ARGV_PROTOCOL}\n`, "utf8")
    .update(canonicalJson(childArgv), "utf8")
    .digest("hex");
}

function launcherAttestationBytes(input, childPid, childArgv) {
  return Buffer.from(canonicalJson({
    protocol: ATTESTATION_PROTOCOL,
    nonceHex: randomBytes(32).toString("hex"),
    authorizationSha256: input.authorization.artifactSha256,
    launcherSha256: input.launcherSha256,
    nodeSha256: input.nodeSha256,
    releaseGitCommit: input.commit,
    releaseGitTree: input.tree,
    selectorSha256: input.selectorSha256,
    parentPid: process.pid,
    childPid,
    childArgvSha256: childArgvSha256(childArgv)
  }), "utf8");
}

function forward(stream, destination) {
  return new Promise((resolveForward, rejectForward) => {
    stream.once("error", rejectForward);
    stream.once("end", resolveForward);
    stream.pipe(destination, { end: false });
  });
}

function writeAttestation(stream, bytesValue) {
  return new Promise((resolveWrite, rejectWrite) => {
    stream.once("error", rejectWrite);
    stream.end(bytesValue, resolveWrite);
  });
}

function removePrivateRoot(root, suppressErrors = false) {
  if (root === undefined) return;
  try {
    rmSync(root, {
      force: true,
      maxRetries: 3,
      recursive: true,
      retryDelay: 20
    });
  } catch (error) {
    if (!suppressErrors) throw error;
  }
}

function reraiseSignal(signal) {
  const handler = terminationHandlers.get(signal);
  if (handler !== undefined) {
    process.removeListener(signal, handler);
  }
  process.kill(process.pid, signal);
}

function handleTerminationSignal(signal) {
  if (handlingTerminationSignal) return;
  handlingTerminationSignal = true;
  try {
    if (activeSelectorChild !== undefined
      && activeSelectorChild.exitCode === null
      && activeSelectorChild.signalCode === null) {
      try {
        activeSelectorChild.kill(signal);
      } catch {
        // Best effort before the launcher re-raises the supervisor signal.
      }
    }
    removePrivateRoot(activePrivateRoot, true);
    activePrivateRoot = undefined;
  } finally {
    reraiseSignal(signal);
  }
}

function installTerminationHandlers() {
  for (const signal of TERMINATION_SIGNALS) {
    const handler = () => handleTerminationSignal(signal);
    terminationHandlers.set(signal, handler);
    process.once(signal, handler);
  }
}

function uninstallTerminationHandlers() {
  for (const [signal, handler] of terminationHandlers) {
    process.removeListener(signal, handler);
  }
  terminationHandlers.clear();
}

async function spawnSelector(
  executablePath,
  input,
  gitPath,
  privateState
) {
  const childArguments = selectorArguments(input, privateState);
  const childArgv = [privateState.selectorPath, ...childArguments];
  const child = spawn(
    executablePath,
    childArgv,
    {
      cwd: invocationWorkingDirectory,
      env: childEnvironment(input, gitPath, privateState),
      stdio: ["inherit", "pipe", "pipe", "pipe"]
    }
  );
  activeSelectorChild = child;
  const spawned = new Promise((resolveSpawn, rejectSpawn) => {
    child.once("spawn", resolveSpawn);
    child.once("error", rejectSpawn);
  });
  const close = new Promise((resolveClose, rejectClose) => {
    child.once("error", rejectClose);
    child.once("close", (code, signal) => {
      resolveClose({ code, signal });
    });
  });
  try {
    await spawned;
    if (!Number.isSafeInteger(child.pid) || child.pid <= 0) {
      throw new LauncherError(
        "verified selector child PID is unavailable"
      );
    }
    const attestation = launcherAttestationBytes(
      input,
      child.pid,
      childArgv
    );
    const [outcome] = await Promise.all([
      close,
      writeAttestation(child.stdio[3], attestation),
      forward(child.stdout, process.stdout),
      forward(child.stderr, process.stderr)
    ]);
    return outcome;
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // The close promise below remains the source of process truth.
      }
    }
    try {
      await close;
    } catch {
      // Preserve the original forwarding/spawn error.
    }
    throw error;
  } finally {
    if (activeSelectorChild === child) activeSelectorChild = undefined;
  }
}

async function launch(input) {
  const firstNodeVerification = verifyNodeExecutable(input.nodeSha256);
  const gitPath = findSystemGit();
  const trustedBundle = loadTrustedDependencyBundle(input, gitPath);
  let privateState;
  try {
    privateState = materializePrivateCheckout(
      trustedBundle.entries,
      firstNodeVerification,
      input.nodeSha256,
      input.authorization
    );
    activePrivateRoot = privateState.root;
    verifyLauncherSource(
      input.launcherSha256,
      input.launcherVerification.identity
    );
    return await spawnSelector(
      privateState.executablePath,
      input,
      gitPath,
      privateState
    );
  } finally {
    if (privateState !== undefined) {
      if (activePrivateRoot === privateState.root) {
        activePrivateRoot = undefined;
      }
      removePrivateRoot(privateState.root);
    }
  }
}

async function main() {
  installTerminationHandlers();
  try {
    assertPristineInvocation();
    const parsed = parseArguments(process.argv.slice(2));
    if (parsed.help) {
      process.stdout.write(`${usage()}\n`);
      return;
    }
    const launcherVerification = verifyLauncherSource(
      parsed.launcherSha256
    );
    const validated = validateTrustArguments(parsed);
    const authorization = verifyReleaseAuthorization(validated);
    const input = {
      ...validated,
      authorization,
      launcherVerification
    };
    const outcome = await launch(input);
    if (outcome.signal !== null) {
      reraiseSignal(outcome.signal);
      return;
    }
    process.exitCode = outcome.code ?? 1;
  } finally {
    uninstallTerminationHandlers();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Final-50 trusted launcher: ${message}\n`);
  process.exitCode = error instanceof LauncherError ? error.exitCode : 1;
});
