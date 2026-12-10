import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { gzipSync } from "node:zlib";

export const PTY_CAPTURE_FORMAT = "omega-pty-capture";
export const PTY_CAPTURE_VERSION = 1;
export const PTY_CAPTURE_STORE_DIRECTORY = ".pty-capture-blobs";

const KIB = 1024;
const MIB = 1024 * KIB;
const DEFAULT_SEGMENT_RAW_BYTES = 8 * MIB;
const DEFAULT_LIVE_TAIL_BYTES = 256 * KIB;
const DEFAULT_TEXT_DIAGNOSTIC_BYTES = 256 * KIB;
const DEFAULT_COMPATIBILITY_RAW_BYTES = 8 * MIB;
const DEFAULT_GZIP_LEVEL = 6;
const SHA256_RE = /^[a-f0-9]{64}$/u;

function temporarySibling(path) {
  return `${path}.${process.pid}.${randomUUID()}.tmp`;
}

function syncParentDirectory(path) {
  if (process.platform === "win32") return;
  const fd = openSync(dirname(path), "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeAll(fd, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new Error("could not write PTY capture bytes");
    offset += written;
  }
}

function writeFileAtomically(path, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  const temporaryPath = temporarySibling(path);
  let fd;
  try {
    fd = openSync(temporaryPath, "wx", 0o666);
    writeAll(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporaryPath, path);
    syncParentDirectory(path);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}

function replaceWithEmptyFile(path) {
  writeFileAtomically(path, Buffer.alloc(0));
}

function mkdirDurably(path) {
  if (existsSync(path)) return;
  const parent = dirname(path);
  if (parent !== path) mkdirDurably(parent);
  try {
    mkdirSync(path);
  } catch (error) {
    // EEXIST is not a failure, it is the OTHER writer having won.
    //
    // The blob store is content-addressed and shared by every task in a run
    // dir: `sha256/<ab>/<digest>.screen.raw`. Serially, `existsSync` then
    // `mkdirSync` is fine. Concurrently, two tasks whose captures happen to
    // share the first digest byte both see the shard directory missing and both
    // create it — and the loser threw, failing a capture write and destroying
    // that task's evidence. The blob WRITE was already race-tolerant
    // (`writeContentAddressedBlob` re-validates on collision); only its
    // directory was not.
    if (error?.code !== "EEXIST") throw error;
    return;
  }
  syncParentDirectory(path);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function removeFile(path) {
  if (path !== undefined) rmSync(path, { force: true });
}

function positiveInteger(value, fallback, name) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return number;
}

function nonnegativeInteger(value, fallback, name) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new TypeError(`${name} must be a nonnegative integer`);
  }
  return number;
}

function gzipLevel(value) {
  const number = value === undefined ? DEFAULT_GZIP_LEVEL : Number(value);
  if (!Number.isInteger(number) || number < 0 || number > 9) {
    throw new TypeError("gzipLevel must be an integer from 0 through 9");
  }
  return number;
}

function portableRelative(from, to) {
  return relative(from, to).split(sep).join("/");
}

