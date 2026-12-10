// ArtifactServiceOptions.catalog: "auto" writes .artifact-catalog.json under an absolute local root
// and new instances reuse it; "memory" never touches disk; a store without such a root uses memory.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ArtifactService, createArtifactFs } from "@omega/core";
import { main } from "./catalog.ts";

function tempBase(t: { after: (fn: () => void) => void }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "omega-artifact-service-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

test("auto persists the catalog for new instances; memory is per instance; other values throw", async (t) => {
  t.mock.method(console, "log", () => {});
  const base = tempBase(t);
  assert.deepEqual(await main(base), [
    'auto, new instance: ["summary.md"]',
    "memory, new instance: []",
    'catalog "disk": Invalid artifact catalog mode.'
  ]);
  assert.equal(existsSync(join(base, "artifacts", ".artifact-catalog.json")), true);
});

test("memory writes no catalog file, and a store without an absolute root keeps the catalog in memory", async (t) => {
  const base = tempBase(t);
  const store = createArtifactFs({ root: join(base, "artifacts") });
  const scope = { appName: "a", sessionId: "s" };
  await new ArtifactService(store, { catalog: "memory" }).save(scope, "x.txt", new Uint8Array([1]));
  assert.equal(existsSync(join(base, "artifacts", ".artifact-catalog.json")), false);

  const remote = { put: store.put.bind(store), get: store.get.bind(store), root: "s3://bucket/artifacts" };
  await new ArtifactService(remote).save(scope, "x.txt", new Uint8Array([1]));
  assert.deepEqual(await new ArtifactService(remote).listFilenames(scope), []);
  assert.equal(existsSync(join(base, "artifacts", ".artifact-catalog.json")), false);
});
