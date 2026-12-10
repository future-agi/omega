// ArtifactPutOptions: kind, mediaType, label and metadata shape the returned ref only; the store keeps
// one file per content hash, whatever the options.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createArtifactFs, type ArtifactPutOptions } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { main as output } from "./put-output.ts";
import { main } from "./put.ts";
import { REPORT, WRITE_REPORT } from "./replies.ts";

function tempBase(t: { after: (fn: () => void) => void }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "omega-artifact-put-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

test("the toolkit writes report.md; put labels the ref; the same bytes are one stored file", async (t) => {
  const base = tempBase(t);
  const { result } = await withReplay({ exchanges: WRITE_REPORT }, () => main(base, join(base, "artifacts")));
  const { run, ref, again, stored } = result;

  assert.equal(run.toolResults[0]?.ok, true);
  assert.equal(ref.kind, "file");
  assert.equal(ref.contentType, "text/markdown");
  assert.deepEqual(ref.metadata, { runId: run.id, agent: "Reporter", label: "Weekly report" });
  assert.equal(ref.sizeBytes, Buffer.byteLength(REPORT));
  assert.match(ref.id, /^sha256-[0-9a-f]{64}$/);

  assert.equal(again.id, ref.id, "same bytes, same id");
  assert.equal(again.kind, "text");
  assert.equal("contentType" in again, false);
  assert.equal("metadata" in again, false);
  assert.equal(stored.length, 1, "one file on disk for both puts");
});

test("the output script prints both refs and one stored file", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines } = await output();
  assert.deepEqual(lines, [
    "ref: sha256-e1804fcad534…, 31 bytes, kind file",
    '  contentType text/markdown, metadata {"runId":"<run id>","agent":"Reporter","label":"Weekly report"}',
    "again: sha256-e1804fcad534…, 31 bytes, kind text",
    "  contentType none, metadata none",
    "same id: true; files in the store: 1"
  ]);
});

test("label wins over metadata.label; a blank label or mediaType is dropped; the store does not keep either", async (t) => {
  const base = tempBase(t);
  const store = createArtifactFs({ root: join(base, "artifacts") });
  const labelled = await store.put("x", { kind: "custom", label: "chosen", metadata: { label: "overridden", n: 1 } });
  assert.deepEqual(labelled.metadata, { label: "chosen", n: 1 });
  const blank = await store.put("x", { kind: "custom", label: "  ", mediaType: " " });
  assert.equal("metadata" in blank, false);
  assert.equal("contentType" in blank, false);
  assert.deepEqual(Object.keys((await store.list())[0]!).sort(), ["path", "sha256", "sizeBytes"]);
  assert.equal(await store.getText(blank), "x", "any ref with the right sha256 reads the bytes back");
  const padded = await store.put("x", { kind: "text", mediaType: " text/plain " });
  assert.equal(padded.contentType, "text/plain", "mediaType is trimmed");
});

test("kind is not checked: any string is stored on the ref as given", async (t) => {
  const base = tempBase(t);
  const store = createArtifactFs({ root: join(base, "artifacts") });
  const ref = await store.put("x", { kind: "report" as ArtifactPutOptions["kind"] });
  assert.equal(ref.kind, "report");
});
