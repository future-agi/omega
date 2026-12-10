// limit cuts the content, readOnly refuses a content patch, each change bumps the version, and
// attachBlock adds an agent that listBlocks then matches.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./blocks.ts";

test("block fields do what the page says", async () => {
  const { persona, refused, retagged, attached, forBilling } = await main();
  assert.equal(persona.content, "You are the Acme travel desk. Answer in ");
  assert.equal(persona.content.length, 40);
  assert.equal(persona.version, 1);
  assert.match(refused, /^Memory block is read-only: memblock_/);
  assert.deepEqual(retagged.tags, ["tone", "reviewed"]);
  assert.equal(retagged.readOnly, false);
  assert.equal(retagged.version, 2);
  assert.deepEqual(attached.agentIds, ["trip-helper", "billing-helper"]);
  assert.equal(attached.version, 3);
  assert.deepEqual(forBilling.map((block) => block.label), ["persona"]);
});
