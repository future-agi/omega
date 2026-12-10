// CI does not install `faiss-napi`. The first test checks the error the example raises without it.
// The rest serve the in-process stand-in (faiss-stand-in.ts) in the package's place, so the example
// runs end to end through the store's real code, writing a real sidecar file.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FaissMemoryStore, InMemoryMemoryStore, MemoryStoreOptionalDependencyError } from "@omega/memory";
import { searches } from "./faiss-stand-in.ts";
import { main } from "./faiss.ts";
import { main as output } from "./faiss-output.ts";
import { installedPackageUrl, liveSkip, printedBy, runScript } from "./live-server.ts";

const PRINTED = ["11.90 Invoices above 50,000 USD need a second signature."];
import { standInPackage } from "./optional-packages.ts";

function tempFile(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-faiss-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "memory", "omega-faiss.json");
}

test("without faiss-napi, open throws a named error with the install line", async (t) => {
  const error = await main(tempFile(t)).then(
    () => assert.fail("opened without the package"),
    (caught: unknown) => caught
  );
  assert.ok(error instanceof MemoryStoreOptionalDependencyError);
  assert.equal(error.reason, "absent");
  assert.equal(error.packageName, "faiss-napi");
  assert.equal(error.installCommand, "npm install faiss-napi@0.10.3");
});

test("with the package in place, the example writes the sidecar and recalls the invoice rule", async (t) => {
  standInPackage("faiss-napi", new URL("./faiss-stand-in.ts", import.meta.url).href);
  t.mock.method(console, "log", () => {});
  const file = tempFile(t);
  const hits = await main(file);
  assert.deepEqual(hits.map((hit) => hit.record.content), ["Invoices above 50,000 USD need a second signature."]);
  const sidecar = JSON.parse(readFileSync(file, "utf8")) as { version: number; records: { id: string; seq: number; document: string }[]; vectors: unknown[] };
  assert.equal(sidecar.version, 1);
  assert.deepEqual(sidecar.records.map((row) => row.seq), [1, 2]);
  for (const row of sidecar.records) {
    assert.equal(row.document, JSON.stringify(JSON.parse(row.document)), "the record rides as its exact JSON text");
  }
  assert.deepEqual(sidecar.vectors, []);
  assert.equal(searches.length, 0, "with no embedder, FAISS is never asked");

  const local = new InMemoryMemoryStore();
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.9, content: "Invoices above 50,000 USD need a second signature." });
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.4, content: "The espresso machine is descaled every March." });
  const expected = await local.search({ text: "Which invoices need a second signature?", scopes: ["workspace"], workspaceId: "acme" });
  assert.deepEqual(hits.map((hit) => [hit.score.toFixed(2), hit.reason]), expected.map((hit) => [hit.score.toFixed(2), hit.reason]));
});

test("a reopened store continues the insertion order, and describes itself as exact-only", async (t) => {
  standInPackage("faiss-napi", new URL("./faiss-stand-in.ts", import.meta.url).href);
  t.mock.method(console, "log", () => {});
  const file = tempFile(t);
  await main(file);
  const reopened = await FaissMemoryStore.open(file);
  await reopened.put({ scope: "global", content: "Third.", tags: [], importance: 0.5 });
  const sidecar = JSON.parse(readFileSync(file, "utf8")) as { records: { seq: number }[] };
  assert.deepEqual(sidecar.records.map((row) => row.seq), [1, 2, 3]);
  const described = reopened.describe();
  assert.equal(described.retrievalMode, "exact");
  assert.equal(described.capabilities.vectorSearch, true);
  assert.equal(described.capabilities.operationLog, false);
});

test("the output script prints the ranked hit", async (t) => {
  const { lines } = await printedBy(t, () => output());
  assert.deepEqual(lines, PRINTED);
});

// Live: npm install faiss-napi@<certified version> in a directory outside the repository, then
//       OMEGA_TEST_OPTDEP_MODULES=<that directory> node scripts/docs/run-snippets.mjs --only integrations/memory/m07/faiss
test(
  "live: with the real faiss-napi installed, the example prints the lines the page shows",
  { skip: liveSkip("OMEGA_TEST_OPTDEP_MODULES", "a directory where faiss-napi is installed") },
  async () => {
    assert.ok(installedPackageUrl("faiss-napi"), "faiss-napi is installed under OMEGA_TEST_OPTDEP_MODULES");
    const script = new URL("./faiss-output.ts", import.meta.url).pathname;
    const run = await runScript(script, { OMEGA_TEST_OPTDEP_MODULES: process.env.OMEGA_TEST_OPTDEP_MODULES! });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /faiss-napi: installed package/);
    assert.deepEqual(run.stdout.trimEnd().split("\n"), PRINTED);
  }
);
