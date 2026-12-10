// ArtifactFsConfig: root is created at once and holds <2 hex>/<sha256> files; maxContentBytes caps
// writes and reads of one store, 512 MiB when omitted; a blank root or a bad cap throws invalid_config.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ArtifactFsError, createArtifactFs } from "@omega/core";
import { main } from "./store.ts";

function tempBase(t: { after: (fn: () => void) => void }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "omega-artifacts-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

test("the file is named by its hash; the cap refuses big writes and big reads; bad config throws", async (t) => {
  t.mock.method(console, "log", () => {});
  const base = tempBase(t);
  assert.deepEqual(await main(base), [
    "stored at artifacts/44/44721228436d3ed5e5e98936d01b84cc491459ef07e6b4e3aed276814b118125",
    "put 2048 bytes: content_too_large",
    "get 2048 bytes: content_too_large",
    "the default store reads it: 2048 bytes",
    '{"root":" "}: invalid_config',
    '{"root":"<base>","maxContentBytes":0}: invalid_config'
  ]);
});

test("the root directory exists as soon as the store does; a relative root resolves from the cwd", (t) => {
  const base = tempBase(t);
  const root = join(base, "a", "b", "artifacts");
  const store = createArtifactFs({ root });
  assert.equal(existsSync(root), true);
  assert.equal(store.root, root);
  assert.equal(createArtifactFs({ root: "." }).root, process.cwd());
  assert.equal(createArtifactFs({ root: `  ${root}  ` }).root, root, "the root is trimmed");
});

test("reads re-hash: a file changed on disk fails get and shows corrupt in verify", async (t) => {
  const base = tempBase(t);
  const store = createArtifactFs({ root: join(base, "artifacts") });
  const ref = await store.put("original", { kind: "text" });
  writeFileSync(store.location(ref), "tampered");
  await assert.rejects(store.get(ref), (error: ArtifactFsError) => error.code === "integrity_failed");
  assert.equal((await store.verify(ref)).status, "corrupt");
  for (const maxContentBytes of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => createArtifactFs({ root: base, maxContentBytes }), (error: ArtifactFsError) => error.code === "invalid_config");
  }
});

test("write-once: the store has no delete or overwrite, and a file removed from root reads as not_found", async (t) => {
  const base = tempBase(t);
  const store = createArtifactFs({ root: join(base, "artifacts") });
  for (const method of ["delete", "remove", "overwrite", "replace"]) {
    assert.equal(method in store, false, `no ${method} method`);
  }
  const ref = await store.put("kept", { kind: "text" });
  rmSync(store.location(ref));
  await assert.rejects(store.get(ref), (error: ArtifactFsError) => error.code === "not_found");
});
