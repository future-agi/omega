import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import {
  actionDataDigest,
  createPtyActionRecorder,
  parsePtyActionLog,
  verifyPtyActionReceipt,
} from "./pty-action-log.mjs";

test("hash-chained PTY action receipts bind every input to finalized raw capture evidence", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-pty-actions-"));
  const path = resolve(root, "session.raw.actions.jsonl");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const recorder = createPtyActionRecorder(path);
  recorder.append({ type: "process_spawn", at: "2026-01-01T00:00:00.000Z", rawByteOffset: 0 });
  recorder.append({
    type: "pty_input",
    at: "2026-01-01T00:00:01.000Z",
    rawByteOffset: 17,
    dataBase64: Buffer.from("hello").toString("base64"),
  });
  const capture = { rawBytes: 123, rawSha256: "a".repeat(64), segmentCount: 2 };
  const receipt = recorder.finalize(capture);
  const rawEvidence = { sizeBytes: capture.rawBytes, sha256: capture.rawSha256 };

  assert.equal(receipt.ok, true);
  assert.equal(verifyPtyActionReceipt(path, receipt, rawEvidence).ok, true);
  assert.deepEqual(actionDataDigest("hello"), {
    byteLength: 5,
    sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
  });

  const events = readFileSync(path, "utf8").trim().split("\n").map(JSON.parse);
  events[1].dataBase64 = Buffer.from("tampered").toString("base64");
  writeFileSync(path, `${events.map(JSON.stringify).join("\n")}\n`);
  const parsed = parsePtyActionLog(readFileSync(path, "utf8"));
  assert.equal(parsed.ok, false);
  assert.match(parsed.errors.join("\n"), /event hash mismatch/u);
  assert.equal(verifyPtyActionReceipt(path, receipt, rawEvidence).ok, false);
});

test("action receipt verification rejects a different raw capture", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-pty-actions-binding-"));
  const path = resolve(root, "session.raw.actions.jsonl");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const recorder = createPtyActionRecorder(path);
  recorder.append({ type: "process_spawn" });
  recorder.append({ type: "pty_input", dataBase64: "DQ==" });
  const receipt = recorder.finalize({ rawBytes: 10, rawSha256: "a".repeat(64), segmentCount: 1 });

  const verification = verifyPtyActionReceipt(path, receipt, {
    sizeBytes: 11,
    sha256: "b".repeat(64),
  });
  assert.equal(verification.ok, false);
  assert.equal(verification.captureBound, false);
});

test("every durable action is bound to the recorder campaign", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-pty-actions-campaign-"));
  const path = resolve(root, "session.raw.actions.jsonl");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const campaignId = "123e4567-e89b-42d3-a456-426614174000";
  const recorder = createPtyActionRecorder(path, { campaignId });
  recorder.append({ type: "process_spawn" });
  recorder.append({ type: "pty_input", dataBase64: "DQ==" });
  const receipt = recorder.finalize({ rawBytes: 10, rawSha256: "a".repeat(64), segmentCount: 1 });
  const rawEvidence = { sizeBytes: 10, sha256: "a".repeat(64) };

  const verified = verifyPtyActionReceipt(path, receipt, rawEvidence);
  assert.equal(verified.ok, true);
  assert.equal(verified.campaignId, campaignId);
  assert.equal(verified.campaignBound, true);
  const events = readFileSync(path, "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(events.every((event) => event.campaignId === campaignId));

  const forgedReceipt = { ...receipt, campaignId: "223e4567-e89b-42d3-a456-426614174000" };
  assert.equal(verifyPtyActionReceipt(path, forgedReceipt, rawEvidence).ok, false);
});
