// What createArtifactRef does with each ArtifactRefInput field, and which one a store reads.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createArtifactRef } from "@omega/core";
import { main } from "./artifact.ts";

test("the store reads by sha256 alone; id, uri and the rest describe the content", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "omega-docs-artifact-ref-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { cited, text, verified, stale, unhashed } = await main(root);
  assert.deepEqual(
    [cited.protocol, cited.id, cited.kind, cited.uri, cited.contentType, cited.sizeBytes, cited.createdAt, cited.metadata],
    ["omega-artifact-ref/v0", "refund-policy.md", "file", "s3://docs/refund-policy.md", "text/markdown", 29, "2026-09-25T09:00:00.000Z", { owner: "billing" }]
  );
  // A reference with your own id and uri still reads the stored bytes, found by their hash.
  assert.equal(text, "Refunds take 5 business days.");
  assert.equal(verified.status, "verified");
  // Another hash: the store reports the content missing.
  assert.equal(stale.status, "missing");
  // No hash: the store cannot look the content up.
  assert.match(String(unhashed), /ref has no sha256: refund-policy\.md/);
});

test("id is required; sizeBytes must be a non-negative finite number; blank text is dropped", () => {
  assert.throws(() => createArtifactRef({ id: "", kind: "file" }), /^Error: id is required\.$/);
  for (const sizeBytes of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => createArtifactRef({ id: "a", kind: "file", sizeBytes }),
      /ArtifactRef sizeBytes must be a non-negative finite number\./
    );
  }
  assert.deepEqual(createArtifactRef({ id: "a", kind: "json", uri: " ", sha256: "" }), {
    protocol: "omega-artifact-ref/v0",
    id: "a",
    kind: "json"
  });
});
