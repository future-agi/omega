import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PUBLIC_ARTIFACT_MAX_BYTES,
  scanSerializedPublicArtifact,
} from "./public-result.mjs";

export const EVIDENCE_MANIFEST_SCHEMA_VERSION = 2;

const HASH_ALGORITHM = "sha256";
const HASH_BUFFER_BYTES = 1024 * 1024;
const here = dirname(fileURLToPath(import.meta.url));
const defaultRunsDir = resolve(here, "..", "runs");
const usage = "usage: node evidence-manifest.mjs [--runs-dir dir] [--corpus path] [--summary path] [--source-lock path] [--out path] [--public] [--refuse-private] [--json]";

const PUBLIC_MANIFEST_KINDS = new Map([
  ["result", "result"],
  ["semantic-oracle", "semantic-oracle"],
]);

const EVIDENCE_KINDS = [
  "result",
  "cycle",
  "preflight",
  "probe",
  "semantic-oracle",
  "turns",
  "screen",
  "timeline",
  "raw",
  "raw-text",
];

const HIDDEN_CACHE_NAMES = new Set([
  ".cache",
  ".next",
  ".npm",
  ".nuxt",
  ".parcel-cache",
  ".pnpm-store",
  ".turbo",
  ".vite",
  ".yarn",
]);

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function baseName(path) {
  const normalized = String(path).replaceAll("\\", "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

export function evidenceKindForPath(path) {
  const name = baseName(path);
  if (name === "result.json") return "result";
  if (name === "cycle.json") return "cycle";
  if (name === "preflight.json") return "preflight";
  if (name.endsWith(".probe.json")) return "probe";
  if (name.endsWith(".semantic-oracle.json")) return "semantic-oracle";
  if (name.endsWith(".turns.json")) return "turns";
  if (name.endsWith(".screen.json")) return "screen";
  if (name.endsWith(".timeline.json")) return "timeline";
  if (name.endsWith(".raw.txt")) return "raw-text";
  if (name.endsWith(".raw")) return "raw";
  return null;
}

function isHiddenCacheName(name) {
  if (!name.startsWith(".")) return false;
  const normalized = name.toLowerCase();
  return HIDDEN_CACHE_NAMES.has(normalized) || /(?:^|[._-])cache(?:[._-]|$)/i.test(name);
}

export function shouldPruneEvidencePath(name) {
  return name === ".private" ||
    name.startsWith(".omega-probe-private-") ||
    name === "node_modules" ||
    isHiddenCacheName(name);
}

async function collectEvidenceFiles(directory, relativeDirectory = "", files = []) {
  const dirents = await fs.readdir(directory, { withFileTypes: true });
  dirents.sort((left, right) => compareText(left.name, right.name));

  for (const dirent of dirents) {
    if (shouldPruneEvidencePath(dirent.name)) continue;
    const absolutePath = resolve(directory, dirent.name);
    const relativePath = relativeDirectory === ""
      ? dirent.name
      : `${relativeDirectory}/${dirent.name}`;

    if (dirent.isDirectory()) {
      await collectEvidenceFiles(absolutePath, relativePath, files);
      continue;
    }
    if (!dirent.isFile()) continue;

    const kind = evidenceKindForPath(dirent.name);
    if (kind !== null) files.push({ absolutePath, path: relativePath, kind });
  }

  return files;
}

function unchangedFileState(before, after) {
  return before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs;
}

async function hashRegularFile(path, noFollow = false) {
  const flags = constants.O_RDONLY |
    (noFollow && Number.isInteger(constants.O_NOFOLLOW) ? constants.O_NOFOLLOW : 0);
  const handle = await fs.open(path, flags);

  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new Error("manifest inputs must be regular files");
    if (!Number.isSafeInteger(before.size)) throw new Error("manifest input is too large to represent safely");

    const hash = createHash(HASH_ALGORITHM);
    const buffer = Buffer.allocUnsafe(HASH_BUFFER_BYTES);
    let position = 0;

    // Evidence bytes remain opaque: they are streamed into SHA-256 and never decoded or parsed.
    while (position < before.size) {
      const length = Math.min(buffer.length, before.size - position);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }

    const after = await handle.stat();
    if (position !== before.size || !unchangedFileState(before, after)) {
      throw new Error("manifest input changed while it was being hashed");
    }

    return {
      size: before.size,
      sha256: hash.digest("hex"),
    };
  } finally {
    await handle.close();
  }
}

async function readAndHashRegularFile(path, noFollow = false) {
  const flags = constants.O_RDONLY |
    (noFollow && Number.isInteger(constants.O_NOFOLLOW) ? constants.O_NOFOLLOW : 0);
  const handle = await fs.open(path, flags);

  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new Error("manifest inputs must be regular files");
    if (!Number.isSafeInteger(before.size)) throw new Error("manifest input is too large to represent safely");
    if (before.size > PUBLIC_ARTIFACT_MAX_BYTES) {
      return { size: before.size, tooLarge: true };
    }

    const bytes = Buffer.alloc(before.size);
    const hash = createHash(HASH_ALGORITHM);
    let position = 0;
    while (position < before.size) {
      const { bytesRead } = await handle.read(bytes, position, before.size - position, position);
      if (bytesRead === 0) break;
      hash.update(bytes.subarray(position, position + bytesRead));
      position += bytesRead;
    }

    const after = await handle.stat();
    if (position !== before.size || !unchangedFileState(before, after)) {
      throw new Error("manifest input changed while it was being scanned");
    }
    return {
      size: before.size,
      sha256: hash.digest("hex"),
      bytes,
      tooLarge: false,
    };
  } finally {
    await handle.close();
  }
}

