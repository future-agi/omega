import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { generateEvidenceManifest } from "./evidence-manifest.mjs";
import {
  iterateExactPtyCapture,
  readPtyCapture,
} from "./pty-capture-parser.mjs";
import {
  PTY_CAPTURE_FORMAT,
  createPtyCaptureWriter,
  ptyCaptureOpenManifestPath,
} from "./pty-capture-writer.mjs";

function temporaryCapture(t) {
  const directory = mkdtempSync(join(tmpdir(), "pty-capture-writer-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  return {
    blobStorePath: join(directory, ".pty-capture-blobs"),
    directory,
    rawPath: join(directory, "capture.raw"),
  };
}

function exactBytes(path, options) {
  return Buffer.concat([...iterateExactPtyCapture(path, options)]);
}

function walkFiles(path, files = []) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) walkFiles(child, files);
    else if (entry.isFile()) files.push(child);
  }
  return files;
}

test("checkpoints durably publish only new bytes and retain a bounded live tail", async (t) => {
  const { blobStorePath, rawPath } = temporaryCapture(t);
  const writer = createPtyCaptureWriter(rawPath, {
    blobStorePath,
    compatibilityRawBytes: 2 * 1024 * 1024,
    liveTailBytes: 2 * 1024 * 1024,
    segmentRawBytes: 2 * 1024 * 1024,
    textDiagnosticBytes: 2 * 1024 * 1024,
  });
  const largePrefix = Buffer.alloc(1024 * 1024, 0x61);
  const suffix = Buffer.from([0x00, 0x62, 0xff, 0x63]);

  writer.append(largePrefix);
  assert.deepEqual(writer.checkpoint(), {
    bytesWritten: largePrefix.length,
    totalBytesWritten: largePrefix.length,
  });
  assert.deepEqual(readFileSync(rawPath), largePrefix);
  assert.deepEqual(exactBytes(rawPath), largePrefix);

  writer.append(suffix);
  assert.deepEqual(readFileSync(rawPath), largePrefix);
  assert.deepEqual(exactBytes(rawPath), largePrefix, "uncheckpointed bytes are not claimed as durable");
  assert.deepEqual(writer.checkpoint(), {
    bytesWritten: suffix.length,
    totalBytesWritten: largePrefix.length + suffix.length,
  });
  const expected = Buffer.concat([largePrefix, suffix]);
  assert.deepEqual(readFileSync(rawPath), expected);
  assert.deepEqual(exactBytes(rawPath), expected);

  assert.deepEqual(writer.checkpoint(), {
    bytesWritten: 0,
    totalBytesWritten: expected.length,
  });
  assert.equal(writer.stats().rawWriteCalls, 2);

  const finalized = await writer.finalize();
  assert.equal(finalized.rawSha256, createHash("sha256").update(expected).digest("hex"));
  assert.deepEqual(exactBytes(rawPath), expected);
  assert.deepEqual(readFileSync(rawPath), expected, "small finalized captures retain legacy raw bytes");
  assert.equal(
    JSON.parse(readFileSync(ptyCaptureOpenManifestPath(rawPath), "utf8")).format,
    PTY_CAPTURE_FORMAT,
  );
});

test("finalization atomically publishes stripped text and an exact locator manifest", async (t) => {
  const { blobStorePath, directory, rawPath } = temporaryCapture(t);
  const textPath = `${rawPath}.txt`;
  writeFileSync(textPath, "prior complete capture");
  const writer = createPtyCaptureWriter(rawPath, {
    blobStorePath,
    compatibilityRawBytes: 0,
    segmentRawBytes: 16,
    textReadHighWaterMark: 2,
  });
  const chunks = [
    "plain\r\n",
    "\x1b[",
    "31mred",
    "\x1b]0;win",
    "dow\x07",
    "|\x1b",
    "(Bdone",
    "\ud83d",
    "\ude80\n",
    "\x1bPdiscard",
    "\x1b\\after",
  ];

  writer.append(chunks[0]);
  writer.append(chunks[1]);
  writer.checkpoint();
  for (const chunk of chunks.slice(2)) writer.append(chunk);

  const finalized = writer.finalize();
  assert.strictEqual(writer.finalize(), finalized);
  assert.equal(readFileSync(textPath, "utf8"), "prior complete capture");
  const result = await finalized;

  const expected = Buffer.from(chunks.join(""), "utf8");
  assert.deepEqual(exactBytes(rawPath), expected);
  assert.equal(readFileSync(textPath, "utf8"), "plain\nred|done\ud83d\ude80\nafter");
  const manifest = JSON.parse(readFileSync(rawPath, "utf8"));
  assert.equal(manifest.state, "complete");
  assert.equal(manifest.totalRawBytes, expected.length);
  assert.equal(manifest.rawSha256, result.rawSha256);
  assert.ok(manifest.segments.every((segment) => segment.encoding === "gzip"));
  assert.deepEqual(
    readdirSync(directory).sort(),
    [".pty-capture-blobs", "capture.raw", "capture.raw.capture", "capture.raw.txt"],
  );
});

