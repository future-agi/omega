import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./citation.ts";

test("a citation defaults to unverified, carries the tier it is given, and never content", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, refused } = await main();
  const tail = "by=billing-agent | at=2026-09-25T09:00:00.000Z | scope:acme,source:runtime,tag:billing | receipt=gtr-terms]";
  assert.equal(lines["no options"], `[memory mev_terms | tier=unverified | ${tail}`);
  assert.equal(lines["tier from the log"], `[memory mev_terms | tier=durable | ${tail}`);
  assert.equal(lines["redacted"], `[memory mev_terms | tier=unverified | redacted=true | ${tail}`);
  for (const line of Object.values(lines)) assert.equal(line.includes("30 days"), false);
  assert.equal(refused, "MEMREAD_NOT_CONTENT");
});
