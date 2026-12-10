import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { createPtyCaptureWriter } from "./pty-capture-writer.mjs";
import { renderExactPtyCaptureWithXterm, XTERM_SCREEN_PROTOCOL } from "./xterm-screen.mjs";

function fixture(t, name) {
  const root = mkdtempSync(resolve(tmpdir(), `omega-xterm-${name}-`));
  const rawPath = resolve(root, "session.raw");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, rawPath };
}

async function finalizedCapture(t, name, chunks) {
  const value = fixture(t, name);
  const writer = createPtyCaptureWriter(value.rawPath, {
    segmentRawBytes: 31,
    compatibilityRawBytes: 0,
    liveTailBytes: 128,
    textDiagnosticBytes: 256,
  });
  for (const chunk of chunks) writer.append(chunk);
  await writer.finalize();
  return value.rawPath;
}

test("xterm renders exact segmented PTY bytes with Unicode cells and stale-cell clearing", async (t) => {
  const rawPath = await finalizedCapture(t, "unicode", [
    "\u001b[2J\u001b[H\u001b[31m界e\u0301",
    "😀\u001b[0m\r\nstale text",
    "\r\u001b[2Kshort",
  ]);

  const screen = await renderExactPtyCaptureWithXterm(rawPath, { columns: 20, rows: 6 });
  const visible = screen.viewport.map((row) => row.text).join("\n");

  assert.equal(screen.protocol, XTERM_SCREEN_PROTOCOL);
  assert.equal(screen.ok, true);
  assert.equal(screen.capture.exact, true);
  assert.match(screen.viewportSha256, /^[a-f0-9]{64}$/u);
  assert.match(screen.content.sha256, /^[a-f0-9]{64}$/u);
  assert.ok(screen.capture.segmentCount > 1);
  assert.match(visible, /界é😀/u);
  assert.match(visible, /short/u);
  assert.doesNotMatch(visible, /stale text/u);
  assert.ok(screen.styles.wideCells >= 2);
  assert.ok(screen.styles.combinedCells >= 1);
  assert.equal(screen.cursorCell.foregroundDefault, true);
  assert.equal(screen.cursorCell.backgroundDefault, true);
  assert.equal(screen.cursorCell.bold, false);
  assert.deepEqual(screen.health, {
    normalBufferRestored: true,
    cursorInBounds: true,
    exactCaptureFinalized: true,
  });
});

test("xterm proves alternate-screen restoration and rejects an unrestored alternate buffer", async (t) => {
  const restoredPath = await finalizedCapture(t, "alt-restored", [
    "normal screen",
    "\u001b[?1049h\u001b[2J\u001b[Halternate screen",
    "\u001b[?1049l",
  ]);
  const restored = await renderExactPtyCaptureWithXterm(restoredPath, { columns: 30, rows: 5 });
  const restoredVisible = restored.viewport.map((row) => row.text).join("\n");
  assert.equal(restored.activeBuffer, "normal");
  assert.equal(restored.health.normalBufferRestored, true);
  assert.equal(restored.ok, true);
  assert.match(restoredVisible, /normal screen/u);
  assert.doesNotMatch(restoredVisible, /alternate screen/u);

  const leakedPath = await finalizedCapture(t, "alt-leaked", [
    "normal screen\u001b[?1049h\u001b[2J\u001b[Halternate screen",
  ]);
  const leaked = await renderExactPtyCaptureWithXterm(leakedPath, { columns: 30, rows: 5 });
  assert.equal(leaked.activeBuffer, "alternate");
  assert.equal(leaked.health.normalBufferRestored, false);
  assert.equal(leaked.ok, false);
});

test("xterm refuses an open capture instead of treating a live tail as authoritative", async (t) => {
  const value = fixture(t, "open");
  const writer = createPtyCaptureWriter(value.rawPath, {
    segmentRawBytes: 32,
    compatibilityRawBytes: 0,
  });
  writer.append("still running");
  writer.checkpoint();

  await assert.rejects(
    renderExactPtyCaptureWithXterm(value.rawPath, { columns: 20, rows: 5 }),
    /not finalized/u,
  );
  await writer.finalize();
});
