/**
 * The wire replay runs the real vendor providers keyless, and it fails loudly when it should.
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import net from "node:net";
import { test } from "node:test";
import { runAgent, tool } from "@omega/core";
import { MODELS, routeEnv, type ModelVendor } from "./models.ts";
import { NetworkBlockedError } from "./no-network.ts";
import { installReplayFetch, withDefaultServerTools, withReplay, type ReplayFixture } from "./replay-fetch.ts";
import { replyExchange, vendorEndpoint } from "./wire-builders.ts";

const add = () =>
  tool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
  });

const askMath = (model: string, streaming: "auto" | "off") =>
  runAgent(
    { name: "Math", instructions: "Use the add tool.", model, tools: [add()] },
    "What is 27 + 15?",
    streaming === "off" ? { streaming: "off" } : {}
  );

test("no model API key reaches the tests", () => {
  for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"]) {
    assert.equal(process.env[name], undefined, `${name} is set; run the tests through scripts/docs/run-snippets.mjs`);
  }
});

for (const vendor of ["openai", "anthropic", "google"] as const) {
  for (const streaming of ["auto", "off"] as const) {
    test(`runAgent on ${MODELS[vendor]} runs keyless against _fixtures/${vendor}/tool-call.json (streaming ${streaming})`, async () => {
      const { result, requests } = await withReplay(vendor === "anthropic" ? withDefaultServerTools(`${vendor}/tool-call`) : `${vendor}/tool-call`, () => askMath(MODELS[vendor], streaming));

      assert.equal(result.content, "27 + 15 = 42.");
      assert.deepEqual(result.toolResults.map((r) => [r.name, r.ok, r.content]), [["add", true, { sum: 42 }]]);
      assert.equal(requests.length, 2);
      assert.equal(requests[0]!.view.stream, streaming === "auto", "the runtime streams by default, and posts JSON with streaming off");
      assert.deepEqual(requests[0]!.view.tools, vendor === "anthropic" ? ["add", "web_search", "web_fetch"] : ["add"]);
      assert.equal(requests[0]!.view.system, "Use the add tool.");
      assert.deepEqual(requests[1]!.view.toolResults.map((r) => r.output), ['{"sum":42}'], "the model was shown the tool's result");
    });
  }
}

test("a Gemini thought signature returned with a tool call is sent back on the next turn", async () => {
  const { requests } = await withReplay("google/tool-call", () => askMath(MODELS.google, "auto"));
  const messages = requests[1]!.body.messages as { role: string; tool_calls?: { extra_content?: unknown }[] }[];
  const call = messages.find((m) => m.role === "assistant")?.tool_calls?.[0];
  assert.deepEqual(call?.extra_content, { google: { thought_signature: "c2lnbmF0dXJlLTAx" } });
});

const PREFIXES = (Object.keys(MODELS) as ModelVendor[]).filter((vendor) => vendor !== "vertex");

for (const vendor of PREFIXES) {
  test(`the wire builders speak ${MODELS[vendor]}'s wire format, streamed and as JSON`, async (t) => {
    // `azure:` reads its endpoint when the run builds the provider.
    const env = routeEnv(vendor);
    const saved = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
    Object.assign(process.env, env);
    t.after(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    const model = MODELS[vendor];
    const bare = vendorEndpoint(model).model;
    for (const streaming of ["auto", "off"] as const) {
      const fixture: ReplayFixture = {
        exchanges: [
          replyExchange(model, { id: "01", toolCalls: [{ id: "call_7", name: "add", arguments: { a: 27, b: 15 } }] },
            { model: bare, tools: /^(anthropic|claude):/.test(model) ? ["add", "web_search", "web_fetch"] : ["add"], stream: streaming === "auto", userIncludes: ["27 + 15"] }),
          replyExchange(model, { id: "02", text: "The sum is 42." }, { toolResultIncludes: ['"sum":42'] })
        ]
      };
      const { result } = await withReplay(fixture, () => askMath(model, streaming));
      assert.equal(result.content, "The sum is 42.");
    }
  });
}

test("a request that does not match its exchange fails the test, with the difference named", async () => {
  const fixture: ReplayFixture = {
    exchanges: [replyExchange(MODELS.openai, { text: "hi" }, { tools: ["add", "multiply"] })]
  };
  await assert.rejects(
    withReplay(fixture, () => askMath(MODELS.openai, "auto")),
    /request 1 \(responses\): tools were \["add"\], expected \["add","multiply"\]/
  );
});

test("a request to the wrong endpoint fails the test", async () => {
  const fixture: ReplayFixture = { exchanges: [replyExchange(MODELS.anthropic, { text: "hi" })] };
  await assert.rejects(
    withReplay(fixture, () => askMath(MODELS.openai, "auto")),
    /request 1 was POST https:\/\/api\.openai\.com\/v1\/responses; exchange 1 expects POST https:\/\/api\.anthropic\.com\/v1\/messages/
  );
});

test("an exchange the run never requested fails the test", async () => {
  const fixture: ReplayFixture = {
    exchanges: [replyExchange(MODELS.openai, { id: "01", text: "one" }), replyExchange(MODELS.openai, { id: "02", text: "two" })]
  };
  await assert.rejects(
    withReplay(fixture, () => runAgent({ name: "Echo", instructions: "Reply.", model: MODELS.openai, tools: [] }, "hi")),
    /the fixture has 2 exchange\(s\), but the run made 1 request\(s\)/
  );
});

test("a run that asks for more than the fixture holds fails the test", async () => {
  const handle = installReplayFetch({ exchanges: [replyExchange(MODELS.openai, { text: "one" })] });
  try {
    const url = vendorEndpoint(MODELS.openai).url;
    const body = JSON.stringify({ model: "gpt-4o-mini", input: [{ role: "user", content: "hi" }] });
    assert.equal((await fetch(url, { method: "POST", body })).status, 200);
    await assert.rejects(fetch(url, { method: "POST", body }), /the run made request 2 .* but the fixture has 1 exchange/);
  } finally {
    handle.restore();
  }
  assert.throws(() => handle.assertDone(), /Wire replay failed/);
});

test("without the replay, the same run is stopped by the network guard before it leaves the machine", async () => {
  for (const vendor of ["openai", "anthropic", "google"] as const) {
    await assert.rejects(askMath(MODELS[vendor], "auto"), /Network access is blocked in this process \(installNetworkGuard\), so POST https:\/\/\S+ was blocked/);
  }
});

test("the network guard rejects fetch to any host that is not loopback", async () => {
  await assert.rejects(fetch("https://api.openai.com/v1/responses", { method: "POST" }), NetworkBlockedError);
  await assert.rejects(fetch("http://example.com/"), /Network access is blocked in this process \(installNetworkGuard\), so GET http:\/\/example\.com\/ was blocked/);
});

test("the network guard blocks raw sockets to other hosts and lets loopback through", async () => {
  assert.throws(() => net.connect({ host: "example.com", port: 443 }), NetworkBlockedError);
  assert.throws(() => net.connect(80, "93.184.215.14"), NetworkBlockedError);

  const server = createServer((_req, res) => res.end("local"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as net.AddressInfo;
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "local");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("the shims re-export @omega/core/testing: one guard, one error class, and fixture names on top", async () => {
  const core = await import("@omega/core/testing");
  const noNetwork = await import("./no-network.ts");
  const replay = await import("./replay-fetch.ts");
  assert.equal(noNetwork.NetworkBlockedError, core.NetworkBlockedError);
  assert.equal(noNetwork.installNetworkGuard, core.installNetworkGuard);
  assert.equal(replay.viewRequest, core.viewRequest);
  assert.equal(core.networkGuardInstalled(), true, "importing replay-fetch.ts installs the guard");
  assert.equal(replay.loadFixture("openai/tool-call").exchanges.length, 2);
  assert.throws(() => replay.loadFixture("openai/no-such-fixture"), /no-such-fixture\.json/);
});

test("vendorEndpoint puts azure: on the docs' resource, with the provider's default api-version", () => {
  assert.equal(
    vendorEndpoint(MODELS.azure).url,
    "https://my-resource.openai.azure.com/openai/deployments/my-gpt-4o/chat/completions?api-version=2024-10-21"
  );
});
