// The upgrade pair for forged tools under fullAccess: false: a tool the toolkit takes from the shared
// forged-tool store (or forges) now asks before each call. before.ts reviews only forge_tool, so the
// teammate's slugify is refused and its code never runs; after.ts sends forged tools to the same review.
// Both build their toolkit on team-store.ts, whose own test is the first one here.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolApprovalRequest } from "@omega/core";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";
import { builderModel, SLUGIFY_CODE } from "../forge-approval/builder-model.ts";
import { teamStore } from "./team-store.ts";

test("team-store.ts: each call is a fresh store holding only the teammate's slugify, with the slugify code from builder-model.ts", () => {
  const records = teamStore().load();
  assert.deepEqual(records.map((record) => record.name), ["slugify"]);
  assert.equal(records[0]!.code, SLUGIFY_CODE);
  assert.notEqual(records[0]!.retired, true);
  const emptied = teamStore();
  emptied.save([]);
  assert.equal(emptied.load().length, 0);
  assert.equal(teamStore().load().length, 1, "before.ts and after.ts each start from the teammate's tool");
});

test("before.ts: a handler that reviews only forge_tool refuses the stored slugify", async () => {
  const { calls } = await before(builderModel());
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.name, "slugify");
  assert.equal(calls[0]!.ok, false);
  assert.equal(calls[0]!.error, "Tool approval was rejected.");
});

test("after.ts: the slugify call goes to review with the forged tool's annotations; approved, it runs", async () => {
  const seen: ToolApprovalRequest[] = [];
  const { answer, calls } = await after(builderModel(), async (request) => {
    seen.push(request);
    return true;
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.toolName, "slugify");
  assert.deepEqual(seen[0]!.arguments, { text: "Release Notes 2026" });
  assert.equal(seen[0]!.annotations?.approval?.mode, "always");
  assert.equal(seen[0]!.annotations?.metadata?.forged, true);
  assert.equal(calls[0]!.ok, true);
  assert.equal(calls[0]!.content, "release-notes-2026");
  assert.ok(typeof answer === "string", "the answer is text");
  assert.match(answer, /release-notes-2026/);
});

test("after.ts: declined, slugify does not run", async () => {
  const { calls } = await after(builderModel(), async () => false);
  assert.equal(calls[0]!.ok, false);
  assert.equal(calls[0]!.error, "Tool approval was rejected.");
});
