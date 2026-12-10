import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const snapshotPath = join(here, "screen-snapshot.mjs");

function writeAt(fd, position, value) {
  const bytes = Buffer.from(value);
  assert.equal(writeSync(fd, bytes, 0, bytes.length, position), bytes.length);
}

function renderedFrame(lines) {
  return `\x1b[?2026h\x1b[2J\x1b[H${lines.join("\r\n")}\x1b[?2026l`;
}

test("keeps the exact tail screen when a raw capture is compacted", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-screen-compact-"));
  const rawPath = join(root, "screen.raw");
  const logicalSize = 2 * 1024 * 1024;
  const fd = openSync(rawPath, "w+");
  try {
    ftruncateSync(fd, logicalSize);
    writeAt(fd, 0, renderedFrame(["initial screen"]));
    writeAt(fd, logicalSize - 4096, renderedFrame(["SCREEN_COMPACT_FINAL café ✅"]));
  } finally {
    closeSync(fd);
  }

  try {
    const result = spawnSync(process.execPath, [snapshotPath, rawPath], {
      encoding: "utf8",
      env: {
        ...process.env,
        TUI_SIM_CAPTURE_PARSE_MAX_BYTES: String(64 * 1024),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const snapshot = JSON.parse(result.stdout);

    assert.equal(snapshot.captureEvidence.compacted, true);
    assert.equal(snapshot.countsPartial, true);
    assert.deepEqual(snapshot.final.lines, ["SCREEN_COMPACT_FINAL café ✅"]);
    assert.ok(snapshot.repaintCount >= 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
