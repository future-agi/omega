// The upgrade pair for the MCP hint defaults: a hint a server leaves out takes its default from the MCP
// specification (2025-06-18, schema `ToolAnnotations`), so `openWorldHint` left out means open-world, even
// from a trusted server. before.ts is a trusted notes server's read-only tool that leaves it out: it is now
// open-world, and a bridge plan sends it to review. after.ts says `openWorldHint: false`, and the tool is
// closed-world and registered directly, as before.ts was before the change. override.ts is the client side, for a
// trusted server you cannot change: it overrides the openWorld annotation of the tools it imports.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";
import { main as override } from "./override.ts";

test("before.ts: the read-only tool without openWorldHint is open-world, still low risk, and reviewed before registration", async () => {
  assert.deepEqual(await before(), { openWorld: true, risk: "low", registration: "review_then_register" });
});

test("after.ts: with openWorldHint false it is closed-world and registered directly", async () => {
  assert.deepEqual(await after(), { openWorld: false, risk: "low", registration: "register_directly" });
});

test("override.ts: the client overrides the imported openWorld annotation; the risk is unchanged", async () => {
  assert.deepEqual(await override(), { imported: true, overridden: false, risk: "low" });
});
