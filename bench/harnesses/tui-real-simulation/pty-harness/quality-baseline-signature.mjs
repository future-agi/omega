import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as signBytes,
  timingSafeEqual,
  verify as verifyBytes,
} from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rm,
} from "node:fs/promises";
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const QUALITY_BASELINE_AUTHORITY_SCHEMA =
  "omega-tui-quality-baseline-public-authority/v1";
export const QUALITY_BASELINE_INPUTS_SCHEMA =
  "omega-tui-quality-baseline-inputs/v2";
export const QUALITY_BASELINE_MANIFEST_SCHEMA =
  "omega-tui-quality-baseline-signed-manifest/v1";
export const QUALITY_BASELINE_SIGNATURE_DOMAIN =
  "omega-tui-quality-baseline/signature/v1";
export const QUALITY_BASELINE_REQUIRED_CATEGORIES = Object.freeze([
  "browser",
  "coding",
  "research",
  "terminal",
  "tool-call",
  "tool-use",
]);

const PRIVATE_KEY_FILE = "private-key.pem";
const PUBLIC_KEY_FILE = "public-key.pem";
const PUBLIC_AUTHORITY_FILE = "authority.public.json";
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/u;
const KEY_ID = /^ed25519-sha256:[a-f0-9]{64}$/u;
const BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

export class QualityBaselineSignatureError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "QualityBaselineSignatureError";
    this.code = code;
  }
}

function failure(code, message, cause) {
  return new QualityBaselineSignatureError(
    code,
    message,
    cause === undefined ? undefined : { cause },
  );
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireText(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw failure("argument_invalid", `${label} must be a non-empty string.`);
  }
  return value;
}

/**
 * Serialize a JSON value with recursively sorted object keys.
 * Unsupported JavaScript values fail instead of being silently dropped.
 */
export function canonicalQualityBaselineJson(value) {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw failure("payload_invalid", "Canonical JSON cannot contain non-finite numbers.");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const entries = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) {
        throw failure("payload_invalid", "Canonical JSON cannot contain sparse arrays.");
      }
      entries.push(canonicalQualityBaselineJson(value[index]));
    }
    return `[${entries.join(",")}]`;
  }
  if (isRecord(value)) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw failure("payload_invalid", "Canonical JSON accepts only plain objects.");
    }
    const entries = Object.keys(value)
      .sort()
      .map((key) => (
        `${JSON.stringify(key)}:${canonicalQualityBaselineJson(value[key])}`
      ));
    return `{${entries.join(",")}}`;
  }
  throw failure(
    "payload_invalid",
    `Canonical JSON cannot contain values of type ${typeof value}.`,
  );
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function publicKeyDer(publicKey) {
  return publicKey.export({ type: "spki", format: "der" });
}

function authorityKeyId(publicKey) {
  return `ed25519-sha256:${sha256(publicKeyDer(publicKey))}`;
}

function sameBytes(left, right) {
  return left.length === right.length && timingSafeEqual(left, right);
}

function validateEd25519PublicKey(publicKey, label) {
  if (publicKey.asymmetricKeyType !== "ed25519") {
    throw failure("authority_invalid", `${label} must contain an Ed25519 public key.`);
  }
  return publicKey;
}

function validateQualityBaselinePayload(payload) {
  if (!isRecord(payload) || payload.schemaVersion !== QUALITY_BASELINE_INPUTS_SCHEMA) {
    throw failure(
      "payload_invalid",
      `The payload must use ${QUALITY_BASELINE_INPUTS_SCHEMA}.`,
    );
  }
  if (!isRecord(payload.population) || !isRecord(payload.population.categories)) {
    throw failure(
      "payload_invalid",
      "The quality baseline payload must contain population.categories.",
    );
  }
  for (const category of QUALITY_BASELINE_REQUIRED_CATEGORIES) {
    if (!isRecord(payload.population.categories[category])) {
      throw failure(
        "payload_invalid",
        `The quality baseline payload is missing category ${category}.`,
      );
    }
  }
  canonicalQualityBaselineJson(payload);
  return payload;
}

