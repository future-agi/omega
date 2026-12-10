// CI does not install `@lancedb/lancedb`. The first test checks the error the example raises
// without it. The rest serve the in-process stand-in (lancedb-stand-in.ts) in the package's place,
// so the example runs end to end through the store's real code.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, LanceDbMemoryStore, MemoryStoreOptionalDependencyError } from "@omega/memory";
import { databases } from "./lancedb-stand-in.ts";
import { main } from "./lancedb.ts";
import { main as output } from "./lancedb-output.ts";
import { installedPackageUrl, liveSkip, printedBy, runScript } from "./live-server.ts";

const PRINTED = ["11.90 Invoices above 50,000 USD need a second signature."];
import { standInPackage } from "./optional-packages.ts";

test("without @lancedb/lancedb, open throws a named error with the install line", async () => {
  const error = await main("/tmp/omega-docs-lance-absent").then(
    () => assert.fail("opened without the package"),
    (caught: unknown) => caught
  );
  assert.ok(error instanceof MemoryStoreOptionalDependencyError);
  assert.equal(error.reason, "absent");
  assert.equal(error.packageName, "@lancedb/lancedb");
  assert.equal(error.installCommand, "npm install @lancedb/lancedb@0.37.1");
  assert.match(error.message, /^LanceDbMemoryStore requires the optional package @lancedb\/lancedb, which is not installed\./);
});

test("with the package in place, the example recalls the invoice rule", async (t) => {
  standInPackage("@lancedb/lancedb", new URL("./lancedb-stand-in.ts", import.meta.url).href);
  t.mock.method(console, "log", () => {});
  const hits = await main("memory://docs-minimal");
  assert.deepEqual(hits.map((hit) => hit.record.content), ["Invoices above 50,000 USD need a second signature."]);
  const tables = databases.get("memory://docs-minimal")!;
  assert.deepEqual([...tables.keys()], ["omega_memory_records"]);
  const rows = tables.get("omega_memory_records")!;
  assert.deepEqual(rows.map((row) => row.seq), [1, 2]);
  for (const row of rows) {
    const text = String(row.document);
    assert.equal(text, JSON.stringify(JSON.parse(text)), "the record rides as its exact JSON text");
  }

  const local = new InMemoryMemoryStore();
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.9, content: "Invoices above 50,000 USD need a second signature." });
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.4, content: "The espresso machine is descaled every March." });
  const expected = await local.search({ text: "Which invoices need a second signature?", scopes: ["workspace"], workspaceId: "acme" });
  assert.deepEqual(hits.map((hit) => [hit.score.toFixed(2), hit.reason]), expected.map((hit) => [hit.score.toFixed(2), hit.reason]));
});

test("a reopened store continues the insertion order, and describes itself as exact-only", async (t) => {
  standInPackage("@lancedb/lancedb", new URL("./lancedb-stand-in.ts", import.meta.url).href);
  t.mock.method(console, "log", () => {});
  await main("memory://docs-reopen");
  const reopened = await LanceDbMemoryStore.open("memory://docs-reopen");
  await reopened.put({ scope: "global", content: "Third.", tags: [], importance: 0.5 });
  assert.deepEqual(databases.get("memory://docs-reopen")!.get("omega_memory_records")!.map((row) => row.seq), [1, 2, 3]);
  const described = reopened.describe();
  assert.equal(described.retrievalMode, "exact");
  assert.equal(described.capabilities.vectorSearch, true);
  assert.equal(described.capabilities.operationLog, false);
  assert.equal(described.capabilities.sharedBlocks, false);
});

test("the output script prints the ranked hit", async (t) => {
  const { lines } = await printedBy(t, () => output());
  assert.deepEqual(lines, PRINTED);
});

// Live: npm install @lancedb/lancedb@<certified version> in a directory outside the repository, then
//       OMEGA_TEST_OPTDEP_MODULES=<that directory> node scripts/docs/run-snippets.mjs --only integrations/memory/m07/lancedb
test(
  "live: with the real @lancedb/lancedb installed, the example prints the lines the page shows",
  { skip: liveSkip("OMEGA_TEST_OPTDEP_MODULES", "a directory where @lancedb/lancedb is installed") },
  async () => {
    assert.ok(installedPackageUrl("@lancedb/lancedb"), "@lancedb/lancedb is installed under OMEGA_TEST_OPTDEP_MODULES");
    const script = new URL("./lancedb-output.ts", import.meta.url).pathname;
    const run = await runScript(script, { OMEGA_TEST_OPTDEP_MODULES: process.env.OMEGA_TEST_OPTDEP_MODULES! });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /@lancedb\/lancedb: installed package/);
    assert.deepEqual(run.stdout.trimEnd().split("\n"), PRINTED);
  }
);
