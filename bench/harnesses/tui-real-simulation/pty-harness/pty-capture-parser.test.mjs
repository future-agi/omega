import assert from "node:assert/strict";
import {
  closeSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  PtyCaptureIntegrityError,
  createExactPtyCaptureReadStream,
  inspectExactPtyCapture,
  iterateExactPtyCapture,
  readPtyCapture,
  visitRenderedFrames,
} from "./pty-capture-parser.mjs";
import { createPtyCaptureWriter } from "./pty-capture-writer.mjs";

function writeAt(fd, position, value) {
  const bytes = Buffer.from(value);
  assert.equal(writeSync(fd, bytes, 0, bytes.length, position), bytes.length);
}

test("keeps normal captures complete and behaviorally unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-pty-parser-normal-"));
  try {
    const path = join(root, "capture.raw.txt");
    const text = [
      "▌ you",
      "  Check UTF-8: café.",
      "",
      "▌ omega",
      "  Complete ✅",
    ].join("\n");
    writeFileSync(path, text);

    const capture = readPtyCapture(path);
    assert.equal(capture.input, text);
    assert.equal(capture.source, text);
    assert.equal(capture.evidence.compacted, false);
    assert.equal(capture.evidence.input.originalBytes, Buffer.byteLength(text));
    assert.equal(capture.evidence.input.omittedBytes, 0);
    assert.equal(capture.inputSegments.length, 1);
    assert.equal(capture.inputSegments[0].text, text);

    const frames = [];
    visitRenderedFrames(capture.sourceSegments, { cols: 100, rows: 40 }, (frame) => frames.push(frame));
    assert.deepEqual(frames.map((frame) => frame.lines), [[
      "▌ you",
      "  Check UTF-8: café.",
      "",
      "▌ omega",
      "  Complete ✅",
    ]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bounded compaction preserves UTF-8 and exact semantic byte ranges", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-pty-parser-compact-"));
  const path = join(root, "capture.raw");
  const size = 512 * 1024;
  const scanChunkBytes = 4 * 1024;
  const fd = openSync(path, "w+");
  try {
    ftruncateSync(fd, size);
    writeAt(fd, 0, "▌ you\n  COMPACT_PROMPT café\n");

    const tool = Buffer.from("\n✓ Shell npm test café 🚀 · exit 0\n");
    const rocketOffset = tool.indexOf(Buffer.from("🚀"));
    const toolPosition = (256 * 1024) - 2 - rocketOffset;
    assert.equal(writeSync(fd, tool, 0, tool.length, toolPosition), tool.length);

    writeAt(fd, 352 * 1024, "\nMessage failed: provider rejected résumé token\n");
    writeAt(fd, size - 256, "\n▌ omega\n  COMPACT_FINAL naïve ✅\n");
  } finally {
    closeSync(fd);
  }

  try {
    const capture = readPtyCapture(path, { maxBytes: 64 * 1024, scanChunkBytes });
    const retained = capture.sourceSegments.map((segment) => segment.text).join("\n");
    const reasons = capture.evidence.source.segments.flatMap((segment) => segment.reasons);

    assert.equal(capture.evidence.compacted, true);
    assert.equal(capture.evidence.source.originalBytes, size);
    assert.ok(capture.evidence.source.retainedBytes <= (64 * 1024) + 6);
    assert.equal(
      capture.evidence.source.retainedBytes + capture.evidence.source.omittedBytes,
      size,
    );
    assert.match(retained, /COMPACT_PROMPT café/);
    assert.match(retained, /npm test café 🚀/);
    assert.match(retained, /provider rejected résumé token/);
    assert.match(retained, /COMPACT_FINAL naïve ✅/);
    assert.doesNotMatch(retained, /�/u);
    assert.ok(reasons.some((reason) => reason.includes("tool-action")));
    assert.ok(reasons.some((reason) => reason.includes("provider-error")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("transparently parses completed locator captures through .raw and .raw.txt", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "omega-pty-parser-manifest-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "capture.raw");
  const text = [
    "▌ you",
    "  Run the exact check café.",
    "\x1b[?2026h\x1b[2J\x1b[H",
    "▌ omega",
    "  ✓ Shell npm test 🚀 · exit 0",
    "\x1b[?2026l",
  ].join("\n");
  const writer = createPtyCaptureWriter(path, {
    blobStorePath: join(root, ".pty-capture-blobs"),
    compatibilityRawBytes: 0,
    liveTailBytes: 64,
    segmentRawBytes: 32,
    textDiagnosticBytes: 64,
  });
  writer.append(text);
  await writer.finalize();
  const manifest = JSON.parse(readFileSync(path, "utf8"));

  const fromRaw = readPtyCapture(path);
  const fromText = readPtyCapture(`${path}.txt`);
  assert.equal(fromRaw.source, text);
  assert.equal(fromRaw.evidence.exactCapture.state, "complete");
  assert.equal(fromRaw.evidence.exactCapture.rawSha256, manifest.rawSha256);
  assert.equal(fromText.usedRawSibling, true);
  assert.equal(fromText.source, text);
  assert.equal(fromText.evidence.input.compacted, true);
  assert.equal(fromText.evidence.input.omittedBytes + fromText.evidence.input.retainedBytes,
    fromText.evidence.input.originalBytes);
  assert.deepEqual(Buffer.concat([...iterateExactPtyCapture(`${path}.txt`)]), Buffer.from(text));
  assert.deepEqual(inspectExactPtyCapture(path), {
    format: "omega-pty-capture",
    version: 1,
    state: "complete",
    exact: true,
    compressed: true,
    authorityPath: path,
    rawBytes: Buffer.byteLength(text),
    rawSha256: manifest.rawSha256,
    segmentCount: manifest.segments.length,
    referencedCompressedBytes: manifest.segments
      .reduce((total, segment) => total + segment.storedBytes, 0),
    uniqueCompressedBytes: [...new Map(manifest.segments
      .map((segment) => [segment.blob, segment.storedBytes])).values()]
      .reduce((total, bytes) => total + bytes, 0),
    uniqueBlobCount: new Set(manifest.segments.map((segment) => segment.blob)).size,
  });
  const streamed = [];
  for await (const bytes of createExactPtyCaptureReadStream(path, { chunkBytes: 7 })) {
    streamed.push(bytes);
  }
  assert.deepEqual(Buffer.concat(streamed), Buffer.from(text));
});

test("detects compressed-segment checksum corruption", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "omega-pty-parser-corrupt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "capture.raw");
  const store = join(root, ".pty-capture-blobs");
  const writer = createPtyCaptureWriter(path, {
    blobStorePath: store,
    compatibilityRawBytes: 0,
    segmentRawBytes: 32,
  });
  writer.append("exact bytes that must fail closed after corruption\n".repeat(4));
  await writer.finalize();

  const manifest = JSON.parse(readFileSync(path, "utf8"));
  const blobPath = join(store, ...manifest.segments[0].blob.split("/"));
  const corrupt = readFileSync(blobPath);
  corrupt[Math.floor(corrupt.length / 2)] ^= 0xff;
  writeFileSync(blobPath, corrupt);

  assert.throws(
    () => readPtyCapture(path),
    (error) => error instanceof PtyCaptureIntegrityError &&
      error.code === "ERR_PTY_CAPTURE_INTEGRITY" &&
      /checksum mismatch/u.test(error.message),
  );
  assert.throws(
    () => Buffer.concat([...iterateExactPtyCapture(path)]),
    (error) => error instanceof PtyCaptureIntegrityError && /checksum mismatch/u.test(error.message),
  );
  assert.throws(
    () => inspectExactPtyCapture(path),
    (error) => error instanceof PtyCaptureIntegrityError && /checksum mismatch/u.test(error.message),
  );
});

// ── Tool-result cards are structurally distinguishable from the agent's own output ──────────────
test("marks tool-result card content and leaves everything else alone", async () => {
  const { toolResultCardMask, linesOutsideToolResultCards } = await import("./pty-capture-parser.mjs");
  const lines = [
    "▌ omega",
    "  ╭──────────────────────────────────────────╮",
    "  │ ✗ Shell · python3 -c import numpy  (1.3s) │",
    "  │                                          │",
    "  │   \"stderr\": \"Traceback (most recent…\"    │",
    "  ╰──────────────────────────────────────────╯",
    "  The turn couldn't complete. [TUI-TURN-001] Something broke.",
  ];

  assert.deepEqual(toolResultCardMask(lines), [false, true, true, true, true, true, false]);
  assert.deepEqual(linesOutsideToolResultCards(lines), [lines[0], lines[6]]);
});

test("a box that is not a tool card is never masked", async () => {
  const { toolResultCardMask } = await import("./pty-capture-parser.mjs");
  const lines = [
    "╭──────────────────────────────────────────╮",
    "│ ◇ how this ran                           │",
    "│ done                                     │",
    "╰──────────────────────────────────────────╯",
  ];

  assert.deepEqual(toolResultCardMask(lines), [false, false, false, false]);
});

test("an unterminated tool card masks nothing, so a truncated frame cannot hide a failure", async () => {
  const { toolResultCardMask } = await import("./pty-capture-parser.mjs");
  const lines = [
    "  ╭──────────────────────────────────────────╮",
    "  │ ✗ Shell · python3 -c import numpy  (1.3s) │",
    "  │   \"stderr\": \"Traceback (most recent…\"    │",
  ];

  assert.deepEqual(toolResultCardMask(lines), [false, false, false]);
});
