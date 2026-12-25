import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { publishedInsteadOf, RECEIPTS_FILE } from "./lib/published-version.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

function tree(t, document) {
  const root = mkdtempSync(join(tmpdir(), "omega-published-version-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (document !== undefined) {
    mkdirSync(join(root, "release"));
    writeFileSync(join(root, RECEIPTS_FILE), JSON.stringify(document));
  }
  return root;
}

test("only a version listed as never published is replaced, by the newest published release", (t) => {
  const root = tree(t, { latestRelease: "1.5.0", unpublishedReleases: [{ version: "1.6.0" }] });
  assert.equal(publishedInsteadOf("1.6.0", root), "1.5.0");
  for (const version of ["1.5.0", "1.7.0", "1.6.0-rc.1", "1.6", "injected", ""]) {
    assert.equal(publishedInsteadOf(version, root), undefined, version);
  }
});

test("a tree without the ledger, or with no unpublished release in it, changes nothing", (t) => {
  assert.equal(publishedInsteadOf("1.6.0", tree(t)), undefined);
  assert.equal(publishedInsteadOf("1.6.0", tree(t, { latestRelease: "1.5.0" })), undefined);
  assert.equal(
    publishedInsteadOf("1.6.0", tree(t, { latestRelease: "1.6.0", unpublishedReleases: [] })),
    undefined,
  );
});

test("a ledger that lists the version as never published and names no published release is an error", (t) => {
  for (const latestRelease of [undefined, "", "latest"]) {
    const root = tree(t, { latestRelease, unpublishedReleases: [{ version: "1.6.0" }] });
    assert.throws(() => publishedInsteadOf("1.6.0", root), /names no published release/);
  }
});

test("this repository's own ledger never answers with a version it lists as unpublished", () => {
  const ledger = JSON.parse(readFileSync(join(REPO_ROOT, RECEIPTS_FILE), "utf8"));
  const unpublished = ledger.unpublishedReleases.map((release) => release.version);
  assert.ok(!unpublished.includes(ledger.latestRelease));
  for (const version of unpublished) {
    assert.equal(publishedInsteadOf(version, REPO_ROOT), ledger.latestRelease);
  }
  assert.equal(publishedInsteadOf(ledger.latestRelease, REPO_ROOT), undefined);
});
