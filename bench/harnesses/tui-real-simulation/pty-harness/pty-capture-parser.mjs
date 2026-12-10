import { constants as bufferConstants } from "node:buffer";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";
import {
  PTY_CAPTURE_FORMAT,
  PTY_CAPTURE_VERSION,
  ptyCaptureDirectory,
  ptyCaptureOpenManifestPath,
} from "./pty-capture-writer.mjs";

const ansiCsi = /\x1b\[[0-?]*[ -\/]*[@-~]/g;
const ansiOsc = /\x1b\][^\x07]*(?:\x07|\x1b\\)/g;
const spinnerChars = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

const knownToolName = [
  "Inspect Background Tasks",
  "Merge background work",
  "Inspect Background",
  "Tooling Status",
  "Workflow Status",
  "Plan tasks",
  "Continue plan",
  "Agent status",
  "Society status",
  "System status",
  "Memory Status",
  "Tool Search",
  "Fetch URL",
  "Web search",
  "Omega Expand",
  "Recall",
  "Shell",
  "Read",
  "Write",
  "Edit",
  "Patch",
  "Grep",
  "List",
  "Find",
  "Fetch",
  "society",
  "delegate",
].join("|");
const browserAction = "open|snapshot|click|type|press|hover|select|wait|navigate|screenshot|scroll|evaluate|close|back|forward|tab|tabs";
const knownToolRe = new RegExp(`^(${knownToolName}|Browser(?::\\s*(?:${browserAction}))?)\\b\\s*(.*)$`, "iu");
const runningMarkerRe = new RegExp(`^[${spinnerChars}]$`, "u");
const outcomeStartRe = /^(?:exit\s+-?\d+\b|curl\s+exit\s+-?\d+\b|done\b|ok\b|failed\b|error\b|\d+\s+(?:items?|files?|matches?|results?)\b)/i;
const visibleOutcomeRe = /(?:^|\s+·\s+)(?:exit\s+-?\d+\b|curl\s+exit\s+-?\d+\b|done\b|ok\b|failed\b|error\b|\d+\s+(?:items?|files?|matches?|results?)\b)/i;

const KIB = 1024;
const MIB = 1024 * KIB;
const DEFAULT_MAX_CAPTURE_BYTES = 32 * MIB;
const HARD_MAX_CAPTURE_BYTES = Math.min(64 * MIB, bufferConstants.MAX_STRING_LENGTH - MIB);
const DEFAULT_SCAN_CHUNK_BYTES = 256 * KIB;
const MAX_CAPTURE_MANIFEST_BYTES = 16 * MIB;
const SEMANTIC_SAMPLE_SLOTS = 16;
const SIGNAL_CARRY_CHARS = 1024;
const SHA256_RE = /^[a-f0-9]{64}$/u;
const BLOB_KEY_RE = /^sha256\/([a-f0-9]{2})\/([a-f0-9]{64})\.screen\.raw$/u;
const semanticAnchorRe = /▌|Message failed:|provider rejected|provider recovery failed|authentication_error|usage_limit_reached|backend unavailable|Shell|Read|Write|Edit|Patch|Grep|List|Find|Fetch|Browser|Tool Search|Plan tasks|commandLine/iu;
const promptSignalRe = /▌\s+you\b/iu;
const assistantSignalRe = /▌\s+omega\b/iu;
const providerErrorSignalRe = /Message failed:|provider rejected|provider recovery failed|authentication_error|Invalid authentication credentials|Model provider .* failed|couldn't reach the AI provider|details:\s*(?:fetch failed|ECONNRESET|ETIMEDOUT)|usage_limit_reached|backend unavailable|setup required|no backend\b/iu;
const toolActionSignalRe = new RegExp(
  `(?:^|[\\x00-\\x1f])\\s*[│║]?\\s*[${spinnerChars}✓✗›]\\s+\\S|Shell \\(shell\\)|"commandLine"\\s*:`,
  "u",
);

export function stripAnsi(value) {
  return String(value ?? "")
    .replace(ansiOsc, "")
    .replace(ansiCsi, "")
    .replace(/\x1b[()][AB0]/g, "")
    .replace(/\x1b[=>78]/g, "")
    .replace(/\x1b/g, "")
    .replace(/\x07/g, "");
}

function countLines(value) {
  let lines = 1;
  let index = -1;
  while ((index = value.indexOf("\n", index + 1)) >= 0) lines += 1;
  return lines;
}

function captureReadOptions(options) {
  const requestedMaxBytes = positiveInteger(
    options?.maxBytes ?? process.env.TUI_SIM_CAPTURE_PARSE_MAX_BYTES,
    DEFAULT_MAX_CAPTURE_BYTES,
  );
  const maxBytes = Math.max(4 * KIB, Math.min(requestedMaxBytes, HARD_MAX_CAPTURE_BYTES));
  const requestedScanChunkBytes = positiveInteger(options?.scanChunkBytes, DEFAULT_SCAN_CHUNK_BYTES);
  const scanChunkBytes = Math.max(
    4 * KIB,
    Math.min(requestedScanChunkBytes, Math.max(4 * KIB, Math.floor(maxBytes / 32))),
  );
  return { maxBytes, scanChunkBytes };
}

function classifySemanticSignals(value) {
  if (!semanticAnchorRe.test(value)) return [];
  const clean = stripAnsi(value);
  const categories = [];
  if (promptSignalRe.test(clean)) categories.push("prompt");
  if (assistantSignalRe.test(clean)) categories.push("assistant");
  if (providerErrorSignalRe.test(clean)) categories.push("provider-error");
  if (toolActionSignalRe.test(clean)) categories.push("tool-action");
  return categories;
}

export class PtyCaptureIntegrityError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "PtyCaptureIntegrityError";
    this.code = "ERR_PTY_CAPTURE_INTEGRITY";
  }
}

function integrityError(message, options) {
  return new PtyCaptureIntegrityError(`PTY capture integrity error: ${message}`, options);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function safeNonnegativeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw integrityError(`${label} is invalid`);
  return value;
}

function safePositiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) throw integrityError(`${label} is invalid`);
  return value;
}

function requireSha256(value, label) {
  if (typeof value !== "string" || !SHA256_RE.test(value)) {
    throw integrityError(`${label} is not a SHA-256 digest`);
  }
  return value;
}

function rawPathForCapture(file) {
  return resolve(file.endsWith(".txt") ? file.slice(0, -4) : file);
}