function defaultBlobStorePath(rawPath, options) {
  if (options.blobStorePath !== undefined) return resolve(String(options.blobStorePath));
  const configured = process.env.TUI_SIM_CAPTURE_BLOB_STORE;
  if (configured) return resolve(configured);
  if (process.env.TUI_SIM_BENCHMARK_ACCEPTANCE === "1") {
    if (process.env.TUI_SIM_RUN_DIR) {
      return resolve(process.env.TUI_SIM_RUN_DIR, PTY_CAPTURE_STORE_DIRECTORY);
    }
    for (let cursor = dirname(rawPath);;) {
      if (basename(cursor) === ".private") {
        return resolve(dirname(cursor), PTY_CAPTURE_STORE_DIRECTORY);
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }
  return resolve(dirname(rawPath), PTY_CAPTURE_STORE_DIRECTORY);
}

export function ptyCaptureDirectory(rawPath) {
  return `${rawPath}.capture`;
}

export function ptyCaptureOpenManifestPath(rawPath) {
  return resolve(ptyCaptureDirectory(rawPath), "manifest.screen.raw");
}

class BoundedTail {
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.parts = [];
    this.headOffset = 0;
    this.byteLength = 0;
  }

  append(value) {
    if (value.length === 0) return;
    this.parts.push(value);
    this.byteLength += value.length;
    let remove = this.byteLength - this.maxBytes;
    while (remove > 0 && this.parts.length > 0) {
      const first = this.parts[0];
      const available = first.length - this.headOffset;
      if (remove < available) {
        this.parts[0] = Buffer.from(first.subarray(this.headOffset + remove));
        this.headOffset = 0;
        this.byteLength -= remove;
        remove = 0;
      } else {
        remove -= available;
        this.byteLength -= available;
        this.parts.shift();
        this.headOffset = 0;
      }
    }
  }

  buffer() {
    if (this.parts.length === 0) return Buffer.alloc(0);
    if (this.parts.length === 1) return Buffer.from(this.parts[0].subarray(this.headOffset));
    const parts = [this.parts[0].subarray(this.headOffset), ...this.parts.slice(1)];
    return Buffer.concat(parts, this.byteLength);
  }
}

function validateExistingBlob(path, bytes, expectedSha256) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size !== bytes.length) {
    throw new Error(`content-addressed PTY blob collision at ${path}`);
  }
  const existing = readFileSync(path);
  if (sha256(existing) !== expectedSha256 || !existing.equals(bytes)) {
    throw new Error(`content-addressed PTY blob checksum mismatch at ${path}`);
  }
}

function writeContentAddressedBlob(storePath, bytes) {
  const digest = sha256(bytes);
  if (!SHA256_RE.test(digest)) throw new Error("could not hash PTY capture blob");
  const key = `sha256/${digest.slice(0, 2)}/${digest}.screen.raw`;
  const path = resolve(storePath, ...key.split("/"));
  mkdirDurably(dirname(path));
  if (existsSync(path)) {
    validateExistingBlob(path, bytes, digest);
    return { key, path, sha256: digest, bytes: bytes.length, reused: true };
  }
  try {
    writeFileAtomically(path, bytes);
  } catch (error) {
    if (!existsSync(path)) throw error;
    validateExistingBlob(path, bytes, digest);
    return { key, path, sha256: digest, bytes: bytes.length, reused: true };
  }
  return { key, path, sha256: digest, bytes: bytes.length, reused: false };
}

export function createTerminalTextStripper() {
  let state = "text";

  return {
    write(value) {
      const input = String(value ?? "");
      const output = [];
      let visibleStart = state === "text" ? 0 : -1;

      const enterText = (nextVisibleStart) => {
        state = "text";
        visibleStart = nextVisibleStart;
      };

      for (let index = 0; index < input.length; index++) {
        const code = input.charCodeAt(index);

        if (state === "text") {
          if (code === 0x1b || code === 0x0d || code === 0x07 || (code >= 0x80 && code <= 0x9f)) {
            if (visibleStart < index) output.push(input.slice(visibleStart, index));
            visibleStart = -1;
            if (code === 0x1b) state = "escape";
            else if (code === 0x9b) state = "csi";
            else if (code === 0x9d) state = "osc";
            else if ([0x90, 0x98, 0x9e, 0x9f].includes(code)) state = "control-string";
            else enterText(index + 1);
          }
          continue;
        }

        if (state === "escape") {
          if (code === 0x5b) state = "csi";
          else if (code === 0x5d) state = "osc";
          else if ([0x50, 0x58, 0x5e, 0x5f].includes(code)) state = "control-string";
          else if ([0x28, 0x29, 0x2a, 0x2b, 0x2d, 0x2e, 0x2f].includes(code)) state = "escape-one";
          else if (code >= 0x20 && code <= 0x2f) state = "escape-intermediate";
          else enterText(index + 1);
          continue;
        }

        if (state === "escape-one") {
          enterText(index + 1);
          continue;
        }

        if (state === "escape-intermediate") {
          if (code >= 0x30 && code <= 0x7e) enterText(index + 1);
          continue;
        }

        if (state === "csi") {
          if (code >= 0x40 && code <= 0x7e) enterText(index + 1);
          else if (code === 0x1b) state = "escape";
          continue;
        }

        if (state === "osc" || state === "control-string") {
          if (code === 0x07 && state === "osc") enterText(index + 1);
          else if (code === 0x1b) state = `${state}-escape`;
          continue;
        }

        if (state === "osc-escape" || state === "control-string-escape") {
          if (code === 0x5c || (code === 0x07 && state === "osc-escape")) enterText(index + 1);
          else if (code !== 0x1b) state = state.slice(0, -"-escape".length);
        }
      }

      if (state === "text" && visibleStart < input.length) output.push(input.slice(visibleStart));
      return output.join("");
    },

    end() {
      state = "text";
      return "";
    },
  };
}