async function readRegularFile(path, label, options = {}) {
  let stats;
  try {
    stats = await lstat(path);
  } catch (cause) {
    throw failure("file_unavailable", `${label} is unavailable.`, cause);
  }
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw failure("file_invalid", `${label} must be a regular non-symlink file.`);
  }
  if (options.privateMode === true && (stats.mode & 0o777) !== 0o600) {
    throw failure("private_key_permissions", `${label} must have mode 0600.`);
  }
  if (stats.size > (options.maxBytes ?? MAX_JSON_BYTES)) {
    throw failure("file_too_large", `${label} exceeds the permitted size.`);
  }
  try {
    return await readFile(path);
  } catch (cause) {
    throw failure("file_unavailable", `${label} could not be read.`, cause);
  }
}

function parseJson(bytes, label) {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (cause) {
    throw failure("json_invalid", `${label} is not valid JSON.`, cause);
  }
}

async function writeExclusive(path, bytes, mode, existingCode, existingMessage) {
  let handle;
  try {
    handle = await open(
      path,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      mode,
    );
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await chmod(path, mode);
  } catch (cause) {
    if (handle !== undefined) await handle.close().catch(() => {});
    if (cause?.code === "EEXIST") throw failure(existingCode, existingMessage, cause);
    throw failure("write_failed", `Could not write ${basename(path)}.`, cause);
  }
}

function publicAuthorityDescriptor(publicKey) {
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  return {
    schemaVersion: QUALITY_BASELINE_AUTHORITY_SCHEMA,
    algorithm: "Ed25519",
    keyId: authorityKeyId(publicKey),
    publicKey: {
      format: "spki-pem",
      pem: publicKeyPem,
    },
  };
}

function parsePublicAuthority(value, label) {
  if (
    !isRecord(value)
    || value.schemaVersion !== QUALITY_BASELINE_AUTHORITY_SCHEMA
    || value.algorithm !== "Ed25519"
    || !KEY_ID.test(value.keyId ?? "")
    || !isRecord(value.publicKey)
    || value.publicKey.format !== "spki-pem"
    || typeof value.publicKey.pem !== "string"
  ) {
    throw failure("authority_invalid", `${label} is not a valid public authority descriptor.`);
  }
  let publicKey;
  try {
    publicKey = validateEd25519PublicKey(
      createPublicKey(value.publicKey.pem),
      label,
    );
  } catch (cause) {
    if (cause instanceof QualityBaselineSignatureError) throw cause;
    throw failure("authority_invalid", `${label} contains an invalid public key.`, cause);
  }
  if (authorityKeyId(publicKey) !== value.keyId) {
    throw failure("authority_invalid", `${label} key ID does not match its public key.`);
  }
  return {
    descriptor: publicAuthorityDescriptor(publicKey),
    publicKey,
  };
}

async function loadPublicAuthority(authorityPath) {
  const requested = resolve(requireText(authorityPath, "--authority"));
  let stats;
  try {
    stats = await lstat(requested);
  } catch (cause) {
    throw failure("file_unavailable", "The public authority is unavailable.", cause);
  }
  if (stats.isSymbolicLink()) {
    throw failure("file_invalid", "The public authority path must not be a symlink.");
  }
  const descriptorPath = stats.isDirectory()
    ? resolve(requested, PUBLIC_AUTHORITY_FILE)
    : requested;
  const bytes = await readRegularFile(
    descriptorPath,
    "The public authority descriptor",
  );
  return parsePublicAuthority(
    parseJson(bytes, "The public authority descriptor"),
    "The public authority descriptor",
  );
}

