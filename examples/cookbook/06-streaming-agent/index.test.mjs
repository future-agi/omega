// Keyless test for cookbook 06. Run: node --test examples/cookbook/06-streaming-agent/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { OMEGA_HANDOFF_TOOL_NAME, EchoModelProvider, agent, createOmega, createVertexGeminiStreamingProvider } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { fakeGeminiStreamFetch } from "./fake-gemini-stream.mjs";
import { GEMINI_TURNS, createNativeGeminiModel, createScriptedModel, runPackingAgent, streamOnce, streamPrinter } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const LISBON = "Lisbon is sunny with a high of 24°C: pack sunglasses and a light jacket.";
const OSLO = "Oslo has light rain and a high of 9°C: pack a waterproof jacket.";

/** Record every event as [kind, turn, text]; `text` is the delta, the reasoning or the tool name. */
function recorder() {
  const events = [];
  const onEvent = (event, context) => {
    events.push([event.kind, context.turn, event.toolCall?.name ?? (typeof event.content === "string" ? event.content : undefined)]);
  };
  return { events, onEvent };
}

test("part 1: events arrive in order, turn by turn, and the deltas add up to the answer", async () => {
  const model = createScriptedModel();
  const { events, onEvent } = recorder();
  const result = await runPackingAgent({ model, onEvent });

  assert.equal(model.calls, 2);
  assert.equal(result.content, LISBON);
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.content]), [["get_forecast", { city: "Lisbon", forecast: "sunny", highC: 24 }]]);

  // Turn 0 streams no text, only the tool call; turn 1 streams the answer.
  assert.deepEqual(events.filter(([, turn]) => turn === 0), [
    ["model.stream.started", 0, undefined],
    ["model.stream.tool_call", 0, "get_forecast"],
    ["model.stream.completed", 0, undefined]
  ]);
  const turn1 = events.filter(([, turn]) => turn === 1);
  assert.equal(turn1[0][0], "model.stream.started");
  assert.equal(turn1.at(-1)[0], "model.stream.completed");
  const deltas = turn1.filter(([kind]) => kind === "model.stream.delta").map(([, , text]) => text);
  assert.equal(deltas.length, 14);
  assert.equal(deltas.join(""), result.content);
});

test("streamPrinter writes the deltas as they come, and a line per tool call", async () => {
  let written = "";
  const printer = streamPrinter((text) => (written += text));
  await runPackingAgent({ model: createScriptedModel(), onEvent: printer.onEvent });
  assert.equal(written, `[turn 0] get_forecast {"city":"Lisbon"}\n${LISBON}\n`);
});

test("part 2: Vertex's native stream gives thinking, a signed tool call, answer chunks and usage", async () => {
  const fetch = fakeGeminiStreamFetch({ turns: GEMINI_TURNS });
  const model = createNativeGeminiModel({ fetch });
  const { events, onEvent } = recorder();
  const result = await runPackingAgent({ model, onEvent, question: "What should I pack for Oslo today?" });

  assert.equal(model.id, "vertex:gemini-3.5-flash");
  assert.equal(result.content, OSLO);
  const visible = events.filter(([kind]) => kind !== "model.stream.raw");
  assert.deepEqual(visible, [
    ["model.stream.started", 0, undefined],
    ["model.stream.reasoning", 0, "Packing advice depends on the weather, so check Oslo's forecast first."],
    ["model.stream.tool_call", 0, "get_forecast"],
    ["model.stream.completed", 0, undefined],
    ["model.stream.started", 1, undefined],
    ["model.stream.delta", 1, "Oslo has light rain "],
    ["model.stream.delta", 1, "and a high of 9°C: "],
    ["model.stream.delta", 1, "pack a waterproof jacket."],
    ["model.stream.completed", 1, undefined]
  ]);
  // The thinking summary never becomes part of the answer; its token count is reported separately.
  assert.equal(result.content.includes("Packing advice depends"), false);
  assert.deepEqual(result.usage, { inputTokens: 219, outputTokens: 29, reasoningTokens: 40, totalTokens: 288 });

  // The wire: the native endpoint, thinking at HIGH, the tool declared, the signature replayed.
  const [first, second] = fetch.calls;
  assert.equal(first.url, "https://aiplatform.googleapis.com/v1/projects/demo-project/locations/global/publishers/google/models/gemini-3.5-flash:streamGenerateContent?alt=sse");
  assert.equal(first.headers.authorization, "Bearer fake-access-token");
  assert.equal(first.headers.accept, "text/event-stream");
  assert.deepEqual(first.body.generationConfig, { thinkingConfig: { thinkingLevel: "HIGH" } });
  assert.deepEqual(first.body.tools[0].functionDeclarations.map((declaration) => declaration.name), ["get_forecast"]);
  assert.equal(first.body.systemInstruction.parts[0].text.includes("Call get_forecast for the city"), true);
  assert.deepEqual(second.body.contents.map((content) => content.role), ["user", "model", "user"]);
  assert.deepEqual(second.body.contents[1].parts, [{ functionCall: { name: "get_forecast", args: { city: "Oslo" } }, thoughtSignature: "native-sig-1" }]);
  const response = second.body.contents[2].parts[0].functionResponse;
  assert.equal(response.name, "get_forecast");
  assert.deepEqual(JSON.parse(response.response.result), { city: "Oslo", forecast: "light rain", highC: 9 });
});