function canonicalRootEntries(entries) {
  return entries
    .map((entry) => ({
      path: entry.path,
      kind: entry.kind,
      size: entry.size,
      sha256: entry.sha256,
    }))
    .sort((left, right) => compareText(left.path, right.path));
}

function canonicalCorpusIdentity(corpus = {}) {
  return Object.fromEntries(
    ["sha256", "summarySha256", "sourceLockSha256"]
      .filter((key) => typeof corpus[key] === "string" && corpus[key].length > 0)
      .map((key) => [key, corpus[key]]),
  );
}

export function computeEvidenceRootHash(entries, corpus = {}) {
  return createHash(HASH_ALGORITHM)
    .update(JSON.stringify({
      corpus: canonicalCorpusIdentity(corpus),
      entries: canonicalRootEntries(entries),
    }))
    .digest("hex");
}

function evidenceTotals(entries) {
  const counts = new Map(EVIDENCE_KINDS.map((kind) => [kind, { files: 0, bytes: 0 }]));
  let bytes = 0;

  for (const entry of entries) {
    bytes += entry.size;
    if (!Number.isSafeInteger(bytes)) throw new Error("aggregate evidence size is too large to represent safely");
    const kind = counts.get(entry.kind);
    if (kind === undefined) throw new Error(`unknown evidence kind: ${entry.kind}`);
    kind.files += 1;
    kind.bytes += entry.size;
  }

  const byKind = {};
  for (const kind of EVIDENCE_KINDS) {
    const count = counts.get(kind);
    if (count.files > 0) byKind[kind] = count;
  }

  return { files: entries.length, bytes, byKind };
}

async function optionalCorpusHashes(options) {
  const hashes = {};
  if (options.corpus !== undefined) {
    hashes.sha256 = (await hashRegularFile(resolve(options.corpus))).sha256;
  }
  if (options.summary !== undefined) {
    hashes.summarySha256 = (await hashRegularFile(resolve(options.summary))).sha256;
  }
  if (options.sourceLock !== undefined) {
    hashes.sourceLockSha256 = (await hashRegularFile(resolve(options.sourceLock))).sha256;
  }
  return hashes;
}