test("hundreds of MiB of redraws remain exact with small physical storage", { timeout: 60_000 }, async (t) => {
  const { blobStorePath, directory, rawPath } = temporaryCapture(t);
  const segmentRawBytes = 4 * 1024 * 1024;
  const appendBytes = 64 * 1024;
  const appendCount = 3200;
  const logicalBytes = appendBytes * appendCount;
  const redraw = Buffer.from("\x1b[?2026h\r\x1b[2K⠋ Omega Expand · x6 (41s)\x1b[?2026l");
  const chunk = Buffer.alloc(appendBytes, redraw);
  const expectedHash = createHash("sha256");
  const writer = createPtyCaptureWriter(rawPath, {
    blobStorePath,
    liveTailBytes: 32 * 1024,
    segmentRawBytes,
    textDiagnosticBytes: 32 * 1024,
  });

  for (let index = 0; index < appendCount; index++) {
    writer.append(chunk);
    expectedHash.update(chunk);
  }
  const finalized = await writer.finalize();
  assert.equal(finalized.rawBytes, logicalBytes);
  assert.equal(finalized.rawSha256, expectedHash.digest("hex"));
  assert.equal(finalized.uniqueBlobCount, 1, "identical compressed segments are content-deduplicated");

  const replayHash = createHash("sha256");
  let replayBytes = 0;
  for (const bytes of iterateExactPtyCapture(rawPath)) {
    replayHash.update(bytes);
    replayBytes += bytes.length;
  }
  assert.equal(replayBytes, logicalBytes);
  assert.equal(replayHash.digest("hex"), finalized.rawSha256);

  const physicalBytes = walkFiles(directory)
    .reduce((total, path) => total + statSync(path).size, 0);
  assert.ok(physicalBytes < 512 * 1024, `${physicalBytes} physical bytes retained for ${logicalBytes} raw bytes`);
  assert.ok(statSync(`${rawPath}.txt`).size <= 32 * 1024);
  assert.ok(statSync(join(`${rawPath}.capture`, "tail.screen.raw")).size <= 32 * 1024);
});

test("a checkpoint survives process exit without finalize", (t) => {
  const { blobStorePath, rawPath } = temporaryCapture(t);
  const writerUrl = new URL("./pty-capture-writer.mjs", import.meta.url).href;
  const script = [
    `import { createPtyCaptureWriter } from ${JSON.stringify(writerUrl)};`,
    "const writer = createPtyCaptureWriter(process.argv[1], {",
    "  blobStorePath: process.argv[2], segmentRawBytes: 32, liveTailBytes: 64, textDiagnosticBytes: 64,",
    "});",
    "writer.append(Buffer.from([0, 1, 2, 255]));",
    "writer.append(' crash-safe café');",
    "writer.checkpoint();",
    "process.exit(0);",
  ].join("\n");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, rawPath, blobStorePath], {
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);

  const expected = Buffer.concat([Buffer.from([0, 1, 2, 255]), Buffer.from(" crash-safe café")]);
  assert.deepEqual(exactBytes(rawPath), expected);
  const manifest = JSON.parse(readFileSync(ptyCaptureOpenManifestPath(rawPath), "utf8"));
  assert.equal(manifest.state, "open");
  assert.equal(manifest.totalRawBytes, expected.length);
  assert.equal(readPtyCapture(rawPath).evidence.exactCapture.state, "open");
});

