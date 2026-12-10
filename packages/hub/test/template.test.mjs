// `omega hub new` scaffolds: every kind's files pass the static rules except the two a writer must
// act on (set the author; record the demo).
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { KINDS, readKinds, remixFiles, scaffoldFiles, validateEntry } from "../src/index.mjs";
import { addEntry, tempRepo } from "./helpers.mjs";

const TODAY = "2026-10-08";

function write(dir, files) {
  for (const file of files) {
    mkdirSync(path.dirname(path.join(dir, file.rel)), { recursive: true });
    writeFileSync(path.join(dir, file.rel), file.content);
  }
}

test("every kind has a template", () => {
  const kinds = readKinds();
  for (const kind of KINDS) assert.ok(kinds[kind], kind);
});

for (const kind of KINDS) {
  test(`a new ${kind} entry fails only on the author and the missing recording`, () => {
    const repo = tempRepo();
    try {
      const id = `my-${kind}`;
      const dir = path.join(repo.root, "hub", id);
      write(dir, scaffoldFiles({ id, kind, added: TODAY }));
      const { findings, manifest } = validateEntry(repo.root, dir, { today: TODAY, ids: new Set([id]) });
      assert.equal(manifest?.kind, kind);
      assert.deepEqual(findings.map((found) => `${found.rule} ${found.message}`).sort(), ["R1 `author.github` is still \"your-github-handle\"", "R3 demo.cast is missing"]);
      const named = validateEntry(repo.root, dir, { today: TODAY, ids: new Set([id]) });
      assert.ok(named.findings.every((found) => found.fix.length > 0));
    } finally {
      repo.cleanup();
    }
  });
}

test("a remix sets remix_of, resets added and the author, and leaves the recording behind", () => {
  const repo = tempRepo();
  try {
    const source = addEntry(repo.root, "alpha", { manifest: { featured: { week: "2026-10-05", why: "A compact example of checking work before trusting it." } } });
    const files = remixFiles(source, { id: "my-alpha", author: "octocat", added: TODAY });
    const manifest = JSON.parse(String(files.find((file) => file.rel === "omega.hub.json").content));
    assert.equal(manifest.id, "my-alpha");
    assert.equal(manifest.remix_of, "alpha");
    assert.equal(manifest.added, TODAY);
    assert.deepEqual(manifest.author, { github: "octocat", kind: "community" });
    assert.equal("featured" in manifest, false);
    assert.equal(files.some((file) => file.rel === "demo.cast"), false);
  } finally {
    repo.cleanup();
  }
});
