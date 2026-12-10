// Three stores seeded with the same records give byte-identical results for the same query, and
// the output script prints what the backends page shows.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./switch-backends.ts";
import { main as output } from "./switch-backends-output.ts";

test("in-memory, file and sqlite-vector return identical results", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-switch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, "log", () => {});
  assert.equal(await main(dir), true);
});

test("the output script prints one line per store and the verdict", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "in-memory      11.90 Invoices above 50,000 USD need a second signature.",
    "file           11.90 Invoices above 50,000 USD need a second signature.",
    "sqlite-vector  11.90 Invoices above 50,000 USD need a second signature.",
    "identical results: true"
  ]);
});
