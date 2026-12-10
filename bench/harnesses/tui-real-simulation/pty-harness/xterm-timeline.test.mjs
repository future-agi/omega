import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import test from "node:test";
import { buildPtyActionEvent } from "./pty-action-log.mjs";
import {
  reconstructXtermTimelineFrame,
  renderExactPtyTimelineWithXterm,
  verifyXtermTimelineArtifact,
  writeXtermTimelineArtifact,
} from "./xterm-timeline.mjs";

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function actionLog(events) {
  let previousHash = "";
  return `${events.map((event, index) => {
    const built = buildPtyActionEvent(event, index + 1, previousHash);
    previousHash = built.eventHash;
    return JSON.stringify(built);
  }).join("\n")}\n`;
}

test("xterm timeline reconstructs every action-bound visible checkpoint without storing input bytes", async () => {
  const root = mkdtempSync(join(tmpdir(), "omega-xterm-timeline-"));
  try {
    const rawPath = join(root, "screen.raw");
    const actionPath = join(root, "actions.jsonl");
    const artifactPath = join(root, "timeline.json.gz");
    const first = Buffer.from("\u001b[2J\u001b[Hphase one", "utf8");
    const second = Buffer.from("\r\u001b[2Kphase two", "utf8");
    const raw = Buffer.concat([first, second]);
    writeFileSync(rawPath, raw);
    writeFileSync(actionPath, actionLog([
      { type: "process_spawn", at: "2026-01-01T00:00:00.000Z", rawByteOffset: 0 },
      {
        type: "pty_input",
        at: "2026-01-01T00:00:01.000Z",
        rawByteOffset: first.length,
        dataBase64: Buffer.from("secret prompt", "utf8").toString("base64"),
        byteLength: 13,
      },
      { type: "capture_checkpoint", at: "2026-01-01T00:00:02.000Z", rawByteOffset: raw.length },
      {
        type: "capture_finalized",
        at: "2026-01-01T00:00:03.000Z",
        capture: { rawBytes: raw.length, rawSha256: sha256(raw), segmentCount: 1 },
      },
    ]));

    const timeline = await renderExactPtyTimelineWithXterm(rawPath, actionPath, { columns: 24, rows: 4 });
    assert.equal(timeline.ok, true);
    assert.deepEqual(timeline.frames.map((frame) => frame.rawByteOffset), [0, first.length, raw.length]);
    const middle = reconstructXtermTimelineFrame(timeline, 1);
    const final = reconstructXtermTimelineFrame(timeline, 2);
    assert.equal(middle.viewport[0].text, "phase one");
    assert.equal(final.viewport[0].text, "phase two");
    assert.equal(JSON.stringify(timeline).includes("secret prompt"), false);
    assert.equal(JSON.stringify(timeline).includes(Buffer.from("secret prompt").toString("base64")), false);

    const receipt = writeXtermTimelineArtifact(artifactPath, timeline);
    assert.equal(receipt.ok, true);
    assert.equal(receipt.frameCount, 3);
    const stored = JSON.parse(gunzipSync(readFileSync(artifactPath)).toString("utf8"));
    assert.equal(stored.frameHeadHash, timeline.frameHeadHash);
    const verified = verifyXtermTimelineArtifact(
      artifactPath,
      receipt,
      { sizeBytes: raw.length, sha256: sha256(raw) },
      { headHash: timeline.actions.headHash, sha256: timeline.actions.sha256 },
    );
    assert.equal(verified.ok, true);

    const tampered = Buffer.from(readFileSync(artifactPath));
    tampered[tampered.length - 1] ^= 1;
    writeFileSync(artifactPath, tampered);
    assert.equal(verifyXtermTimelineArtifact(
      artifactPath,
      receipt,
      { sizeBytes: raw.length, sha256: sha256(raw) },
      { headHash: timeline.actions.headHash, sha256: timeline.actions.sha256 },
    ).ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("xterm timeline rejects an action journal bound to different raw bytes", async () => {
  const root = mkdtempSync(join(tmpdir(), "omega-xterm-timeline-binding-"));
  try {
    const rawPath = join(root, "screen.raw");
    const actionPath = join(root, "actions.jsonl");
    const raw = Buffer.from("real screen", "utf8");
    writeFileSync(rawPath, raw);
    writeFileSync(actionPath, actionLog([
      { type: "process_spawn", at: "2026-01-01T00:00:00.000Z", rawByteOffset: 0 },
      { type: "pty_input", at: "2026-01-01T00:00:01.000Z", rawByteOffset: 0, dataBase64: "eA==", byteLength: 1 },
      {
        type: "capture_finalized",
        at: "2026-01-01T00:00:02.000Z",
        capture: { rawBytes: raw.length, rawSha256: sha256("different screen"), segmentCount: 1 },
      },
    ]));

    await assert.rejects(
      renderExactPtyTimelineWithXterm(rawPath, actionPath),
      /not bound to the exact capture/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
