// runOmegaResponseModelProviderConformanceKit: the smoke call carries store and reasoning effort; the
// endpoint flags (supportsTemperature and the rest) reach the provider the kit builds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runOmegaResponseModelProviderConformanceKit } from "@omega/model-response-provider";
import { installGatewayStandIn, SERVICE } from "../../stand-in.ts";
import { main } from "./responses-kit.ts";

test("with a key: live and passed, store and effort on the smoke call", async (t) => {
  const gateway = installGatewayStandIn();
  t.after(() => gateway.restore());
  const kit = await main("gateway-key");
  assert.equal(kit.status, "passed");
  assert.equal(JSON.stringify(kit).includes("gateway-key"), false);
  const [request] = gateway.requests;
  assert.equal(request!.url, `${SERVICE}/responses`);
  assert.equal(request!.body.store, false);
  assert.deepEqual(request!.body.reasoning, { effort: "low" });
  assert.equal(request!.body.temperature, 0);
});

test("supportsTemperature: false reaches the kit's provider: the smoke call sends no temperature", async (t) => {
  const gateway = installGatewayStandIn();
  t.after(() => gateway.restore());
  await runOmegaResponseModelProviderConformanceKit({
    baseUrl: SERVICE,
    model: "qwen3-32b",
    live: true,
    supportsTemperature: false
  });
  assert.equal("temperature" in gateway.requests[0]!.body, false);
});