async function loadSigningAuthority(authorityDir) {
  const directory = resolve(requireText(authorityDir, "--authority-dir"));
  let directoryStats;
  try {
    directoryStats = await lstat(directory);
  } catch (cause) {
    throw failure("file_unavailable", "The signing authority directory is unavailable.", cause);
  }
  if (
    !directoryStats.isDirectory()
    || directoryStats.isSymbolicLink()
    || (directoryStats.mode & 0o077) !== 0
  ) {
    throw failure(
      "authority_invalid",
      "The signing authority must be an owner-only non-symlink directory.",
    );
  }

  const publicAuthority = await loadPublicAuthority(directory);
  const publicPem = await readRegularFile(
    resolve(directory, PUBLIC_KEY_FILE),
    "The authority public key",
    { maxBytes: 64 * 1024 },
  );
  const privatePem = await readRegularFile(
    resolve(directory, PRIVATE_KEY_FILE),
    "The authority private key",
    { maxBytes: 64 * 1024, privateMode: true },
  );

  let publicKey;
  let privateKey;
  try {
    publicKey = validateEd25519PublicKey(
      createPublicKey(publicPem),
      "The authority public key",
    );
    privateKey = createPrivateKey(privatePem);
  } catch (cause) {
    if (cause instanceof QualityBaselineSignatureError) throw cause;
    throw failure("authority_invalid", "The signing authority key material is invalid.", cause);
  }
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw failure("authority_invalid", "The authority private key must be Ed25519.");
  }

  const privatePublicKey = createPublicKey(privateKey);
  if (
    !sameBytes(publicKeyDer(publicKey), publicKeyDer(privatePublicKey))
    || !sameBytes(publicKeyDer(publicKey), publicKeyDer(publicAuthority.publicKey))
  ) {
    throw failure("authority_invalid", "The authority public and private keys do not match.");
  }
  return {
    descriptor: publicAuthority.descriptor,
    privateKey,
  };
}

function signingEnvelope(payload, payloadSha256, keyId) {
  return {
    schemaVersion: QUALITY_BASELINE_MANIFEST_SCHEMA,
    authority: {
      algorithm: "Ed25519",
      keyId,
    },
    payloadSchemaVersion: QUALITY_BASELINE_INPUTS_SCHEMA,
    payloadSha256,
    payload,
  };
}

function signingMessage(envelope) {
  const canonicalEnvelope = canonicalQualityBaselineJson(envelope);
  return Buffer.concat([
    Buffer.from(QUALITY_BASELINE_SIGNATURE_DOMAIN, "utf8"),
    Buffer.from([0]),
    Buffer.from(canonicalEnvelope, "utf8"),
  ]);
}

function decodeSignature(value) {
  if (
    typeof value !== "string"
    || value.length === 0
    || !BASE64.test(value)
  ) {
    throw failure("manifest_invalid", "The manifest signature is not canonical base64.");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== 64 || bytes.toString("base64") !== value) {
    throw failure("manifest_invalid", "The manifest signature is not a valid Ed25519 signature.");
  }
  return bytes;
}

function parseSignedManifest(value) {
  if (
    !isRecord(value)
    || value.schemaVersion !== QUALITY_BASELINE_MANIFEST_SCHEMA
    || value.payloadSchemaVersion !== QUALITY_BASELINE_INPUTS_SCHEMA
    || !SHA256.test(value.payloadSha256 ?? "")
    || !isRecord(value.authority)
    || value.authority.algorithm !== "Ed25519"
    || !KEY_ID.test(value.authority.keyId ?? "")
    || !isRecord(value.signature)
    || value.signature.algorithm !== "Ed25519"
    || value.signature.domain !== QUALITY_BASELINE_SIGNATURE_DOMAIN
    || value.signature.encoding !== "base64"
  ) {
    throw failure("manifest_invalid", "The signed quality baseline manifest is malformed.");
  }
  validateQualityBaselinePayload(value.payload);
  decodeSignature(value.signature.value);
  return value;
}

/**
 * Create a new local authority. Existing paths are never reused or overwritten.
 */
