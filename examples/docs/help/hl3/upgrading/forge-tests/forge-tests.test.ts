// The upgrade pair for "A forge needs a test to adopt a tool": a code writer reply with no test fails
// RuntimeToolForge.forge with ForgeNoTestsError, and a full-access toolkit forge_tool call with no smoke test is
// refused with it; nothing is adopted, attached or saved. before.ts sends no test; after.ts sends one each, and both
// tools are adopted and run.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolExecutionContext } from "@omega/core";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";

const ctx = {} as ToolExecutionContext;

test("before.ts: the forge fails with ForgeNoTestsError, the toolkit refuses the call, and nothing is adopted", async () => {
  const { forged, attached, forge, toolkit } = await before();
  assert.equal(forged.adopted, false);
  assert.equal(forged.error?.name, "ForgeNoTestsError");
  assert.equal(forged.reason, `the code writer's reply carried no test the forge could run (none, or only malformed ones) in round 1, so "slugify" was not tested; nothing was adopted`);
  assert.equal(forged.hint, undefined);
  assert.deepEqual(forge.registeredTools(), []);
  assert.deepEqual(attached, {
    ok: false,
    errorName: "ForgeNoTestsError",
    error: `the forge_tool call has no smokeTest with an input and an expected, so "slugify" was not tested; nothing was adopted`
  });
  assert.equal(toolkit.registry.get("slugify"), undefined);
});

test("after.ts: with one test each, the forge adopts the tool and the toolkit attaches it, and both run", async () => {
  const { forged, attached, forge, toolkit } = await after();
  assert.equal(forged.adopted, true);
  assert.equal(forged.error, undefined);
  assert.match(forged.hint ?? "", /\(test-gated, passed in 1 round\)/);
  assert.equal(await forge.getRegisteredTool("slugify")!.execute({ text: "Upgrade Notes" }, ctx), "upgrade-notes");
  assert.equal((attached as { ok: boolean; attached: boolean }).ok, true);
  assert.equal((attached as { ok: boolean; attached: boolean }).attached, true);
  assert.equal(await toolkit.registry.get("slugify")!.execute({ text: "Upgrade Notes" }, ctx), "upgrade-notes");
});