function pathWithin(parent, child) {
  const path = resolve(child);
  const root = resolve(parent);
  return path === root || path.startsWith(`${root}${sep}`);
}

function validateSegmentRecord(record, index, expectedOffset) {
  if (record === null || typeof record !== "object") {
    throw integrityError(`segment ${index} is invalid`);
  }
  if (record.index !== index || record.encoding !== "gzip") {
    throw integrityError(`segment ${index} metadata is invalid`);
  }
  if (record.rawOffset !== expectedOffset) {
    throw integrityError(`segment ${index} starts at ${record.rawOffset}, expected ${expectedOffset}`);
  }
  safePositiveInteger(record.rawBytes, `segment ${index} rawBytes`);
  safePositiveInteger(record.storedBytes, `segment ${index} storedBytes`);
  requireSha256(record.rawSha256, `segment ${index} rawSha256`);
  requireSha256(record.storedSha256, `segment ${index} storedSha256`);
  const key = typeof record.blob === "string" ? BLOB_KEY_RE.exec(record.blob) : null;
  if (key === null || key[1] !== record.storedSha256.slice(0, 2) || key[2] !== record.storedSha256) {
    throw integrityError(`segment ${index} blob address does not match its checksum`);
  }
  return expectedOffset + record.rawBytes;
}

function validateOpenSegment(record, expectedOffset, captureDirectory) {
  if (record === undefined) return expectedOffset;
  if (record === null || typeof record !== "object" || record.encoding !== "identity") {
    throw integrityError("open segment metadata is invalid");
  }
  if (record.rawOffset !== expectedOffset) throw integrityError("open segment offset is invalid");
  safePositiveInteger(record.rawBytes, "open segment rawBytes");
  if (record.storedBytes !== record.rawBytes) throw integrityError("open segment byte lengths differ");
  requireSha256(record.rawSha256, "open segment rawSha256");
  requireSha256(record.storedSha256, "open segment storedSha256");
  if (record.rawSha256 !== record.storedSha256) throw integrityError("open segment checksums differ");
  if (typeof record.path !== "string" || record.path.length === 0 || isAbsolute(record.path)) {
    throw integrityError("open segment path is invalid");
  }
  const path = resolve(captureDirectory, ...record.path.split("/"));
  if (!pathWithin(captureDirectory, path)) throw integrityError("open segment escapes its capture directory");
  return expectedOffset + record.rawBytes;
}

function validateCaptureManifest(manifest, manifestPath, rawPath) {
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw integrityError(`manifest ${manifestPath} is not an object`);
  }
  if (manifest.format !== PTY_CAPTURE_FORMAT || manifest.version !== PTY_CAPTURE_VERSION) {
    throw integrityError(`manifest ${manifestPath} uses an unsupported format`);
  }
  if (!["open", "finalizing", "complete"].includes(manifest.state)) {
    throw integrityError(`manifest ${manifestPath} has an invalid state`);
  }
  if (manifest.encoding !== "segmented-gzip" || manifest.hashAlgorithm !== "sha256") {
    throw integrityError(`manifest ${manifestPath} has invalid encoding metadata`);
  }
  safeNonnegativeInteger(manifest.totalRawBytes, "totalRawBytes");
  requireSha256(manifest.rawSha256, "rawSha256");
  if (!Array.isArray(manifest.segments)) throw integrityError("segments must be an array");
  if (manifest.store === null || typeof manifest.store !== "object") {
    throw integrityError("blob store metadata is missing");
  }
  if (
    typeof manifest.store.directory !== "string" ||
    manifest.store.directory.length === 0 ||
    manifest.store.directory.includes("/") ||
    manifest.store.directory.includes("\\")
  ) {
    throw integrityError("blob store directory is invalid");
  }
  if (
    manifest.store.absolutePath !== undefined &&
    (typeof manifest.store.absolutePath !== "string" || !isAbsolute(manifest.store.absolutePath))
  ) {
    throw integrityError("blob store fallback path is not absolute");
  }

  let offset = 0;
  for (let index = 0; index < manifest.segments.length; index++) {
    offset = validateSegmentRecord(manifest.segments[index], index, offset);
  }
  const captureDirectory = ptyCaptureDirectory(rawPath);
  offset = validateOpenSegment(manifest.openSegment, offset, captureDirectory);
  if (offset !== manifest.totalRawBytes) {
    throw integrityError(`manifest accounts for ${offset} of ${manifest.totalRawBytes} raw bytes`);
  }
  if (manifest.state === "complete" && manifest.openSegment !== undefined) {
    throw integrityError("a complete manifest cannot retain an open segment");
  }
  if (manifest.text !== undefined) {
    const text = manifest.text;
    if (text === null || typeof text !== "object") throw integrityError("text metadata is invalid");
    safeNonnegativeInteger(text.originalBytes, "text originalBytes");
    safeNonnegativeInteger(text.retainedBytes, "text retainedBytes");
    safeNonnegativeInteger(text.omittedBytes, "text omittedBytes");
    safeNonnegativeInteger(text.startByte, "text startByte");
    safePositiveInteger(text.lineCount, "text lineCount");
    requireSha256(text.sourceSha256, "text sourceSha256");
    requireSha256(text.storedSha256, "text storedSha256");
    if (
      text.retainedBytes + text.omittedBytes !== text.originalBytes ||
      text.startByte !== text.omittedBytes
    ) {
      throw integrityError("text byte accounting is invalid");
    }
  }
  return manifest;
}

