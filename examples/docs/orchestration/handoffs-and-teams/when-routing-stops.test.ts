// app.run routes unless maxHandoffs is 0, refuses a route that needs approval or a target it does not
// know (saying why), and stops a ping-pong after one hop per registered agent with the last request still reported.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { route } from "./when-routing-stops.ts";
import { main, RECORDED } from "./when-routing-stops-output.ts";

test("each case routes or stops as the table says", async () => {
  const run = async (name: keyof typeof RECORDED) =>
    (await withReplay({ exchanges: RECORDED[name] }, () => route(name))).result;

  assert.deepEqual(await run("maxHandoffs 0"), { chain: ["triage"], requested: "billing", blocked: undefined });
  const approval = await run("route needs approval");
  assert.deepEqual(approval.chain, ["triage"]);
  assert.match(approval.blocked ?? "", /requires approval/);
  const missing = await run("target not registered");
  assert.match(missing.blocked ?? "", /not registered on this app/);
  assert.deepEqual(await run("ping-pong, maxHandoffs not set"), {
    chain: ["triage", "billing", "triage"],
    requested: "billing",
    blocked: undefined
  });
});

test("the table the page shows", async () => {
  const lines = await main();
  assert.equal(lines.length, 14);
  assert.deepEqual(lines.slice(0, 3), ["maxHandoffs 0", "  ran: triage", "  still requested: billing"]);
});
