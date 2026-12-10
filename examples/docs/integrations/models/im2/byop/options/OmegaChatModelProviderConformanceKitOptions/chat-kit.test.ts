// runOmegaChatModelProviderConformanceKit: a key makes the run live and is redacted; timeoutMs is the
// smoke call's deadline; and every other option reaches the provider it builds.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as chatKitModule from "@omega/model-chat-provider";
import {
  createOmegaChatModelProvider,
  omegaChatModelProviderKit,
  runOmegaChatModelProviderConformanceKit
} from "@omega/model-chat-provider";
import { runOmegaModelProviderConformanceKit } from "@omega/model-provider-adapter";
import { modelProviderKitCli } from "@omega/model-provider-adapter/cli";
import { installGatewayStandIn, SERVICE } from "../../stand-in.ts";
import { main } from "./chat-kit.ts";

const CHAT_MODULE = new URL("../../../../../../../../packages/model-chat-provider/dist/index.js", import.meta.url).pathname;

test("with a key: live, every gate passed, the key redacted, one non-streaming smoke call", async (t) => {
  const gateway = installGatewayStandIn();
  t.after(() => gateway.restore());
  const kit = await main("gateway-key");
  assert.equal(kit.status, "passed");
  assert.equal(kit.ready, true);
  assert.deepEqual(kit.report.requiredModalities, ["text", "image"]);
  assert.equal(JSON.stringify(kit).includes("gateway-key"), false);
  assert.equal(kit.report.smoke.receipt.metadata?.credentialRef, "TEAM_GATEWAY_KEY");
  assert.equal(gateway.requests.length, 1);
  assert.equal(gateway.requests[0]!.body.stream, undefined);
  assert.equal(gateway.requests[0]!.body.temperature, 0);
  assert.equal(gateway.requests[0]!.headers.authorization, "Bearer gateway-key");
});

test("without a key the run is not live; live: true says it is", async (t) => {
  const gateway = installGatewayStandIn();
  t.after(() => gateway.restore());
  const keyless = await runOmegaChatModelProviderConformanceKit({ baseUrl: SERVICE, model: "qwen2.5-7b-instruct" });
  assert.equal(keyless.status, "warning");
  const declared = await runOmegaChatModelProviderConformanceKit({ baseUrl: SERVICE, model: "qwen2.5-7b-instruct", live: true });
  assert.equal(declared.status, "passed");
});

test("timeoutMs bounds the smoke call", async (t) => {
  const gateway = installGatewayStandIn({ delayMs: 50 });
  t.after(() => gateway.restore());
  const kit = await runOmegaChatModelProviderConformanceKit({ baseUrl: SERVICE, model: "qwen2.5-7b-instruct", live: true, timeoutMs: 10 });
  assert.equal(kit.status, "failed");
  assert.match(kit.report.smoke.error ?? "", /smoke timed out after 10ms/);
});

test("token, reasoningEffort and extraBody reach the provider the kit builds", async (t) => {
  const gateway = installGatewayStandIn();
  t.after(() => gateway.restore());
  await runOmegaChatModelProviderConformanceKit({
    baseUrl: SERVICE,
    model: "qwen2.5-7b-instruct",
    live: true,
    token: () => "rotating-token",
    reasoningEffort: "low",
    extraBody: { priority: "batch" }
  });
  const [request] = gateway.requests;
  assert.equal(request!.headers.authorization, "Bearer rotating-token");
  assert.equal(request!.body.reasoning_effort, "low");
  assert.deepEqual(request!.body.extra_body, { priority: "batch" });
});

test("the workaround: build the provider yourself and pass it to the adapter's kit", async (t) => {
  const gateway = installGatewayStandIn();
  t.after(() => gateway.restore());
  const provider = createOmegaChatModelProvider({
    baseUrl: SERVICE,
    model: "qwen2.5-7b-instruct",
    token: () => "rotating-token",
    reasoningEffort: "low"
  });
  const kit = await runOmegaModelProviderConformanceKit({ provider, live: true });
  assert.equal(kit.status, "passed");
  assert.equal(gateway.requests[0]!.headers.authorization, "Bearer rotating-token");
  assert.equal(gateway.requests[0]!.body.reasoning_effort, "low");
});

test("the package's default export is a kit module that reads flags and OMEGA_MODEL_* variables", async (t) => {
  const gateway = installGatewayStandIn();
  t.after(() => gateway.restore());
  let printed = "";
  const code = await modelProviderKitCli(
    ["run", CHAT_MODULE, "--base-url", SERVICE, "--model", "qwen2.5-7b-instruct", "--json"],
    { stdout: { write: (chunk: string) => { printed += chunk; } }, env: { OMEGA_MODEL_API_KEY: "gateway-key" } }
  );
  assert.equal(code, 0);
  const result = JSON.parse(printed);
  assert.equal(result.providerId, "chat-model-provider");
  assert.equal(result.ready, true, "a key in OMEGA_MODEL_API_KEY makes the run live");
  assert.equal(gateway.requests[0]!.headers.authorization, "Bearer gateway-key");
  assert.equal(omegaChatModelProviderKit, chatKitModule.default);
});