export function stripTerminalText(value) {
  const stripper = createTerminalTextStripper();
  return stripper.write(value) + stripper.end();
}

function storeLocator(rawPath, storePath) {
  const directory = basename(storePath);
  for (let cursor = dirname(rawPath);;) {
    if (resolve(cursor, directory) === storePath) return { directory };
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return { directory, absolutePath: storePath };
}

function utf8Tail(value) {
  let offset = 0;
  while (offset < Math.min(3, value.length) && (value[offset] & 0xc0) === 0x80) offset += 1;
  return offset === 0 ? value : value.subarray(offset);
}

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function createPtyCaptureWriter(rawPath, options = {}) {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new TypeError("rawPath must be a non-empty string");
  }
  const captureRawPath = resolve(rawPath);
  const textPath = resolve(options.textPath ?? `${captureRawPath}.txt`);
  const segmentRawBytes = positiveInteger(
    options.segmentRawBytes ?? process.env.TUI_SIM_CAPTURE_SEGMENT_RAW_BYTES,
    DEFAULT_SEGMENT_RAW_BYTES,
    "segmentRawBytes",
  );
  const liveTailBytes = positiveInteger(
    options.liveTailBytes ?? process.env.TUI_SIM_CAPTURE_LIVE_TAIL_BYTES,
    DEFAULT_LIVE_TAIL_BYTES,
    "liveTailBytes",
  );
  const textDiagnosticBytes = positiveInteger(
    options.textDiagnosticBytes ?? process.env.TUI_SIM_CAPTURE_TEXT_DIAGNOSTIC_BYTES,
    DEFAULT_TEXT_DIAGNOSTIC_BYTES,
    "textDiagnosticBytes",
  );
  const compatibilityRawBytes = nonnegativeInteger(
    options.compatibilityRawBytes ?? process.env.TUI_SIM_CAPTURE_COMPATIBILITY_RAW_BYTES,
    process.env.TUI_SIM_BENCHMARK_ACCEPTANCE === "1"
      ? 0
      : DEFAULT_COMPATIBILITY_RAW_BYTES,
    "compatibilityRawBytes",
  );
  const compressionLevel = gzipLevel(options.gzipLevel ?? process.env.TUI_SIM_CAPTURE_GZIP_LEVEL);
  // Retained as a validated no-op for callers that configured the old finalization stream.
  if (options.textReadHighWaterMark !== undefined) {
    positiveInteger(options.textReadHighWaterMark, 1, "textReadHighWaterMark");
  }
  if (textPath === captureRawPath) throw new TypeError("textPath must differ from rawPath");

  const captureId = randomUUID();
  const captureDirectory = ptyCaptureDirectory(captureRawPath);
  const openManifestPath = ptyCaptureOpenManifestPath(captureRawPath);
  const journalDirectory = resolve(captureDirectory, "journals");
  const blobStorePath = defaultBlobStorePath(captureRawPath, options);
  const blobStore = storeLocator(captureRawPath, blobStorePath);
  mkdirDurably(blobStorePath);
  rmSync(captureDirectory, { recursive: true, force: true });
  mkdirDurably(journalDirectory);
  replaceWithEmptyFile(captureRawPath);

  const wholeRawHash = createHash("sha256");
  const wholeTextHash = createHash("sha256");
  const rawTail = new BoundedTail(liveTailBytes);
  const textTail = new BoundedTail(textDiagnosticBytes);
  const textDecoder = new StringDecoder("utf8");
  const textStripper = createTerminalTextStripper();
  const segments = [];
  let compatibilityParts = [];
  let compatibilityBytes = 0;
  let compatibilityPossible = compatibilityRawBytes > 0;
  let currentParts = [];
  let currentBytes = 0;
  let currentJournal;
  let danglingHighSurrogate = "";
  let totalBytesAccepted = 0;
  let totalBytesWritten = 0;
  let totalTextBytes = 0;
  let textNewlineCount = 0;
  let bytesSinceCheckpoint = 0;
  let pendingBytes = 0;
  let checkpointCount = 0;
  let rawWriteCalls = 0;
  let manifestRevision = 0;
  let manifestCommitCount = 0;
  let blobsCreated = 0;
  let blobsReused = 0;
  let state = "open";
  let finalizePromise;

  function rawDigest() {
    return wholeRawHash.copy().digest("hex");
  }

  function appendStrippedText(value) {
    if (value.length === 0) return;
    const bytes = Buffer.from(value, "utf8");
    wholeTextHash.update(bytes);
    textTail.append(bytes);
    totalTextBytes += bytes.length;
    let newline = -1;
    while ((newline = value.indexOf("\n", newline + 1)) >= 0) textNewlineCount += 1;
  }

  function liveTailMetadata(tail, manifestState) {
    return {
      path: manifestState === "complete"
        ? `${basename(captureRawPath)}.capture/tail.screen.raw`
        : basename(captureRawPath),
      authoritative: false,
      startRawByte: totalBytesAccepted - tail.length,
      endRawByte: totalBytesAccepted,
      rawBytes: tail.length,
      sha256: sha256(tail),
      maxRawBytes: liveTailBytes,
    };
  }

  function compressedStorageMetadata() {
    const unique = new Map();
    let referencedBytes = 0;
    for (const segment of segments) {
      referencedBytes += segment.storedBytes;
      unique.set(segment.blob, segment.storedBytes);
    }
    return {
      referencedBytes,
      uniqueBytes: [...unique.values()].reduce((total, bytes) => total + bytes, 0),
      uniqueBlobCount: unique.size,
    };
  }

  function baseManifest(manifestState, openSegment, text) {
    const tail = rawTail.buffer();
    return {
      format: PTY_CAPTURE_FORMAT,
      version: PTY_CAPTURE_VERSION,
      state: manifestState,
      captureId,
      revision: manifestRevision + 1,
      rawName: basename(captureRawPath),
      encoding: "segmented-gzip",
      hashAlgorithm: "sha256",
      segmentRawBytes,
      gzipLevel: compressionLevel,
      totalRawBytes: totalBytesAccepted,
      rawSha256: rawDigest(),
      store: blobStore,
      compressedStorage: compressedStorageMetadata(),
      segments,
      ...(openSegment === undefined ? {} : { openSegment }),
      liveTail: liveTailMetadata(tail, manifestState),
      ...(text === undefined ? {} : { text }),
    };
  }

  function publishLiveTail() {
    const tail = rawTail.buffer();
    writeFileAtomically(captureRawPath, tail);
    return tail;
  }

  function publishOpenManifest(manifestState, openSegment) {
    const manifest = baseManifest(manifestState, openSegment);
    writeFileAtomically(openManifestPath, jsonBytes(manifest));
    manifestRevision = manifest.revision;
    manifestCommitCount += 1;
    totalBytesWritten = totalBytesAccepted;
    pendingBytes = 0;
    return manifest;
  }

  function removePriorJournal(nextJournal) {
    if (currentJournal?.path && currentJournal.path !== nextJournal?.path) {
      rmSync(currentJournal.path, { force: true });
    }
    currentJournal = nextJournal;
  }

  function currentRawBuffer() {
    if (currentParts.length === 0) return Buffer.alloc(0);
    if (currentParts.length === 1) return currentParts[0];
    return Buffer.concat(currentParts, currentBytes);
  }

  function persistCurrentJournal(manifestState = "open") {
    if (currentBytes === 0) {
      publishLiveTail();
      publishOpenManifest(manifestState, undefined);
      removePriorJournal(undefined);
      return;
    }
    const raw = currentRawBuffer();
    const journalPath = resolve(journalDirectory, `${captureId}-${manifestRevision + 1}.screen.raw`);
    writeFileAtomically(journalPath, raw);
    const openSegment = {
      encoding: "identity",
      path: portableRelative(captureDirectory, journalPath),
      rawOffset: totalBytesAccepted - raw.length,
      rawBytes: raw.length,
      rawSha256: sha256(raw),
      storedBytes: raw.length,
      storedSha256: sha256(raw),
    };
    const previous = currentJournal;
    publishLiveTail();
    publishOpenManifest(manifestState, openSegment);
    currentJournal = { path: journalPath };
    if (previous?.path !== journalPath) removeFile(previous?.path);
  }

  function sealCurrentSegment({ publish = true, manifestState = "open" } = {}) {
    if (currentBytes === 0) return;
    const raw = currentRawBuffer();
    const compressed = gzipSync(raw, { level: compressionLevel, mtime: 0 });
    const blob = writeContentAddressedBlob(blobStorePath, compressed);
    if (blob.reused) blobsReused += 1;
    else blobsCreated += 1;
    segments.push({
      index: segments.length,
      encoding: "gzip",
      blob: blob.key,
      rawOffset: totalBytesAccepted - raw.length,
      rawBytes: raw.length,
      rawSha256: sha256(raw),
      storedBytes: blob.bytes,
      storedSha256: blob.sha256,
    });
    currentParts = [];
    currentBytes = 0;
    if (publish) {
      const previous = currentJournal;
      publishLiveTail();
      publishOpenManifest(manifestState, undefined);
      currentJournal = undefined;
      removeFile(previous?.path);
    }
  }

  function acceptBytes(value) {
    for (let offset = 0; offset < value.length;) {
      if (currentBytes === segmentRawBytes) sealCurrentSegment();
      const length = Math.min(segmentRawBytes - currentBytes, value.length - offset);
      const part = Buffer.from(value.subarray(offset, offset + length));
      if (compatibilityPossible) {
        if (compatibilityBytes + part.length <= compatibilityRawBytes) {
          compatibilityParts.push(part);
          compatibilityBytes += part.length;
        } else {
          compatibilityPossible = false;
          compatibilityParts = [];
          compatibilityBytes = 0;
        }
      }
      wholeRawHash.update(part);
      rawTail.append(part);
      appendStrippedText(textStripper.write(textDecoder.write(part)));
      currentParts.push(part);
      currentBytes += part.length;
      totalBytesAccepted += part.length;
      bytesSinceCheckpoint += part.length;
      pendingBytes += part.length;
      offset += length;
      if (currentBytes === segmentRawBytes) sealCurrentSegment();
    }
  }

  function enqueueString(value) {
    let text = danglingHighSurrogate + value;
    danglingHighSurrogate = "";
    if (text.length > 0) {
      const lastCodeUnit = text.charCodeAt(text.length - 1);
      if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
        danglingHighSurrogate = text.at(-1);
        text = text.slice(0, -1);
      }
    }
    if (text.length > 0) acceptBytes(Buffer.from(text, "utf8"));
  }

  function flushDanglingSurrogate() {
    if (danglingHighSurrogate.length === 0) return;
    acceptBytes(Buffer.from(danglingHighSurrogate, "utf8"));
    danglingHighSurrogate = "";
  }

  function checkpoint() {
    const bytesAtStart = bytesSinceCheckpoint;
    if (currentBytes === segmentRawBytes) sealCurrentSegment();
    if (pendingBytes > 0) persistCurrentJournal();
    checkpointCount += 1;
    if (bytesAtStart > 0) rawWriteCalls += 1;
    bytesSinceCheckpoint = 0;
    return { bytesWritten: bytesAtStart, totalBytesWritten };
  }

  function finalizedTextMetadata(bytes) {
    return {
      path: basename(textPath),
      encoding: "utf8",
      derivation: "terminal-control-stripped-v1",
      strategy: totalTextBytes > bytes.length ? "bounded-tail-v1" : "full-capture",
      originalBytes: totalTextBytes,
      retainedBytes: bytes.length,
      omittedBytes: totalTextBytes - bytes.length,
      startByte: totalTextBytes - bytes.length,
      lineCount: textNewlineCount + 1,
      sourceSha256: wholeTextHash.copy().digest("hex"),
      storedSha256: sha256(bytes),
      maxRetainedBytes: textDiagnosticBytes,
    };
  }

  function cleanupCompletedSidecar(tail, keepManifest) {
    for (const name of readdirSync(captureDirectory)) {
      if (keepManifest && name === "manifest.screen.raw") continue;
      rmSync(resolve(captureDirectory, name), { force: true, recursive: true });
    }
    writeFileAtomically(resolve(captureDirectory, "tail.screen.raw"), tail);
  }

  publishLiveTail();
  publishOpenManifest("open", undefined);

  const writer = {
    append(chunk) {
      if (state !== "open") throw new Error(`cannot append to a ${state} PTY capture`);
      if (typeof chunk === "string") {
        enqueueString(chunk);
      } else if (chunk instanceof Uint8Array) {
        flushDanglingSurrogate();
        acceptBytes(Buffer.from(chunk));
      } else {
        throw new TypeError("PTY capture chunks must be strings or Uint8Array values");
      }
    },

    checkpoint() {
      if (state !== "open") throw new Error(`cannot checkpoint a ${state} PTY capture`);
      return checkpoint();
    },

    finalize() {
      if (finalizePromise !== undefined) return finalizePromise;
      if (state !== "open") throw new Error(`cannot finalize a ${state} PTY capture`);
      state = "finalizing";
      finalizePromise = (async () => {
        await Promise.resolve();
        flushDanglingSurrogate();
        const bytesAtStart = bytesSinceCheckpoint;
        const compatibilityRaw = compatibilityPossible
          ? Buffer.concat(compatibilityParts, compatibilityBytes)
          : null;
        sealCurrentSegment({ publish: false });
        const previous = currentJournal;
        const tail = publishLiveTail();
        publishOpenManifest("finalizing", undefined);
        currentJournal = undefined;
        removeFile(previous?.path);
        checkpointCount += 1;
        if (bytesAtStart > 0) rawWriteCalls += 1;
        bytesSinceCheckpoint = 0;

        appendStrippedText(textStripper.write(textDecoder.end()) + textStripper.end());
        const textBytes = utf8Tail(textTail.buffer());
        const text = finalizedTextMetadata(textBytes);
        writeFileAtomically(textPath, textBytes);

        const completed = baseManifest("complete", undefined, text);
        const manifestPath = compatibilityRaw === null ? captureRawPath : openManifestPath;
        writeFileAtomically(manifestPath, jsonBytes(completed));
        if (compatibilityRaw !== null) writeFileAtomically(captureRawPath, compatibilityRaw);
        manifestRevision = completed.revision;
        manifestCommitCount += 1;
        cleanupCompletedSidecar(tail, compatibilityRaw !== null);
        state = "finalized";
        const compressedStorage = compressedStorageMetadata();
        return {
          bytesWritten: bytesAtStart,
          totalBytesWritten,
          rawPath: captureRawPath,
          textPath,
          manifestPath,
          format: PTY_CAPTURE_FORMAT,
          state: "complete",
          rawBytes: totalBytesAccepted,
          rawSha256: completed.rawSha256,
          segmentCount: segments.length,
          referencedCompressedBytes: compressedStorage.referencedBytes,
          uniqueCompressedBytes: compressedStorage.uniqueBytes,
          uniqueBlobCount: compressedStorage.uniqueBlobCount,
          blobStorePath,
        };
      })();
      return finalizePromise;
    },

    stats() {
      return {
        state,
        pendingBytes,
        totalBytesWritten,
        totalBytesAccepted,
        checkpointCount,
        rawWriteCalls,
        segmentCount: segments.length,
        currentSegmentBytes: currentBytes,
        manifestCommitCount,
        blobsCreated,
        blobsReused,
        liveTailBytes: rawTail.byteLength,
        textDiagnosticBytes: textTail.byteLength,
        compatibilityRawBytes: compatibilityBytes,
        compatibilityPossible,
      };
    },
  };

  return writer;
}