test("interrupted text finalization leaves every exact byte recoverable", async (t) => {
  const { blobStorePath, directory, rawPath } = temporaryCapture(t);
  const writer = createPtyCaptureWriter(rawPath, {
    blobStorePath,
    liveTailBytes: 64,
    segmentRawBytes: 16,
    textDiagnosticBytes: 64,
    textPath: directory,
  });
  writer.append("checkpointed-");
  writer.checkpoint();
  writer.append("final-bytes");

  await assert.rejects(writer.finalize(), /directory|EISDIR|ENOTEMPTY|rename/iu);
  assert.equal(writer.stats().state, "finalizing");
  assert.equal(
    JSON.parse(readFileSync(ptyCaptureOpenManifestPath(rawPath), "utf8")).state,
    "finalizing",
  );
  assert.deepEqual(exactBytes(rawPath), Buffer.from("checkpointed-final-bytes"));
  assert.equal(readPtyCapture(rawPath).evidence.exactCapture.state, "finalizing");
});

test("private and public locator copies share one verified content-addressed blob", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pty-capture-dedup-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const blobStorePath = join(root, ".pty-capture-blobs");
  const privateRaw = join(root, ".private", "task", "capture", "session.raw");
  const publicRaw = join(root, "webarena-64.raw");
  mkdirSync(dirname(privateRaw), { recursive: true });
  const segment = Buffer.alloc(64 * 1024, "repeated redraw\r\x1b[2K");
  const writer = createPtyCaptureWriter(privateRaw, {
    blobStorePath,
    compatibilityRawBytes: 0,
    segmentRawBytes: segment.length,
  });
  writer.append(segment);
  writer.append(segment);
  await writer.finalize();

  copyFileSync(privateRaw, publicRaw);
  copyFileSync(`${privateRaw}.txt`, `${publicRaw}.txt`);
  const privateManifest = JSON.parse(readFileSync(privateRaw, "utf8"));
  const publicManifest = JSON.parse(readFileSync(publicRaw, "utf8"));
  assert.deepEqual(publicManifest.segments, privateManifest.segments);
  assert.equal(privateManifest.store.absolutePath, undefined);
  assert.equal(walkFiles(blobStorePath).length, 1);
  assert.deepEqual(exactBytes(publicRaw), Buffer.concat([segment, segment]));
  assert.deepEqual(exactBytes(privateRaw), exactBytes(publicRaw));
  assert.equal(readPtyCapture(`${publicRaw}.txt`).evidence.authoritativePath, publicRaw);

  const evidence = await generateEvidenceManifest({ runsDir: root });
  assert.ok(evidence.entries.some((entry) => (
    entry.kind === "raw" && entry.path.startsWith(".pty-capture-blobs/")
  )));
  assert.ok(evidence.entries.some((entry) => entry.path === "webarena-64.raw"));
  assert.equal(evidence.entries.some((entry) => entry.path.startsWith(".private/")), false);
});

test("benchmark captures infer the public run blob store and disable legacy duplication", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pty-capture-benchmark-store-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const privateRaw = join(root, ".private", "task", "capture", "session.raw");
  mkdirSync(dirname(privateRaw), { recursive: true });
  const writerUrl = new URL("./pty-capture-writer.mjs", import.meta.url).href;
  const script = [
    `import { createPtyCaptureWriter } from ${JSON.stringify(writerUrl)};`,
    "const writer = createPtyCaptureWriter(process.argv[1]);",
    "writer.append('small benchmark capture');",
    "await writer.finalize();",
  ].join("\n");
  const env = { ...process.env, TUI_SIM_BENCHMARK_ACCEPTANCE: "1" };
  delete env.TUI_SIM_CAPTURE_BLOB_STORE;
  delete env.TUI_SIM_CAPTURE_COMPATIBILITY_RAW_BYTES;
  delete env.TUI_SIM_RUN_DIR;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, privateRaw], {
    encoding: "utf8",
    env,
  });
  assert.equal(child.status, 0, child.stderr);

  const manifest = JSON.parse(readFileSync(privateRaw, "utf8"));
  assert.equal(manifest.format, PTY_CAPTURE_FORMAT);
  assert.deepEqual(manifest.store, { directory: ".pty-capture-blobs" });
  assert.equal(walkFiles(join(root, ".pty-capture-blobs")).length, 1);
  assert.deepEqual(exactBytes(privateRaw), Buffer.from("small benchmark capture"));
});
