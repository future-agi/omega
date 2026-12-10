import assert from "node:assert/strict";
import { test } from "node:test";
import { CATALOG_SCHEMA, buildCatalog, searchCatalog } from "../src/index.mjs";
import { addEntry, tempRepo } from "./helpers.mjs";

const COMMIT = "a".repeat(40);

test("the catalog is a pure function of the files and the commit", () => {
  const repo = tempRepo();
  try {
    addEntry(repo.root, "alpha", { manifest: { title: "An alpha auditor", tags: ["invoices"] } });
    addEntry(repo.root, "bravo", { manifest: { remix_of: "alpha", tagline: "A remix that audits receipts instead of invoices, line by line." } });
    addEntry(repo.root, "hidden-one", { manifest: { hidden: true } });
    const first = buildCatalog(repo.root, { commit: COMMIT });
    const second = buildCatalog(repo.root, { commit: COMMIT });
    assert.equal(JSON.stringify(first), JSON.stringify(second));
    assert.equal(first.schema, CATALOG_SCHEMA);
    assert.equal(first.commit, COMMIT);
    assert.deepEqual(first.entries.map((entry) => entry.id), ["alpha", "bravo"]);
    const [alpha, bravo] = first.entries;
    assert.deepEqual(alpha.remixes, ["bravo"]);
    assert.equal(bravo.remix_of, "alpha");
    assert.equal(alpha.path, "hub/alpha");
    assert.equal(alpha.files.some((file) => file.path === "demo.cast"), false);
    assert.equal(alpha.files[0].path, "main.mjs", "the run entry comes first");
    assert.match(alpha.digest, /^sha256:[0-9a-f]{64}$/);
    assert.deepEqual(alpha.cast, { path: "hub/alpha/demo.cast", lines: 2, caption: "No model runs here; every line is real output." });
    assert.equal(alpha.models.maxCalls, null);
    assert.deepEqual(alpha.run.live, alpha.run.keyless);
  } finally {
    repo.cleanup();
  }
});

test("a changed file changes the digest", () => {
  const repo = tempRepo();
  try {
    addEntry(repo.root, "alpha");
    const before = buildCatalog(repo.root).entries[0].digest;
    addEntry(repo.root, "alpha", { files: { "lines.mjs": "export const lines = () => [];\n" } });
    assert.notEqual(buildCatalog(repo.root).entries[0].digest, before);
  } finally {
    repo.cleanup();
  }
});

test("search ranks title over tags over tagline and needs every word", () => {
  const entries = [
    { id: "a-one", title: "Receipts", tagline: "Audits invoices.", tags: ["x"], kind: "agent", author: { github: "a" } },
    { id: "b-two", title: "Invoices", tagline: "Something else.", tags: ["x"], kind: "agent", author: { github: "b" } },
    { id: "c-three", title: "Other", tagline: "Nothing.", tags: ["invoices"], kind: "team", author: { github: "c" } }
  ];
  assert.deepEqual(searchCatalog(entries, "invoices").map((entry) => entry.id), ["b-two", "c-three", "a-one"]);
  assert.deepEqual(searchCatalog(entries, "invoices team").map((entry) => entry.id), ["c-three"]);
  assert.equal(searchCatalog(entries, "").length, 3);
});
