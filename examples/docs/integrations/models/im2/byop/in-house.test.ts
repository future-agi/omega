// integrations/models/bring-your-own-provider: the in-house adapter against the stand-in service. It
// sends the service's own request with the key, returns the answer and usage to the agent, and the
// conformance kit passes every gate but the live one unless the run is declared live.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as output } from "./in-house-output.ts";
import { inHouseModel, main } from "./in-house.ts";
import { installStandIn, SERVICE, SERVICE_KEY } from "./stand-in.ts";

const GATES = [
  "model_provider_required_modalities",
  "model_provider_live_readiness",
  "model_provider_smoke_receipt",
  "model_provider_challenge_binding",
  "no_secret_values"
];

test("the output block prints the answer and each gate", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "answer: Lisbon is the capital of Portugal.",
    "kit: warning, ready: false",
    "  model_provider_required_modalities: passed",
    "  model_provider_live_readiness: skipped",
    "  model_provider_smoke_receipt: passed",
    "  model_provider_challenge_binding: passed",
    "  no_secret_values: passed"
  ]);
});

test("the adapter sends the service's request, and the agent gets the answer and usage", async (t) => {
  t.mock.method(console, "log", () => {});
  process.env.IN_HOUSE_API_KEY = SERVICE_KEY;
  const service = installStandIn();
  t.after(() => {
    service.restore();
    delete process.env.IN_HOUSE_API_KEY;
  });
  const { result, kit } = await main(true);
  const [agentCall, smokeCall] = service.requests;
  assert.equal(agentCall!.url, `${SERVICE}/generate`);
  assert.equal(agentCall!.authorization, `Bearer ${SERVICE_KEY}`);
  assert.equal(agentCall!.body.model, "support-7b");
  assert.match(agentCall!.body.prompt, /^system: Answer in one sentence\.\nuser: What is the capital of Portugal\?$/m);
  assert.equal(result.content, "Lisbon is the capital of Portugal.");
  assert.equal(result.usage?.inputTokens, Math.ceil(agentCall!.body.prompt.length / 4));
  assert.match(smokeCall!.body.prompt, /Reply with exactly: omega live smoke ok mpsc_[0-9a-f]{16}/, "one smoke call with a one-time phrase");
  assert.equal(service.requests.length, 2);
  assert.equal(kit.status, "passed", "declared live, every gate passes");
  assert.equal(kit.ready, true);
  assert.deepEqual(kit.report.gates.map((gate) => gate.id), GATES);
  assert.equal(JSON.stringify(kit).includes(SERVICE_KEY), false, "the key appears nowhere in the evidence");
  assert.equal(kit.report.smoke.receipt.metadata?.credentialRef, "IN_HOUSE_API_KEY");
});

test("an HTTP error from the service fails the call with the adapter's message", async (t) => {
  const service = installStandIn();
  t.after(() => service.restore());
  const model = inHouseModel(SERVICE, "wrong-key");
  await assert.rejects(model.generate({
    agent: { id: "a", name: "A", instructions: "", model: model.id },
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    modalities: ["text"]
  }), /in-house model failed: 401/);
});