function requirePathOption(name, value) {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty path`);
  }
  return value;
}

function publicationOptions(options) {
  const explicitMode = options.mode;
  if (explicitMode !== undefined && explicitMode !== "private" && explicitMode !== "public") {
    throw new TypeError("mode must be private or public");
  }
  const mode = explicitMode ?? (
    options.public === true || options.publicMode === true ? "public" : "private"
  );
  let unsafeArtifactPolicy = options.unsafeArtifactPolicy ?? options.onUnsafeArtifact ?? "exclude";
  if (unsafeArtifactPolicy === "refuse") unsafeArtifactPolicy = "error";
  if (!new Set(["error", "exclude"]).has(unsafeArtifactPolicy)) {
    throw new TypeError("unsafeArtifactPolicy must be exclude or error");
  }
  return { mode, unsafeArtifactPolicy };
}

function privateArtifact(candidate, scan) {
  return {
    path: candidate.path,
    kind: candidate.kind,
    classification: "private",
    issues: scan.issues.map(({ code, path }) => ({ code, path })),
  };
}

async function inspectPublicCandidate(candidate) {
  const scanKind = PUBLIC_MANIFEST_KINDS.get(candidate.kind);
  if (scanKind === undefined) {
    return {
      safe: false,
      scan: {
        safe: false,
        classification: "private",
        issues: [{ code: "unsupported-public-artifact-kind", path: "$" }],
      },
    };
  }

  const metadata = await readAndHashRegularFile(candidate.absolutePath, true);
  if (metadata.tooLarge) {
    return {
      safe: false,
      scan: {
        safe: false,
        classification: "private",
        issues: [{ code: "artifact-too-large", path: "$" }],
      },
    };
  }
  const scan = scanSerializedPublicArtifact(metadata.bytes, { kind: scanKind });
  return { safe: scan.safe, scan, metadata };
}

export class PublicEvidenceManifestError extends Error {
  constructor(artifact, scan) {
    const codes = [...new Set(scan.issues.map(({ code }) => code))].join(", ");
    super(`public evidence artifact refused: ${artifact.path} (${codes})`);
    this.name = "PublicEvidenceManifestError";
    this.artifact = { path: artifact.path, kind: artifact.kind };
    this.scan = scan;
  }
}

export async function generateEvidenceManifest(options = {}) {
  const runsDir = resolve(requirePathOption("runsDir", options.runsDir ?? defaultRunsDir));
  const rootStat = await fs.stat(runsDir);
  if (!rootStat.isDirectory()) throw new Error("runsDir must be a directory");

  for (const name of ["corpus", "summary", "sourceLock"]) {
    if (options[name] !== undefined) requirePathOption(name, options[name]);
  }
  const publication = publicationOptions(options);

  const candidates = await collectEvidenceFiles(runsDir);
  const entries = [];
  const privateArtifacts = [];
  for (const candidate of candidates) {
    let metadata;
    if (publication.mode === "public") {
      const inspected = await inspectPublicCandidate(candidate);
      if (!inspected.safe) {
        if (publication.unsafeArtifactPolicy === "error") {
          throw new PublicEvidenceManifestError(candidate, inspected.scan);
        }
        privateArtifacts.push(privateArtifact(candidate, inspected.scan));
        continue;
      }
      metadata = inspected.metadata;
    } else {
      metadata = await hashRegularFile(candidate.absolutePath, true);
    }
    entries.push({
      path: candidate.path,
      kind: candidate.kind,
      size: metadata.size,
      sha256: metadata.sha256,
    });
  }
  entries.sort((left, right) => compareText(left.path, right.path));

  const corpus = await optionalCorpusHashes(options);
  return {
    schemaVersion: EVIDENCE_MANIFEST_SCHEMA_VERSION,
    hashAlgorithm: HASH_ALGORITHM,
    ...(Object.keys(corpus).length > 0 ? { corpus } : {}),
    entries,
    ...(publication.mode === "public" ? {
      publication: {
        mode: "public",
        unsafeArtifactPolicy: publication.unsafeArtifactPolicy,
        includedFiles: entries.length,
        privateArtifacts,
      },
    } : {}),
    totals: evidenceTotals(entries),
    rootHashScope: "corpus-and-evidence/v1",
    rootHash: computeEvidenceRootHash(entries, corpus),
  };
}

class CliUsageError extends Error {}

function pathArgument(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new CliUsageError(`${flag} requires a path`);
  }
  return value;
}

function parseCliArgs(argv) {
  const options = {};
  let out;
  let json = false;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--runs-dir") {
      options.runsDir = pathArgument(argv, index, arg);
      index += 1;
    } else if (arg === "--corpus") {
      options.corpus = pathArgument(argv, index, arg);
      index += 1;
    } else if (arg === "--summary") {
      options.summary = pathArgument(argv, index, arg);
      index += 1;
    } else if (arg === "--source-lock") {
      options.sourceLock = pathArgument(argv, index, arg);
      index += 1;
    } else if (arg === "--out") {
      out = pathArgument(argv, index, arg);
      index += 1;
    } else if (arg === "--public" || arg === "--public-mode") {
      options.mode = "public";
    } else if (arg === "--refuse-private") {
      options.unsafeArtifactPolicy = "error";
    } else if (arg === "--exclude-private") {
      options.unsafeArtifactPolicy = "exclude";
    } else if (arg === "--unsafe-artifact-policy") {
      options.unsafeArtifactPolicy = pathArgument(argv, index, arg);
      index += 1;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      return { help: true };
    } else {
      throw new CliUsageError(`unknown option: ${arg}`);
    }
  }

  return { options, out, json, help: false };
}

export async function runEvidenceManifestCli(
  argv,
  { stdout = process.stdout, stderr = process.stderr } = {},
) {
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    if (!(error instanceof CliUsageError)) throw error;
    stderr.write(`${error.message}\n${usage}\n`);
    return 2;
  }

  if (parsed.help) {
    stdout.write(`${usage}\n`);
    return 0;
  }

  const manifest = await generateEvidenceManifest(parsed.options);
  const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
  if (parsed.out !== undefined) {
    const outPath = resolve(parsed.out);
    await fs.mkdir(dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, serialized, "utf8");
  }

  if (parsed.json) {
    stdout.write(serialized);
  } else {
    stdout.write(`evidence files: ${manifest.totals.files}\n`);
    stdout.write(`evidence bytes: ${manifest.totals.bytes}\n`);
    if (manifest.publication !== undefined) {
      stdout.write(`private files excluded: ${manifest.publication.privateArtifacts.length}\n`);
    }
    stdout.write(`root sha256: ${manifest.rootHash}\n`);
  }
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await runEvidenceManifestCli(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`evidence-manifest: ${message}\n`);
    process.exitCode = 1;
  }
}
