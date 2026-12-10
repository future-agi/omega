import assert from "node:assert/strict";
import test from "node:test";
import { captureEvidenceReceipt } from "./run-task.mjs";

test("capture receipt binds exact evidence without exposing the blob-store path", () => {
  const receipt = captureEvidenceReceipt({
    blobStorePath: "/private/run/.pty-capture-blobs",
    format: "omega-pty-capture",
    manifestPath: "/run/task.raw",
    rawBytes: 993_166_947,
    rawSha256: "a".repeat(64),
    referencedCompressedBytes: 4_194_304,
    uniqueCompressedBytes: 524_288,
    segmentCount: 119,
    uniqueBlobCount: 17,
  });

  assert.deepEqual(receipt, {
    format: "omega-pty-capture",
    manifest: "/run/task.raw",
    exactBytes: 993_166_947,
    sha256: "a".repeat(64),
    segmentCount: 119,
    referencedCompressedBytes: 4_194_304,
    uniqueCompressedBytes: 524_288,
    uniqueBlobCount: 17,
  });
  assert.equal(JSON.stringify(receipt).includes(".pty-capture-blobs"), false);
});