test("the streaming provider takes a tokenSource instead of a serviceAccount, and refuses to start with neither", () => {
  // Part 2 authenticates with a tokenSource alone (the Bearer header above); a serviceAccount is the other option.
  assert.throws(
    () => createVertexGeminiStreamingProvider({ project: "demo-project", location: "global", model: "gemini-3.5-flash" }),
    { message: "createVertexGeminiStreamingProvider needs a serviceAccount or a tokenSource to authenticate with Vertex." }
  );
});

test("reasoningEffort '' on the streaming provider turns thinking off with a zero budget", async () => {
  const fetch = fakeGeminiStreamFetch({ turns: [{ text: ["ok"] }] });
  const model = createNativeGeminiModel({ fetch, reasoningEffort: "" });
  const result = await runPackingAgent({ model, question: "hi" });
  assert.equal(result.content, "ok");
  assert.deepEqual(fetch.calls[0].body.generationConfig, { thinkingConfig: { thinkingBudget: 0 } });
});

test("a provider without stream() still gets started, its whole reply as one delta, and completed; streaming 'off' silences a streaming one; 'required' refuses", async () => {
  // Same script, no stream(): the runtime calls generate() and reports each call as started, one delta
  // with the whole reply (when it has text), and completed.
  const plain = scriptedModel({
    id: "plain",
    turns: [{ content: "", toolCalls: [{ id: "c1", name: "get_forecast", arguments: { city: "Oslo" } }] }, "Pack a waterproof jacket."]
  });
  const quiet = recorder();
  const result = await runPackingAgent({ model: plain, onEvent: quiet.onEvent });
  assert.equal(result.content, "Pack a waterproof jacket.");
  assert.deepEqual(quiet.events, [
    ["model.stream.started", 0, undefined],
    ["model.stream.completed", 0, undefined],
    ["model.stream.started", 1, undefined],
    ["model.stream.delta", 1, "Pack a waterproof jacket."],
    ["model.stream.completed", 1, undefined]
  ]);

  const off = recorder();
  const offResult = await runPackingAgent({ model: createScriptedModel(), onEvent: off.onEvent, streaming: "off" });
  assert.equal(offResult.content, LISBON);
  assert.deepEqual(off.events, []);

  const refused = scriptedModel({ id: "plain-2", turns: ["never sent"] });
  await assert.rejects(runPackingAgent({ model: refused, streaming: "required" }), /Model provider plain-2 does not support streaming\./);
  assert.equal(refused.calls, 0);
});

test("the callback also receives a handoff target's stream when app.run routes the handoff (F-063)", async () => {
  const triage = scriptedModel({
    id: "triage-model",
    stream: true,
    turns: [{ content: "", toolCalls: [{ id: "h1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "packer", reason: "packing question" } }] }]
  });
  const packer = scriptedModel({ id: "packer-model", stream: true, turns: ["Pack a scarf."] });
  const app = createOmega({
    providers: [triage, packer],
    agents: [
      agent({ name: "Triage", instructions: "Route packing questions to the packer.", model: "triage-model", handoffs: ["packer"] }),
      agent({ name: "Packer", instructions: "Give packing advice.", model: "packer-model" })
    ]
  });
  const { events, onEvent } = recorder();
  const output = await app.run("What should I pack?", { maxHandoffs: 1, onModelStreamEvent: onEvent });
  assert.equal(output.agentId, "packer");
  assert.equal(output.content, "Pack a scarf.");
  assert.deepEqual(events.filter(([kind]) => kind === "model.stream.delta").map(([, , text]) => text), ["Pack ", "a ", "scarf."]);
});

test("part 3: the helpers work without an agent, and fall back to generate() for a provider without stream()", async () => {
  const kinds = [];
  const echoed = await streamOnce(new EchoModelProvider(), "hello", (event) => kinds.push([event.kind, event.metadata?.fallback ?? false]));
  assert.equal(echoed.content, "Echo: hello");
  assert.deepEqual(kinds, [["model.stream.started", false], ["model.stream.completed", true]]);

  const deltas = [];
  const streamed = await streamOnce(scriptedModel({ id: "s", stream: true, turns: ["one two three"] }), "count", (event) => {
    if (event.kind === "model.stream.delta") deltas.push(event.content);
  });
  assert.deepEqual(deltas, ["one ", "two ", "three"]);
  assert.equal(streamed.content, "one two three");
});

test("node examples/cookbook/06-streaming-agent/index.mjs streams all three parts", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^\[turn 0\] get_forecast \{"city":"Lisbon"\}$/m);
  assert.match(run.stdout, new RegExp(`^${LISBON}$`, "m"));
  assert.match(run.stdout, /^events: started×2 tool_call×1 completed×2 delta×14$/m);
  assert.match(run.stdout, /^\[thinking\] Packing advice depends on the weather, so check Oslo's forecast first\.$/m);
  assert.match(run.stdout, new RegExp(`^${OSLO}$`, "m"));
  assert.match(run.stdout, /^events: started×2 reasoning×1 tool_call×1 completed×2 delta×3 \(\+ raw×5\)$/m);
  assert.match(run.stdout, /^echo \(no stream\(\)\): model\.stream\.started, model\.stream\.completed -> Echo: hello$/m);
});
