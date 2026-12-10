// Write a custom provider: the adapter maps Omega's request to the service's own API and back, the
// agent's tool round trip goes through it, and the conformance kit grades it, keeping the key out of
// the evidence.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runOmegaModelProviderConformanceKit } from "@omega/model-provider-adapter";
import { startInHouseService } from "./in-house-service.ts";
import { API_KEY, main as check, runChecked } from "./write-a-custom-provider-check.ts";
import { inHouseModel, main } from "./write-a-custom-provider.ts";

const GATES = [
  "model_provider_required_modalities",
  "model_provider_live_readiness",
  "model_provider_smoke_receipt",
  "model_provider_challenge_binding",
  "no_secret_values"
];

test("the agent's tool round trip goes through the service's own API", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await runChecked();
  assert.equal(result.content, "Order A-1042 has shipped with DHL.");
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok]), [["get_order", true]]);
  assert.deepEqual(result.usage, { inputTokens: 240, outputTokens: 24, totalTokens: 264 }, "the run adds up the usage each reply reports, and derives the total");

  const [first, second, smoke] = requests;
  assert.equal(first!.authorization, `Bearer ${API_KEY}`);
  assert.deepEqual(first!.body.functions.map((fn) => fn.name), ["get_order"]);
  const [, , assistant, fnTurn] = second!.body.turns;
  assert.deepEqual(assistant!.calls, [{ call_id: "call_1", fn: "get_order", args: { orderId: "A-1042" } }]);
  assert.equal(fnTurn!.speaker, "function");
  assert.equal(fnTurn!.call_id, "call_1");
  assert.deepEqual(JSON.parse(fnTurn!.text), { orderId: "A-1042", status: "shipped", carrier: "DHL" });
  assert.match(smoke!.body.turns.at(-1)!.text, /^Reply with exactly: omega live smoke ok mpsc_/);
});

test("with live: false the kit ends in warning; declared live, every gate passes", async (t) => {
  t.mock.method(console, "log", () => {});
  const offline = await runChecked(false);
  assert.equal(offline.kit.status, "warning");
  assert.equal(offline.kit.ready, false);
  assert.deepEqual(offline.kit.report.gates.map((gate) => [gate.id, gate.status]), [
    [GATES[0], "passed"], [GATES[1], "skipped"], [GATES[2], "passed"], [GATES[3], "passed"], [GATES[4], "passed"]
  ]);
  const live = await runChecked(true);
  assert.equal(live.kit.status, "passed");
  assert.equal(live.kit.ready, true);
  assert.equal(JSON.stringify(live.kit).includes(API_KEY), false, "the key appears nowhere in the evidence");
  assert.equal(live.kit.report.providerId, "in-house:support-7b");
  assert.equal(live.kit.report.providerKind, "in-house-generate");
});

test("a refused key fails the agent run, and the kit reports failed instead of throwing", async (t) => {
  t.mock.method(console, "log", () => {});
  const service = await startInHouseService(API_KEY);
  try {
    process.env.IN_HOUSE_API_KEY = "wrong-key";
    await assert.rejects(main(service.baseUrl, true), { message: "in-house model failed: 401" });
    const kit = await runOmegaModelProviderConformanceKit({
      provider: inHouseModel(service.baseUrl, "wrong-key"),
      live: true,
      redactionSecrets: ["wrong-key"]
    });
    assert.equal(kit.status, "failed");
    assert.equal(kit.ready, false);
    assert.equal(kit.report.gates.find((gate) => gate.id === GATES[2])?.status, "failed");
  } finally {
    delete process.env.IN_HOUSE_API_KEY;
    await service.close();
  }
});

test("the check script prints the answer, the kit's verdict and what the service received", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "answer: Order A-1042 has shipped with DHL.",
    "kit: warning, ready: false",
    "  model_provider_required_modalities: passed",
    "  model_provider_live_readiness: skipped",
    "  model_provider_smoke_receipt: passed",
    "  model_provider_challenge_binding: passed",
    "  no_secret_values: passed",
    "service request 1: turns system, user; functions get_order",
    "service request 2: turns system, user, assistant, function; functions get_order",
    "service request 3: turns system, user; functions none"
  ]);
});
