// An agent spec is JSON: it round-trips through a file unchanged, schema validation reports each
// bad field by path, and a loaded spec runs once the app supplies the tools it names. Without them
// the agent contract stops the run before any model call.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compileAgentBlueprint,
  createAgentBlueprintFromSpec,
  createAgentContract,
  createOmega,
  echoModel,
  evaluateAgentContractPolicy,
  OMEGA_AGENT_CONTRACT_POLICIES,
  ProviderRegistry,
  runAgent,
  ToolRegistry
} from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { getWeather } from "./agent-spec.ts";
import { RECORDED, main as output } from "./agent-spec-output.ts";

const SPEC_LINES = [
  "{",
  '  "id": "weather-helper",',
  '  "name": "Weather helper",',
  '  "instructions": "Call get_weather, then answer in one sentence.",',
  '  "model": "openai:gpt-4o-mini",',
  '  "tools": [',
  '    "get_weather"',
  "  ],",
  '  "sandbox": {',
  '    "mode": "none"',
  "  }",
  "}"
];

test("the spec is plain JSON, round-trips unchanged, and runs with the tool supplied by the app", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await output();

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    SPEC_LINES.join("\n"),
    "invalid: $.model must be a non-empty string.",
    "answer: In Lisbon today it is sunny and 24 degrees."
  ]);
  assert.deepEqual(result.loaded, result.spec, "nothing is lost or added on the way through JSON");
  assert.deepEqual(requests[0]!.view.tools, ["get_weather"]);
  assert.equal(result.result.toolResults[0]!.ok, true);
});

test("a spec whose tool the app does not supply is blocked before the first model call", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await output();
  const app = createOmega({ agents: [result.loaded], providers: [echoModel("openai:gpt-4o-mini")] });
  const { requests } = await withReplay({ exchanges: [] }, async () => {
    await assert.rejects(app.run("What's the weather in Lisbon today?"), /Agent contract blocked:\n\$\.tools\[0\]: No tool is registered for 'get_weather'\./);
  });
  assert.equal(requests.length, 0);
});

test("the contract resolves the spec against registries; its fingerprint ignores the instructions", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await output();
  const registries = {
    providers: new ProviderRegistry().register(echoModel("openai:gpt-4o-mini")),
    tools: new ToolRegistry().register(getWeather)
  };
  const contract = createAgentContract(result.loaded, registries);
  assert.equal(contract.status, "degraded", "resolved, with a warning that it runs without a sandbox");
  assert.deepEqual(contract.issues.map((issue) => issue.code), ["sandbox.none"]);
  const reworded = createAgentContract({ ...result.loaded, instructions: "Be brief." }, registries);
  assert.equal(reworded.fingerprint, contract.fingerprint);
  const noTools = createAgentContract({ ...result.loaded, tools: [] }, registries);
  assert.notEqual(noTools.fingerprint, contract.fingerprint);
  // The release policy adds its own rules: this spec has no sandbox, so it fails them.
  const release = evaluateAgentContractPolicy(contract, OMEGA_AGENT_CONTRACT_POLICIES.release);
  assert.equal(release.issues.some((issue) => issue.code === "policy.sandbox_mode_denied"), true);
});

test("a blueprint round trip adds the blueprint's defaults, memory included", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await output();
  assert.equal(result.loaded.memory, undefined);
  const blueprint = createAgentBlueprintFromSpec(result.loaded);
  assert.deepEqual(blueprint.nodes.find((node) => node.kind === "sandbox")?.config, { mode: "none" },
    "a disabled sandbox has no settings in the blueprint");
  const compiled = compileAgentBlueprint(blueprint).agent!;
  assert.deepEqual(compiled.memory, {
    enabled: true,
    scopes: ["agent", "workspace"],
    topK: 8,
    writeUserMessages: true,
    writeAssistantMessages: true
  });
  assert.equal(result.loaded.learning, undefined);
  assert.equal(compiled.learning?.mode, "candidate", "learning is switched on too");
  assert.deepEqual(result.loaded.sandbox, { mode: "none" });
  assert.deepEqual(compiled.sandbox, { mode: "none" }, "a disabled sandbox gains no settings");
});

test("runAgent runs a spec loaded from JSON, with the tools passed beside it", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await output();
  const { result: run } = await withReplay({ exchanges: RECORDED }, () =>
    runAgent(result.loaded, "What's the weather in Lisbon today?", { tools: [getWeather] })
  );
  assert.equal(run.content, "In Lisbon today it is sunny and 24 degrees.");
  assert.equal(run.toolResults[0]!.ok, true);
});

test("schema validation names each bad field, and does not report unknown ones", async () => {
  const { validateAgentSpec } = await import("@omega/core");
  const spec = { id: "a", name: "A", instructions: "Help.", model: "echo" };
  assert.deepEqual(validateAgentSpec({ ...spec, model: 3, tools: "get_weather" }).issues, [
    { path: "$.model", message: "must be a non-empty string." },
    { path: "$.tools", message: "must be an array of strings." }
  ]);
  assert.equal(validateAgentSpec({ ...spec, tols: ["get_weather"] }).ok, true, "a misspelled field passes");
});
