// The labels land on the resource; semconvStability changes one attribute and no span; point spans
// keep only allowlisted event data unless eventDataAllowlist is "all".
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./preview.ts";

test("labels, the semconv label and the filtered point span", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { latest, compat, full } = await main();
  assert.equal(latest.resource.attributes["otel.semconv_stability.opt_in"], "gen_ai_latest_experimental");
  assert.equal(compat.resource.attributes["otel.semconv_stability.opt_in"], "omega_compat");
  assert.equal(compat.resource.attributes["service.name"], "omega");
  assert.deepEqual(latest.spans, compat.spans, "the span mapping does not depend on semconvStability");
  assert.ok(!JSON.stringify(latest).includes("Where is A-1042?"), "the default export leaves the query out");
  assert.ok(JSON.stringify(full).includes("Where is A-1042?"));
  assert.deepEqual(
    log.mock.calls.map((call) => String(call.arguments[0])),
    [
      "latest: order-desk 2.3.0, gen_ai_latest_experimental",
      "compat: omega 0.0.1, omega_compat",
      "spans: invoke_agent order-desk, memory.recalled",
      "memory.recalled carries the query: no",
      'with "all": Where is A-1042?'
    ]
  );
});
