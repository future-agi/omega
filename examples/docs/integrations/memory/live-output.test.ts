// The helper the store pages' live tests share reads the output fence a page shows after an
// example, and refuses a page that shows none, so a test cannot pass by comparing against nothing.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pageOutputAfter, printedBy, runPrefix, tcpOpen } from "./live-output.ts";

function page(body: string): string {
  const root = mkdtempSync(join(tmpdir(), "omega-live-output-"));
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs/page.md"), body);
  return root;
}

test("pageOutputAfter returns the first text fence after the include marker", () => {
  const root = page(
    ["<!-- include: ex/a.ts#L1-L2 -->", "```ts", "code", "```", "", "It prints:", "", "```text", "9.50 one", "2.70 two  ", "```", ""].join("\n")
  );
  assert.deepEqual(pageOutputAfter("docs/page.md", "ex/a.ts", root), ["9.50 one", "2.70 two"]);
});

test("pageOutputAfter refuses a page with no marker or no output fence", () => {
  const root = page(["<!-- include: ex/a.ts#L1-L2 -->", "```ts", "code", "```"].join("\n"));
  assert.throws(() => pageOutputAfter("docs/page.md", "ex/b.ts", root), /no include marker/);
  assert.throws(() => pageOutputAfter("docs/page.md", "ex/a.ts", root), /no text fence/);
});

test("printedBy captures console.log and restores it", async () => {
  const original = console.log;
  const { result, printed } = await printedBy(async () => {
    console.log("a", 1);
    return 7;
  });
  assert.equal(result, 7);
  assert.deepEqual(printed, ["a 1"]);
  assert.equal(console.log, original);
});

test("tcpOpen reports a closed port, and runPrefix never repeats", async () => {
  assert.equal(await tcpOpen("127.0.0.1", 1, 500), false);
  assert.match(runPrefix("neo4j"), /^docs_neo4j_\d+_\d+$/);
});
