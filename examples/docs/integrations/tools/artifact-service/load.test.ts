// LoadedArtifact: version, bytes, mimeType and ref of the latest or an exact version; undefined when
// absent, never a fallback to latest; identical bytes share one content-addressed ref.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ArtifactService, createArtifactFs } from "@omega/core";
import { main } from "./load.ts";

function tempBase(t: { after: (fn: () => void) => void }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "omega-artifact-service-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

test("load returns the latest or an exact version, and undefined when absent or deleted", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(tempBase(t)), [
    'latest: version 1, text/markdown, "Final"',
    'version 0: text/plain, "Draft"',
    "ref: sha256-f4ed8fa656b7…, 5 bytes",
    "version 7: undefined",
    "missing.md: undefined",
    "after delete: undefined"
  ]);
});

test("the ref is the store's blob: same bytes share it, and bytes are a fresh copy each load", async (t) => {
  const store = createArtifactFs({ root: join(tempBase(t), "artifacts") });
  const artifacts = new ArtifactService(store);
  const scope = { appName: "a", sessionId: "s" };
  await artifacts.save(scope, "a.txt", { type: "text", text: "same" });
  await artifacts.save(scope, "b.bin", new TextEncoder().encode("same"));
  const a = await artifacts.load(scope, "a.txt");
  const b = await artifacts.load(scope, "b.bin");
  assert.equal(a?.ref.sha256, b?.ref.sha256);
  assert.equal(a?.ref.kind, "file");
  assert.equal((await store.list()).length, 1);
  a!.bytes[0] = 0;
  assert.equal(new TextDecoder().decode((await artifacts.load(scope, "a.txt"))?.bytes), "same");
  await assert.rejects(artifacts.load(scope, "a.txt", -1), RangeError);
});