export async function initializeQualityBaselineAuthority(authorityDir) {
  const directory = resolve(requireText(authorityDir, "--authority-dir"));
  try {
    await mkdir(directory, { mode: 0o700 });
    await chmod(directory, 0o700);
  } catch (cause) {
    if (cause?.code === "EEXIST") {
      throw failure(
        "authority_exists",
        "Authority initialization requires a path that does not already exist.",
        cause,
      );
    }
    throw failure("authority_init_failed", "Could not create the authority directory.", cause);
  }

  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const descriptor = publicAuthorityDescriptor(publicKey);
    const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
    const publicPem = publicKey.export({ type: "spki", format: "pem" });
    await writeExclusive(
      resolve(directory, PRIVATE_KEY_FILE),
      privatePem,
      0o600,
      "authority_exists",
      "The authority private key already exists.",
    );
    await writeExclusive(
      resolve(directory, PUBLIC_KEY_FILE),
      publicPem,
      0o644,
      "authority_exists",
      "The authority public key already exists.",
    );
    await writeExclusive(
      resolve(directory, PUBLIC_AUTHORITY_FILE),
      `${JSON.stringify(descriptor, null, 2)}\n`,
      0o644,
      "authority_exists",
      "The public authority descriptor already exists.",
    );
    return {
      authorityDir: directory,
      privateKeyPath: resolve(directory, PRIVATE_KEY_FILE),
      publicKeyPath: resolve(directory, PUBLIC_KEY_FILE),
      publicAuthorityPath: resolve(directory, PUBLIC_AUTHORITY_FILE),
      keyId: descriptor.keyId,
    };
  } catch (cause) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    if (cause instanceof QualityBaselineSignatureError) throw cause;
    throw failure("authority_init_failed", "Could not initialize the authority.", cause);
  }
}

/**
 * Sign one six-category quality baseline and write a new self-contained manifest.
 */
export async function signQualityBaselineManifest(options) {
  if (!isRecord(options)) {
    throw failure("argument_invalid", "Signing options must be an object.");
  }
  const payloadPath = resolve(requireText(options.payloadPath, "--payload"));
  const outputPath = resolve(requireText(options.outputPath, "--out"));
  const payloadBytes = await readRegularFile(payloadPath, "The quality baseline payload");
  const payload = validateQualityBaselinePayload(
    parseJson(payloadBytes, "The quality baseline payload"),
  );
  const authority = await loadSigningAuthority(options.authorityDir);
  const canonicalPayload = Buffer.from(
    canonicalQualityBaselineJson(payload),
    "utf8",
  );
  const payloadSha256 = sha256(canonicalPayload);
  const envelope = signingEnvelope(
    payload,
    payloadSha256,
    authority.descriptor.keyId,
  );
  const signatureValue = signBytes(
    null,
    signingMessage(envelope),
    authority.privateKey,
  ).toString("base64");
  const manifest = {
    ...envelope,
    signature: {
      algorithm: "Ed25519",
      domain: QUALITY_BASELINE_SIGNATURE_DOMAIN,
      encoding: "base64",
      value: signatureValue,
    },
  };
  await writeExclusive(
    outputPath,
    `${JSON.stringify(manifest, null, 2)}\n`,
    0o644,
    "output_exists",
    "The signed manifest output already exists; overwrite is refused.",
  );
  return manifest;
}

/**
 * Verify a manifest against an explicit public trust root. No private key is read.
 */
export async function verifyQualityBaselineManifest(options) {
  if (!isRecord(options)) {
    throw failure("argument_invalid", "Verification options must be an object.");
  }
  const manifestPath = resolve(requireText(options.manifestPath, "--manifest"));
  const manifest = parseSignedManifest(
    parseJson(
      await readRegularFile(manifestPath, "The signed quality baseline manifest"),
      "The signed quality baseline manifest",
    ),
  );
  const authority = await loadPublicAuthority(options.authorityPath);
  if (manifest.authority.keyId !== authority.descriptor.keyId) {
    throw failure(
      "authority_mismatch",
      "The signed manifest is not bound to the trusted public authority.",
    );
  }

  const canonicalPayload = Buffer.from(
    canonicalQualityBaselineJson(manifest.payload),
    "utf8",
  );
  const observedDigest = sha256(canonicalPayload);
  if (observedDigest !== manifest.payloadSha256) {
    throw failure(
      "payload_digest_mismatch",
      "The signed manifest payload does not match its SHA-256 digest.",
    );
  }

  const envelope = signingEnvelope(
    manifest.payload,
    manifest.payloadSha256,
    manifest.authority.keyId,
  );
  if (
    !verifyBytes(
      null,
      signingMessage(envelope),
      authority.publicKey,
      decodeSignature(manifest.signature.value),
    )
  ) {
    throw failure("signature_invalid", "The quality baseline signature is invalid.");
  }
  return {
    valid: true,
    keyId: authority.descriptor.keyId,
    payloadSha256: manifest.payloadSha256,
    payload: manifest.payload,
  };
}