function readManifestCandidate(path, rawPath, required = false) {
  if (!existsSync(path)) return null;
  const fd = openSync(path, "r");
  let bytes;
  try {
    const size = fstatSync(fd).size;
    if (size > MAX_CAPTURE_MANIFEST_BYTES) {
      if (required) throw integrityError(`manifest ${path} exceeds ${MAX_CAPTURE_MANIFEST_BYTES} bytes`);
      return null;
    }
    bytes = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  const text = bytes.toString("utf8");
  if (!text.trimStart().startsWith("{")) {
    if (required) throw integrityError(`manifest ${path} is not JSON`);
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    if (required || text.includes(PTY_CAPTURE_FORMAT)) {
      throw integrityError(`manifest ${path} is invalid JSON`, { cause });
    }
    return null;
  }
  if (parsed?.format !== PTY_CAPTURE_FORMAT) {
    if (required) throw integrityError(`manifest ${path} has the wrong format`);
    return null;
  }
  return validateCaptureManifest(parsed, path, rawPath);
}

function discoverCaptureManifest(file) {
  const rawPath = rawPathForCapture(file);
  const openManifestPath = ptyCaptureOpenManifestPath(rawPath);
  const open = readManifestCandidate(openManifestPath, rawPath, existsSync(openManifestPath));
  if (open !== null) return { manifest: open, manifestPath: openManifestPath, rawPath };
  const completed = readManifestCandidate(rawPath, rawPath, false);
  return completed === null ? null : { manifest: completed, manifestPath: rawPath, rawPath };
}

function blobStoreCandidates(descriptor) {
  const candidates = [];
  for (let cursor = dirname(descriptor.rawPath);;) {
    candidates.push(resolve(cursor, descriptor.manifest.store.directory));
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (descriptor.manifest.store.absolutePath !== undefined) {
    candidates.push(resolve(descriptor.manifest.store.absolutePath));
  }
  return [...new Set(candidates)];
}

function resolveBlobPath(descriptor, record) {
  for (const store of blobStoreCandidates(descriptor)) {
    const path = resolve(store, ...record.blob.split("/"));
    if (pathWithin(store, path) && existsSync(path)) return path;
  }
  throw integrityError(`missing compressed blob ${record.blob}`);
}

function readFully(fd, position, length, label) {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const bytesRead = readSync(fd, buffer, offset, length - offset, position + offset);
    if (bytesRead <= 0) throw integrityError(`short read from ${label} at byte ${position + offset}`);
    offset += bytesRead;
  }
  return buffer;
}

function createLegacyByteSource(path) {
  const fd = openSync(path, "r");
  const size = fstatSync(fd).size;
  let closed = false;
  return {
    path,
    authorityPath: path,
    size,
    storage: { format: "legacy-raw", exact: true, compressed: false },
    *iterate(chunkBytes) {
      for (let offset = 0; offset < size;) {
        const length = Math.min(chunkBytes, size - offset);
        yield readFully(fd, offset, length, path);
        offset += length;
      }
    },
    read(position, length) {
      if (position < 0 || length < 0 || position + length > size) {
        throw new RangeError("PTY capture read is outside the source");
      }
      return readFully(fd, position, length, path);
    },
    close() {
      if (!closed) closeSync(fd);
      closed = true;
    },
  };
}

function createManifestByteSource(descriptor) {
  const { manifest } = descriptor;
  const records = [...manifest.segments];
  if (manifest.openSegment !== undefined) records.push(manifest.openSegment);
  let cachedKey;
  let cachedRaw;

  function storagePath(record) {
    if (record.encoding === "gzip") return resolveBlobPath(descriptor, record);
    const path = resolve(ptyCaptureDirectory(descriptor.rawPath), ...record.path.split("/"));
    if (!pathWithin(ptyCaptureDirectory(descriptor.rawPath), path)) {
      throw integrityError("open segment path escaped its capture directory");
    }
    return path;
  }

  function load(record) {
    const path = storagePath(record);
    const key = `${record.encoding}:${path}:${record.rawSha256}`;
    if (key === cachedKey) return cachedRaw;
    let stored;
    try {
      stored = readFileSync(path);
    } catch (cause) {
      throw integrityError(`could not read capture segment ${path}`, { cause });
    }
    if (stored.length !== record.storedBytes || sha256(stored) !== record.storedSha256) {
      throw integrityError(`stored checksum mismatch for capture segment ${path}`);
    }
    let raw;
    try {
      raw = record.encoding === "gzip"
        ? gunzipSync(stored, { maxOutputLength: record.rawBytes })
        : stored;
    } catch (cause) {
      throw integrityError(`gzip corruption in capture segment ${path}`, { cause });
    }
    if (raw.length !== record.rawBytes || sha256(raw) !== record.rawSha256) {
      throw integrityError(`raw checksum mismatch for capture segment ${path}`);
    }
    cachedKey = key;
    cachedRaw = raw;
    return raw;
  }

  return {
    path: descriptor.rawPath,
    authorityPath: descriptor.manifestPath,
    size: manifest.totalRawBytes,
    descriptor,
    storage: {
      format: PTY_CAPTURE_FORMAT,
      version: manifest.version,
      state: manifest.state,
      exact: true,
      compressed: true,
      manifestPath: descriptor.manifestPath,
      rawSha256: manifest.rawSha256,
      segmentCount: manifest.segments.length,
      hasOpenSegment: manifest.openSegment !== undefined,
      referencedCompressedBytes: manifest.segments.reduce(
        (total, segment) => total + segment.storedBytes,
        0,
      ),
      uniqueCompressedBytes: [...new Map(
        manifest.segments.map((segment) => [segment.blob, segment.storedBytes]),
      ).values()].reduce((total, bytes) => total + bytes, 0),
      uniqueBlobCount: new Set(manifest.segments.map((segment) => segment.blob)).size,
      segments: manifest.segments.map((segment) => ({ ...segment })),
    },
    *iterate(chunkBytes) {
      const hash = createHash("sha256");
      let total = 0;
      for (const record of records) {
        const raw = load(record);
        for (let offset = 0; offset < raw.length; offset += chunkBytes) {
          const part = raw.subarray(offset, Math.min(raw.length, offset + chunkBytes));
          hash.update(part);
          total += part.length;
          yield part;
        }
      }
      if (total !== manifest.totalRawBytes || hash.digest("hex") !== manifest.rawSha256) {
        throw integrityError("whole-capture checksum mismatch");
      }
    },
    read(position, length) {
      if (position < 0 || length < 0 || position + length > manifest.totalRawBytes) {
        throw new RangeError("PTY capture read is outside the source");
      }
      const output = Buffer.allocUnsafe(length);
      let outputOffset = 0;
      let cursor = position;
      while (outputOffset < length) {
        const record = records.find((candidate) => (
          cursor >= candidate.rawOffset && cursor < candidate.rawOffset + candidate.rawBytes
        ));
        if (record === undefined) throw integrityError(`capture manifest has a gap at byte ${cursor}`);
        const raw = load(record);
        const recordOffset = cursor - record.rawOffset;
        const copyBytes = Math.min(length - outputOffset, raw.length - recordOffset);
        raw.copy(output, outputOffset, recordOffset, recordOffset + copyBytes);
        outputOffset += copyBytes;
        cursor += copyBytes;
      }
      return output;
    },
    close() {
      cachedKey = undefined;
      cachedRaw = undefined;
    },
  };
}

export function* iterateExactPtyCapture(file, options = {}) {
  const descriptor = discoverCaptureManifest(file);
  const legacyPath = descriptor === null && file.endsWith(".txt") && existsSync(file.slice(0, -4))
    ? file.slice(0, -4)
    : file;
  const source = descriptor === null
    ? createLegacyByteSource(resolve(legacyPath))
    : createManifestByteSource(descriptor);
  const chunkBytes = positiveInteger(options.chunkBytes, DEFAULT_SCAN_CHUNK_BYTES);
  try {
    yield* source.iterate(chunkBytes);
  } finally {
    source.close();
  }
}

export function inspectExactPtyCapture(file, options = {}) {
  const descriptor = discoverCaptureManifest(file);
  if (descriptor === null) {
    const legacyPath = file.endsWith(".txt") && existsSync(file.slice(0, -4))
      ? file.slice(0, -4)
      : file;
    const source = createLegacyByteSource(resolve(legacyPath));
    const chunkBytes = positiveInteger(options.chunkBytes, DEFAULT_SCAN_CHUNK_BYTES);
    const hash = createHash("sha256");
    let rawBytes = 0;
    try {
      for (const chunk of source.iterate(chunkBytes)) {
        hash.update(chunk);
        rawBytes += chunk.length;
      }
    } finally {
      source.close();
    }
    return {
      format: "legacy-raw",
      state: "complete",
      exact: true,
      compressed: false,
      authorityPath: resolve(legacyPath),
      rawBytes,
      rawSha256: hash.digest("hex"),
      segmentCount: rawBytes > 0 ? 1 : 0,
      referencedCompressedBytes: rawBytes,
      uniqueCompressedBytes: rawBytes,
      uniqueBlobCount: rawBytes > 0 ? 1 : 0,
    };
  }

  const { manifest } = descriptor;
  if (manifest.state !== "complete" || manifest.openSegment !== undefined) {
    throw integrityError(`capture ${descriptor.manifestPath} is not finalized`);
  }
  const uniqueBlobs = new Map();
  let referencedCompressedBytes = 0;
  for (const record of manifest.segments) {
    const path = resolveBlobPath(descriptor, record);
    const key = `${record.blob}:${record.storedSha256}:${record.storedBytes}`;
    referencedCompressedBytes += record.storedBytes;
    if (uniqueBlobs.has(key)) continue;
    let stored;
    try {
      stored = readFileSync(path);
    } catch (cause) {
      throw integrityError(`could not read capture segment ${path}`, { cause });
    }
    if (stored.length !== record.storedBytes || sha256(stored) !== record.storedSha256) {
      throw integrityError(`stored checksum mismatch for capture segment ${path}`);
    }
    uniqueBlobs.set(key, record.storedBytes);
  }
  return {
    format: PTY_CAPTURE_FORMAT,
    version: manifest.version,
    state: manifest.state,
    exact: true,
    compressed: true,
    authorityPath: descriptor.manifestPath,
    rawBytes: manifest.totalRawBytes,
    rawSha256: manifest.rawSha256,
    segmentCount: manifest.segments.length,
    referencedCompressedBytes,
    uniqueCompressedBytes: [...uniqueBlobs.values()].reduce((total, bytes) => total + bytes, 0),
    uniqueBlobCount: uniqueBlobs.size,
  };
}

export function createExactPtyCaptureReadStream(file, options = {}) {
  return Readable.from(iterateExactPtyCapture(file, options), { objectMode: false });
}

// Scan without accumulating decoded text. The retained candidates are bounded
// landmarks: head/tail, first/last category hits, and temporal semantic samples.
function scanLargeUtf8Source(source, size, scanChunkBytes) {
  const decoder = new StringDecoder("utf8");
  const firstByCategory = new Map();
  const lastByCategory = new Map();
  const matchedChunks = new Map();
  const samplesBySlot = new Map();
  let carry = "";
  let hasAnsiCsi = false;
  let newlineCount = 0;

  let offset = 0;
  for (const bytes of source.iterate(scanChunkBytes)) {
    const decoded = decoder.write(bytes);
    let newline = -1;
    while ((newline = decoded.indexOf("\n", newline + 1)) >= 0) newlineCount += 1;
    const scanText = carry + decoded;
    if (!hasAnsiCsi && scanText.includes("\x1b[")) hasAnsiCsi = true;
    const categories = classifySemanticSignals(scanText);
    if (categories.length > 0) {
      const match = { offset, categories };
      for (const category of categories) {
        if (!firstByCategory.has(category)) firstByCategory.set(category, match);
        lastByCategory.set(category, match);
        matchedChunks.set(category, (matchedChunks.get(category) ?? 0) + 1);
      }
      const slot = Math.min(
        SEMANTIC_SAMPLE_SLOTS - 1,
        Math.floor((offset / Math.max(size, 1)) * SEMANTIC_SAMPLE_SLOTS),
      );
      samplesBySlot.set(slot, match);
    }
    carry = scanText.slice(-SIGNAL_CARRY_CHARS);
    offset += bytes.length;
  }
  decoder.end();

  return {
    firstByCategory,
    hasAnsiCsi,
    lastByCategory,
    lineCount: newlineCount + 1,
    matchedChunks,
    samplesBySlot,
  };
}

function mergeRanges(ranges) {
  const merged = [];
  for (const range of [...ranges].sort((left, right) => left.startByte - right.startByte)) {
    const previous = merged.at(-1);
    if (previous && range.startByte <= previous.endByte) {
      previous.endByte = Math.max(previous.endByte, range.endByte);
      previous.reasons = [...new Set([...previous.reasons, ...range.reasons])].sort();
    } else {
      merged.push({ ...range, reasons: [...new Set(range.reasons)].sort() });
    }
  }
  return merged;
}

function rangeBytes(ranges) {
  return ranges.reduce((total, range) => total + range.endByte - range.startByte, 0);
}

function contextRange(match, size, scanChunkBytes, reason) {
  return {
    startByte: Math.max(0, match.offset - scanChunkBytes),
    endByte: Math.min(size, match.offset + (2 * scanChunkBytes)),
    reasons: [reason],
  };
}

function selectCompactionRanges(size, maxBytes, scanChunkBytes, scan) {
  const headBytes = Math.min(4 * MIB, Math.max(scanChunkBytes, Math.floor(maxBytes / 8)));
  const tailBytes = Math.min(8 * MIB, Math.max(scanChunkBytes, Math.floor(maxBytes / 4)));
  let selected = mergeRanges([
    { startByte: 0, endByte: Math.min(size, headBytes), reasons: ["head"] },
    { startByte: Math.max(0, size - tailBytes), endByte: size, reasons: ["tail"] },
  ]);

  const candidates = [];
  for (const category of ["provider-error", "prompt", "assistant", "tool-action"]) {
    const first = scan.firstByCategory.get(category);
    const last = scan.lastByCategory.get(category);
    if (first) candidates.push(contextRange(first, size, scanChunkBytes, `first-${category}`));
    if (last && last.offset !== first?.offset) {
      candidates.push(contextRange(last, size, scanChunkBytes, `last-${category}`));
    }
  }
  for (const [slot, match] of [...scan.samplesBySlot.entries()].sort((left, right) => left[0] - right[0])) {
    candidates.push(contextRange(match, size, scanChunkBytes, `semantic-sample-${slot + 1}`));
  }

  let droppedSemanticWindows = 0;
  for (const candidate of candidates) {
    const tentative = mergeRanges([...selected, candidate]);
    if (rangeBytes(tentative) <= maxBytes) selected = tentative;
    else droppedSemanticWindows += 1;
  }
  return { droppedSemanticWindows, ranges: selected };
}

function readByte(source, position) {
  return source.read(position, 1)[0] ?? null;
}

function isUtf8Continuation(byte) {
  return byte !== null && (byte & 0xc0) === 0x80;
}

function alignUtf8Range(source, range, size) {
  let { startByte, endByte } = range;
  for (let count = 0; startByte > 0 && count < 3 && isUtf8Continuation(readByte(source, startByte)); count++) {
    startByte -= 1;
  }
  for (let count = 0; endByte < size && count < 3 && isUtf8Continuation(readByte(source, endByte)); count++) {
    endByte += 1;
  }
  return { ...range, startByte, endByte };
}

function readUtf8Range(source, startByte, endByte, chunkBytes) {
  const decoder = new StringDecoder("utf8");
  const parts = [];
  for (let offset = startByte; offset < endByte;) {
    const bytes = source.read(offset, Math.min(chunkBytes, endByte - offset));
    if (bytes.length <= 0) throw integrityError(`short read while retaining byte ${offset}`);
    parts.push(decoder.write(bytes));
    offset += bytes.length;
  }
  parts.push(decoder.end());
  return parts.join("");
}

function omittedRanges(size, retainedRanges) {
  const omitted = [];
  let offset = 0;
  for (const range of retainedRanges) {
    if (offset < range.startByte) {
      omitted.push({
        startByte: offset,
        endByte: range.startByte,
        byteLength: range.startByte - offset,
      });
    }
    offset = range.endByte;
  }
  if (offset < size) omitted.push({ startByte: offset, endByte: size, byteLength: size - offset });
  return omitted;
}

function readBoundedUtf8Source(source, options) {
  const { maxBytes, scanChunkBytes } = captureReadOptions(options);
  const { path, size } = source;
  try {
    if (size <= maxBytes) {
      const bytes = Buffer.concat([...source.iterate(scanChunkBytes)], size);
      const text = bytes.toString("utf8");
      const segment = {
        text,
        startByte: 0,
        endByte: size,
        byteLength: size,
        reasons: ["full-capture"],
      };
      return {
        path,
        text,
        segments: [segment],
        hasAnsiCsi: text.includes("\x1b["),
        evidence: {
          path,
          compacted: false,
          truncated: false,
          strategy: "full-capture",
          originalBytes: size,
          retainedBytes: size,
          omittedBytes: 0,
          lineCount: countLines(text),
          segmentCount: 1,
          segments: [{ startByte: 0, endByte: size, byteLength: size, reasons: ["full-capture"] }],
          omittedRanges: [],
          semanticMatchedChunks: {},
          droppedSemanticWindows: 0,
          storage: source.storage,
        },
      };
    }

    const scan = scanLargeUtf8Source(source, size, scanChunkBytes);
    const selection = selectCompactionRanges(size, maxBytes, scanChunkBytes, scan);
    const alignedRanges = mergeRanges(selection.ranges.map((range) => alignUtf8Range(source, range, size)));
    const segments = alignedRanges.map((range) => ({
      ...range,
      byteLength: range.endByte - range.startByte,
      text: readUtf8Range(source, range.startByte, range.endByte, scanChunkBytes),
    }));
    const retainedBytes = rangeBytes(alignedRanges);
    const publicSegments = segments.map(({ text: _text, ...segment }) => segment);
    return {
      path,
      text: segments.map((segment) => segment.text).join(""),
      segments,
      hasAnsiCsi: scan.hasAnsiCsi,
      evidence: {
        path,
        compacted: true,
        truncated: true,
        strategy: "bounded-head-tail-semantic-v1",
        originalBytes: size,
        retainedBytes,
        omittedBytes: size - retainedBytes,
        lineCount: scan.lineCount,
        maxRetainedBytes: maxBytes,
        scanChunkBytes,
        segmentCount: segments.length,
        segments: publicSegments,
        omittedRanges: omittedRanges(size, alignedRanges),
        semanticMatchedChunks: Object.fromEntries(scan.matchedChunks),
        droppedSemanticWindows: selection.droppedSemanticWindows,
        storage: source.storage,
      },
    };
  } finally {
    source.close();
  }
}

function readBoundedUtf8File(path, options) {
  return readBoundedUtf8Source(createLegacyByteSource(resolve(path)), options);
}

function mapDiagnosticTextCapture(capture, descriptor) {
  const metadata = descriptor.manifest.text;
  const logicalSegments = capture.segments.map((segment) => ({
    ...segment,
    startByte: metadata.startByte + segment.startByte,
    endByte: metadata.startByte + segment.endByte,
    reasons: [...new Set([...segment.reasons, "diagnostic-tail"])].sort(),
  }));
  const publicSegments = logicalSegments.map(({ text: _text, ...segment }) => segment);
  const retainedBytes = capture.evidence.retainedBytes;
  return {
    ...capture,
    segments: logicalSegments,
    evidence: {
      ...capture.evidence,
      compacted: metadata.omittedBytes > 0 || capture.evidence.compacted,
      truncated: metadata.omittedBytes > 0 || capture.evidence.truncated,
      strategy: metadata.omittedBytes > 0
        ? `manifest-${metadata.strategy}`
        : capture.evidence.strategy,
      originalBytes: metadata.originalBytes,
      retainedBytes,
      omittedBytes: metadata.originalBytes - retainedBytes,
      lineCount: metadata.lineCount,
      segmentCount: publicSegments.length,
      segments: publicSegments,
      omittedRanges: omittedRanges(metadata.originalBytes, publicSegments),
      diagnostic: {
        derivation: metadata.derivation,
        sourceSha256: metadata.sourceSha256,
        storedSha256: metadata.storedSha256,
        storedBytes: metadata.retainedBytes,
      },
    },
  };
}

function readManifestTextCapture(file, descriptor, options) {
  const metadata = descriptor.manifest.text;
  if (descriptor.manifest.state !== "complete" || metadata === undefined) return null;
  if (!existsSync(file)) throw integrityError(`missing diagnostic text ${file}`);
  const stored = readFileSync(file);
  if (stored.length !== metadata.retainedBytes || sha256(stored) !== metadata.storedSha256) {
    throw integrityError(`diagnostic text checksum mismatch for ${file}`);
  }
  return mapDiagnosticTextCapture(readBoundedUtf8File(file, options), descriptor);
}

export function readPtyCapture(file, options = {}) {
  const descriptor = discoverCaptureManifest(file);
  if (descriptor !== null) {
    const rawCapture = readBoundedUtf8Source(createManifestByteSource(descriptor), options);
    const requestedText = file.endsWith(".txt")
      ? readManifestTextCapture(resolve(file), descriptor, options)
      : null;
    const inputCapture = requestedText ?? rawCapture;
    const sourceCapture = rawCapture.hasAnsiCsi || inputCapture.evidence.compacted
      ? rawCapture
      : inputCapture;
    return {
      input: inputCapture.text,
      inputSegments: inputCapture.segments,
      source: sourceCapture.text,
      sourceSegments: sourceCapture.segments,
      sourcePath: sourceCapture.path,
      usedRawSibling: file.endsWith(".txt") && sourceCapture === rawCapture,
      evidence: {
        version: 2,
        compacted: inputCapture.evidence.compacted ||
          sourceCapture.evidence.compacted ||
          rawCapture.evidence.compacted,
        authoritativePath: descriptor.manifestPath,
        sourcePath: sourceCapture.path,
        usedRawSibling: file.endsWith(".txt") && sourceCapture === rawCapture,
        exactCapture: rawCapture.evidence.storage,
        input: inputCapture.evidence,
        source: sourceCapture.evidence,
        ...(rawCapture !== sourceCapture ? { raw: rawCapture.evidence } : {}),
      },
    };
  }

  const inputCapture = readBoundedUtf8File(file, options);
  const sibling = file.endsWith(".txt") ? file.slice(0, -4) : null;
  let rawSiblingCapture = null;
  if (sibling && existsSync(sibling)) {
    rawSiblingCapture = readBoundedUtf8File(sibling, options);
  }
  const sourceCapture = rawSiblingCapture?.hasAnsiCsi ? rawSiblingCapture : inputCapture;
  const authoritativeCapture = rawSiblingCapture ?? sourceCapture;
  return {
    input: inputCapture.text,
    inputSegments: inputCapture.segments,
    source: sourceCapture.text,
    sourceSegments: sourceCapture.segments,
    sourcePath: sourceCapture.path,
    usedRawSibling: sourceCapture === rawSiblingCapture,
    evidence: {
      version: 1,
      compacted: inputCapture.evidence.compacted ||
        sourceCapture.evidence.compacted ||
        authoritativeCapture.evidence.compacted,
      authoritativePath: authoritativeCapture.path,
      sourcePath: sourceCapture.path,
      usedRawSibling: sourceCapture === rawSiblingCapture,
      input: inputCapture.evidence,
      source: sourceCapture.evidence,
      ...(rawSiblingCapture && rawSiblingCapture !== sourceCapture
        ? { raw: rawSiblingCapture.evidence }
        : {}),
    },
  };
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

function hasCursorAddressing(source) {
  return /\x1b\[(?:\?[0-9;]*[hl]|[0-9;]*[ABCDEFGHJKSTdfsu])/.test(source);
}

function visitRenderedFrameText(source, options, visit) {
  const cols = positiveInteger(options?.cols, 100);
  const rows = positiveInteger(options?.rows, 40);
  if (!hasCursorAddressing(source)) {
    const lines = stripAnsi(source).replace(/\r/g, "").split("\n");
    visit({ index: 0, reason: "plain", cursor: null, lines });
    return { cols, rows, frameCount: 1, repaintCount: 0, usedTerminalModel: false };
  }

  const screen = Array.from({ length: rows }, () => []);
  let row = 0;
  let col = 0;
  let savedRow = 0;
  let savedCol = 0;
  let repaintCount = 0;
  let frameCount = 0;
  let lastFrameText = null;
  let pendingScrolledLines = [];

  function clampCursor() {
    row = Math.max(0, Math.min(rows - 1, row));
    col = Math.max(0, Math.min(cols - 1, col));
  }

  function clearRow(targetRow) {
    screen[targetRow] = [];
  }

  function clearAll() {
    for (let index = 0; index < rows; index++) clearRow(index);
  }

  function newline() {
    row += 1;
    if (row >= rows) {
      const scrolled = lineText(screen[0]);
      if (scrolled.trim().length > 0) pendingScrolledLines.push(scrolled);
      screen.shift();
      screen.push([]);
      row = rows - 1;
    }
  }

  function putChar(char) {
    if (char === "\t") {
      const nextStop = Math.min(cols, col + (8 - (col % 8)));
      while (col < nextStop) putChar(" ");
      return;
    }
    if (col >= cols) {
      col = 0;
      newline();
    }
    screen[row][col] = char;
    col += 1;
  }

  function lineText(line) {
    let end = line.length;
    while (end > 0 && (line[end - 1] ?? " ") === " ") end -= 1;
    return Array.from({ length: end }, (_, index) => line[index] ?? " ").join("");
  }

  function currentLines() {
    const lines = screen.map(lineText);
    let first = 0;
    let last = lines.length - 1;
    while (first <= last && lines[first].trim().length === 0) first += 1;
    while (last >= first && lines[last].trim().length === 0) last -= 1;
    return lines.slice(first, last + 1);
  }

  function emit(reason) {
    const lines = currentLines();
    const scrolledLines = pendingScrolledLines;
    pendingScrolledLines = [];
    const text = lines.join("\n");
    if (text.length === 0 || (text === lastFrameText && scrolledLines.length === 0)) return;
    lastFrameText = text;
    visit({
      index: frameCount,
      reason,
      cursor: { row, col },
      scrolledLines,
      lines,
    });
    frameCount += 1;
  }

  function parseParams(paramsText) {
    const privatePrefix = paramsText.startsWith("?");
    const normalized = privatePrefix ? paramsText.slice(1) : paramsText;
    const params = normalized.length === 0
      ? []
      : normalized.split(";").map((part) => Number(part === "" ? 0 : part));
    return { privatePrefix, params };
  }

  function param(params, index, fallback) {
    const value = Number(params[index]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  }

  function eraseInLine(mode) {
    if (mode === 1) {
      for (let x = 0; x <= col; x++) screen[row][x] = " ";
    } else if (mode === 2) {
      clearRow(row);
    } else {
      for (let x = col; x < cols; x++) screen[row][x] = " ";
    }
  }

  function eraseInDisplay(mode) {
    if (mode === 2 || mode === 3) {
      clearAll();
      row = 0;
      col = 0;
    } else if (mode === 1) {
      for (let y = 0; y < row; y++) clearRow(y);
      for (let x = 0; x <= col; x++) screen[row][x] = " ";
    } else {
      for (let x = col; x < cols; x++) screen[row][x] = " ";
      for (let y = row + 1; y < rows; y++) clearRow(y);
    }
  }

  function handleCsi(paramsText, final) {
    const { privatePrefix, params } = parseParams(paramsText);
    if (privatePrefix && params.includes(2026) && final === "l") {
      repaintCount += 1;
      emit("sync-output-end");
      return;
    }
    if (privatePrefix) return;
    switch (final) {
      case "A": row -= param(params, 0, 1); break;
      case "B": row += param(params, 0, 1); break;
      case "C": col += param(params, 0, 1); break;
      case "D": col -= param(params, 0, 1); break;
      case "E":
        row += param(params, 0, 1);
        col = 0;
        break;
      case "F":
        row -= param(params, 0, 1);
        col = 0;
        break;
      case "G": col = param(params, 0, 1) - 1; break;
      case "H":
      case "f":
        row = param(params, 0, 1) - 1;
        col = param(params, 1, 1) - 1;
        break;
      case "d": row = param(params, 0, 1) - 1; break;
      case "J": eraseInDisplay(params[0] ?? 0); break;
      case "K": eraseInLine(params[0] ?? 0); break;
      case "s":
        savedRow = row;
        savedCol = col;
        break;
      case "u":
        row = savedRow;
        col = savedCol;
        break;
      default:
        break;
    }
    clampCursor();
  }

  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char === "\x1b") {
      const next = source[index + 1];
      if (next === "[") {
        let end = index + 2;
        while (end < source.length && !/[@-~]/.test(source[end])) end += 1;
        if (end < source.length) {
          handleCsi(source.slice(index + 2, end), source[end]);
          index = end;
          continue;
        }
      } else if (next === "]") {
        let end = index + 2;
        while (end < source.length) {
          if (source[end] === "\x07") break;
          if (source[end] === "\x1b" && source[end + 1] === "\\") {
            end += 1;
            break;
          }
          end += 1;
        }
        index = end;
        continue;
      } else if (next === "(" || next === ")" || next === "#" || next === "%") {
        index += 2;
        continue;
      } else if (next === "7") {
        savedRow = row;
        savedCol = col;
        index += 1;
        continue;
      } else if (next === "8") {
        row = savedRow;
        col = savedCol;
        clampCursor();
        index += 1;
        continue;
      } else {
        index += 1;
        continue;
      }
    }
    if (char === "\x07") continue;
    if (char === "\r") {
      col = 0;
      continue;
    }
    if (char === "\n") {
      newline();
      continue;
    }
    if (char === "\b") {
      col = Math.max(0, col - 1);
      continue;
    }
    const code = char.codePointAt(0) ?? 0;
    if (code >= 32 && code !== 127) putChar(char);
  }

  emit("final");
  return { cols, rows, frameCount, repaintCount, usedTerminalModel: true };
}

export function visitRenderedFrames(source, options, visit) {
  const segments = Array.isArray(source)
    ? source.map((segment) => typeof segment === "string" ? { text: segment } : segment)
    : [{ text: String(source ?? "") }];
  let frameCount = 0;
  let repaintCount = 0;
  let usedTerminalModel = false;
  const cols = positiveInteger(options?.cols, 100);
  const rows = positiveInteger(options?.rows, 40);

  // Each retained range is parsed with fresh terminal state. Carrying cursor or
  // escape state across an omitted byte range could manufacture a rendered event.
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex++) {
    const segment = segments[segmentIndex];
    const { text, ...segmentEvidence } = segment;
    const result = visitRenderedFrameText(String(text ?? ""), options, (frame) => {
      visit({
        ...frame,
        index: frameCount,
        sourceSegment: {
          ...segmentEvidence,
          segmentIndex,
          discontinuityBefore: segmentIndex > 0,
        },
      });
      frameCount += 1;
    });
    repaintCount += result.repaintCount;
    usedTerminalModel ||= result.usedTerminalModel;
  }

  return {
    cols,
    rows,
    frameCount,
    repaintCount,
    usedTerminalModel,
    segmentCount: segments.length,
  };
}

function normalizeToolDetail(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .replace(/^·\s*/, "")
    .replace(/\s*·$/, "")
    .trim();
}

function splitKnownToolBody(body) {
  const known = knownToolRe.exec(body);
  if (!known) return null;
  const tool = known[1].replace(/\s+/g, " ").trim();
  let rest = known[2].trim();
  if (rest.startsWith("·")) {
    return { tool, detail: normalizeToolDetail(rest) };
  }
  const segments = rest.split(/\s+·\s+/);
  const outcomeIndex = segments.findIndex((segment) => outcomeStartRe.test(segment));
  if (outcomeIndex >= 0) rest = segments.slice(0, outcomeIndex).join(" · ");
  return { tool, detail: normalizeToolDetail(rest) };
}

function splitGenericToolBody(body) {
  const segments = body.split(/\s+·\s+/);
  const outcomeIndex = segments.findIndex((segment) => outcomeStartRe.test(segment));
  const label = (outcomeIndex >= 0 ? segments.slice(0, outcomeIndex) : segments)
    .join(" · ")
    .replace(/\s*·$/, "")
    .trim();
  return { tool: label, detail: "" };
}

export function parseToolDisplayLine(line) {
  const original = stripAnsi(line).replace(/\r/g, "").trim();
  const boxed = /^[│║]/u.test(original) || /[│║]$/u.test(original);
  const clean = original
    .replace(/^[│║]\s?/, "")
    .replace(/\s?[│║]$/, "")
    .trim();
  const markerMatch = new RegExp(`^([${spinnerChars}✓✗›])\\s+(.+)$`, "u").exec(clean);
  if (!markerMatch) return null;

  const marker = markerMatch[1];
  let body = markerMatch[2].replace(/\s+/g, " ").trim();
  const durationMatch = /\s+\((\d+(?:\.\d+)?)s\)\s*$/.exec(body);
  if (durationMatch) body = body.slice(0, durationMatch.index).trim();
  const exitMatch = /(?:^|\s+·\s+)(?:curl\s+)?exit\s+(-?\d+)\b/i.exec(body);
  const running = runningMarkerRe.test(marker);
  if (!running && marker !== "✗" && !durationMatch && !body.includes(" · ")) return null;
  if (marker === "›" && !visibleOutcomeRe.test(body)) return null;

  const failedWrapper = marker === "✗" ? /^Failed\s+·\s+(.+)$/i.exec(body) : null;
  const toolBody = failedWrapper?.[1] ?? body;
  const known = splitKnownToolBody(toolBody);
  if (running && known === null) return null;
  const parsed = known ?? splitGenericToolBody(toolBody);
  if (!parsed.tool) return null;
  const aggregate = marker === "✓" && /^Explored\s+\d+\b/i.test(body);
  const failed = marker === "✗" || (exitMatch !== null && Number(exitMatch[1]) !== 0);
  const rendering = running
    ? "running"
    : marker === "›"
      ? "child"
      : boxed || (durationMatch !== null && body.includes(" · "))
        ? "expanded"
        : "compact";
  const detailKey = normalizeToolDetail(parsed.detail).toLowerCase();
  const toolKey = parsed.tool.toLowerCase();

  return {
    marker,
    text: clean,
    tool: parsed.tool,
    detail: parsed.detail,
    label: parsed.detail ? `${parsed.tool} ${parsed.detail}` : parsed.tool,
    toolKey,
    detailKey,
    identityKey: `${toolKey}:${detailKey}`,
    rendering,
    status: running ? "running" : aggregate ? "summary" : failed ? "failed" : "done",
    aggregate,
    exitCode: exitMatch ? Number(exitMatch[1]) : null,
  };
}

function comparableDetail(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/["'`]/g, "")
    .replace(/…+$/u, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function toolDisplaysCompatible(left, right) {
  if (!left || !right || left.toolKey !== right.toolKey) return false;
  const a = comparableDetail(left.detailKey);
  const b = comparableDetail(right.detailKey);
  if (a === b) return true;
  if (a.length === 0 || b.length === 0) return false;
  const leftTruncated = /…+$/u.test(String(left.detail ?? "").trim());
  const rightTruncated = /…+$/u.test(String(right.detail ?? "").trim());
  return (leftTruncated && a.length >= 8 && b.startsWith(a)) ||
    (rightTruncated && b.length >= 8 && a.startsWith(b));
}

const BOX_TOP_RE = /^[╭╔┌][─-╿]+[╮╗┐]$/u;
const BOX_BOTTOM_RE = /^[╰╚└][─-╿]+[╯╝┘]$/u;

/** The text a box line carries, with its vertical rules removed. */
export function boxInnerContent(line) {
  return stripAnsi(line)
    .replace(/\r/g, "")
    .trim()
    .replace(/^[│║]\s?/, "")
    .replace(/\s?[│║]$/, "")
    .trim();
}

/**
 * Mark, for an ORDERED run of rendered lines, which belong to a TOOL-RESULT CARD.
 *
 * A tool-result card is a box whose first content line is a rendered tool display
 * (`✓ Shell · …`, `✗ Browser: hover · …`); everything between its borders is that tool's OWN
 * output — an exit code, a stderr, a traceback, a `[TUI-TOOL-001]` line. It is the transcript of a
 * step the agent took, NOT the agent's answer, and a failed step is ordinary agent behaviour that
 * the loop recovers from. Readers that hunt for answer-level failures must therefore be able to
 * exclude it structurally rather than by guessing at its content.
 *
 * Order matters, so this operates on a contiguous line run (one frame, one scrollback chunk, one
 * speaker block) — never on a de-duplicated line set, where identical borders from different cards
 * collapse and the box structure is destroyed.
 *
 * Returns a boolean array parallel to `lines`; borders included. An unterminated box marks nothing,
 * which keeps a truncated frame from hiding a real failure.
 */
export function toolResultCardMask(lines) {
  const mask = new Array(lines.length).fill(false);
  let openIndex = -1;
  let isToolCard = false;
  let sawContent = false;
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = stripAnsi(lines[index]).replace(/\r/g, "").trim();
    if (openIndex < 0) {
      if (BOX_TOP_RE.test(trimmed)) {
        openIndex = index;
        isToolCard = false;
        sawContent = false;
      }
      continue;
    }
    if (BOX_BOTTOM_RE.test(trimmed)) {
      if (isToolCard) for (let inner = openIndex; inner <= index; inner += 1) mask[inner] = true;
      openIndex = -1;
      isToolCard = false;
      sawContent = false;
      continue;
    }
    if (BOX_TOP_RE.test(trimmed)) {
      // A new card opened before the previous one closed (a redraw seam). Restart on the newer box
      // rather than swallowing the rest of the run.
      openIndex = index;
      isToolCard = false;
      sawContent = false;
      continue;
    }
    if (!sawContent) {
      const content = boxInnerContent(lines[index]);
      if (content.length > 0) {
        sawContent = true;
        isToolCard = parseToolDisplayLine(content) !== null;
      }
    }
  }
  return mask;
}

/** The subset of an ordered line run that is NOT tool-result-card content. */
export function linesOutsideToolResultCards(lines) {
  const mask = toolResultCardMask(lines);
  return lines.filter((_line, index) => !mask[index]);
}

export function isLikelyRedrawCollision(line, width = 102) {
  const clean = stripAnsi(line).replace(/\r/g, "");
  if (clean.length <= width) return false;
  if (/(?:full access|agent working|send ·|commands ·|\d+%)[^\n]{0,12}[╭╰┌└]/iu.test(clean)) return true;
  if (/[╮╯┐┘][^\n]{0,12}(?:[╭╰┌└]|▌\s+(?:you|omega)\b)/iu.test(clean)) return true;
  const anchors = clean.match(/(?:[╭╰┌└][─═]+|▌\s+(?:you|omega)\b|agent working|full access|type a task|working…)/giu) ?? [];
  return anchors.length >= 2;
}
