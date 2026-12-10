// The upgrade pair for "The capability plane reads CAPABILITY lines": before.ts declares a member's tool with the
// old FORGED_TOOL: marker, which the plane no longer reads, so nothing is registered; after.ts uses CAPABILITY:, and
// the tool is registered, published and adopted. The JSON after the marker is the same in both.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";

test("before.ts: a FORGED_TOOL: line registers nothing in the capability plane", async () => {
  assert.deepEqual(await before(), []);
});

test("after.ts: a CAPABILITY: line is registered, published and adopted", async () => {
  assert.deepEqual(await after(), ["registered_private sqlite_docs", "published_society sqlite_docs", "adopted sqlite_docs"]);
});