function takeFlag(argv, index, flag) {
  const value = argv[index + 1];
  if (
    typeof value !== "string"
    || value.length === 0
    || value.startsWith("--")
  ) {
    throw failure("argv_invalid", `${flag} requires a value.`);
  }
  return value;
}

export function parseQualityBaselineSignatureArgs(argv) {
  if (!Array.isArray(argv)) {
    throw failure("argv_invalid", "CLI arguments must be an array.");
  }
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    return { operation: "help" };
  }
  const operation = argv[0];
  if (!["init", "sign", "verify"].includes(operation)) {
    throw failure("argv_invalid", "Choose exactly one operation: init, sign, or verify.");
  }
  const values = {};
  const allowed = {
    init: new Set(["--authority-dir"]),
    sign: new Set(["--authority-dir", "--payload", "--out"]),
    verify: new Set(["--manifest", "--authority"]),
  }[operation];
  for (let index = 1; index < argv.length; index += 2) {
    const flag = argv[index];
    if (!allowed.has(flag) || values[flag] !== undefined) {
      throw failure("argv_invalid", `Unexpected or duplicate argument ${JSON.stringify(flag)}.`);
    }
    values[flag] = takeFlag(argv, index, flag);
  }
  for (const flag of allowed) {
    if (values[flag] === undefined) {
      throw failure("argv_invalid", `${operation} requires ${flag}.`);
    }
  }
  return { operation, values };
}

export async function runQualityBaselineSignatureCli(argv) {
  const parsed = parseQualityBaselineSignatureArgs(argv);
  if (parsed.operation === "help") return { operation: "help" };
  if (parsed.operation === "init") {
    const result = await initializeQualityBaselineAuthority(
      parsed.values["--authority-dir"],
    );
    return { operation: "init", keyId: result.keyId };
  }
  if (parsed.operation === "sign") {
    const manifest = await signQualityBaselineManifest({
      authorityDir: parsed.values["--authority-dir"],
      payloadPath: parsed.values["--payload"],
      outputPath: parsed.values["--out"],
    });
    return {
      operation: "sign",
      keyId: manifest.authority.keyId,
      payloadSha256: manifest.payloadSha256,
    };
  }
  const verified = await verifyQualityBaselineManifest({
    manifestPath: parsed.values["--manifest"],
    authorityPath: parsed.values["--authority"],
  });
  return {
    operation: "verify",
    valid: verified.valid,
    keyId: verified.keyId,
    payloadSha256: verified.payloadSha256,
  };
}

function usage() {
  return [
    "usage:",
    "  node quality-baseline-signature.mjs init --authority-dir DIR",
    "  node quality-baseline-signature.mjs sign --authority-dir DIR --payload quality-inputs.json --out signed-manifest.json",
    "  node quality-baseline-signature.mjs verify --manifest signed-manifest.json --authority DIR-or-authority.public.json",
  ].join("\n");
}

if (
  process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const result = await runQualityBaselineSignatureCli(process.argv.slice(2));
    if (result.operation === "help") console.log(usage());
    else console.log(JSON.stringify(result));
  } catch (cause) {
    console.error(
      `quality-baseline-signature: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    process.exitCode = 2;
  }
}
