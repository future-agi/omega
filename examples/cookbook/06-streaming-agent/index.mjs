/**
 * Cookbook 06: a streaming agent. Print the answer while the model is still writing it.
 *
 * runAgent(..., { run: { onModelStreamEvent } }) calls your function with every model stream event as
 * it arrives: text deltas, tool calls, thinking summaries, and a completed event per model turn. The
 * runtime streams from any provider that has a stream() method.
 *
 *   Part 1: a scripted streaming model, to see the events and their order.
 *   Part 2: Vertex AI's native Gemini streaming endpoint (createVertexGeminiStreamingProvider), played
 *           by a fake fetch (fake-gemini-stream.mjs): thinking summaries, a tool call with its thought
 *           signature, then the answer in chunks.
 *   Part 3: the stream helpers on their own, without an agent.
 *
 * Keyless by default. With OMEGA_LIVE_MODEL=<vendor>:<model> part 1 runs on that model through the
 * shared live helper, capped at three calls. That helper hides stream() so it can count calls, so the live
 * run prints the answer without deltas. Parts 2 and 3 always run keyless.
 *
 *     node examples/cookbook/06-streaming-agent/index.mjs
 */
import { collectModelStream, createVertexGeminiStreamingProvider, EchoModelProvider, runAgent, streamModelResponse, tool } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, lastToolOutputs, liveModelName, liveOrScripted, scriptedModel } from "@omega/core/testing";
import { fakeGeminiStreamFetch } from "./fake-gemini-stream.mjs";

// 1. A tool, and an agent whose run hands every stream event to `onEvent`.
const FORECASTS = { lisbon: { forecast: "sunny", highC: 24 }, oslo: { forecast: "light rain", highC: 9 } };

export const getForecast = tool({
  name: "get_forecast",
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }) => ({ city, ...(FORECASTS[city.toLowerCase()] ?? { forecast: "unknown", highC: null }) })
});

export async function runPackingAgent({ model, onEvent, question = "What should I pack for Lisbon today?", ...runOptions }) {
  return runAgent(
    {
      name: "Packing helper",
      instructions: "Call get_forecast for the city, then give packing advice in one sentence.",
      model: model.id,
      tools: [getForecast]
    },
    question,
    { providers: [model], ...runOptions, ...(onEvent ? { run: { onModelStreamEvent: onEvent } } : {}) }
  );
}

// 2. What to do with each event. Deltas are printed as they arrive; a tool call and a thinking summary
//    get a line of their own. `context.turn` counts model calls in the run, from 0.
export function streamPrinter(write = (text) => process.stdout.write(text)) {
  const kinds = [];
  let midLine = false;
  const onEvent = (event, context) => {
    kinds.push(event.kind);
    if (event.kind === "model.stream.delta" && typeof event.content === "string") {
      write(event.content);
      midLine = true;
    } else if (event.kind === "model.stream.reasoning") {
      write(`[thinking] ${event.content}\n`);
    } else if (event.kind === "model.stream.tool_call") {
      write(`[turn ${context.turn}] ${event.toolCall.name} ${JSON.stringify(event.toolCall.arguments)}\n`);
    } else if (event.kind === "model.stream.completed" && midLine) {
      write("\n");
      midLine = false;
    }
  };
  return { onEvent, kinds };
}

// 3. Part 1's model: a scripted provider with a stream() method, which yields the reply word by word
//    (scriptedModel's stream option, from @omega/core/testing). Live, the live model; it has no stream().
export function createScriptedModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-packing",
      stream: true,
      turns: [
        { content: "", toolCalls: [{ id: "call_1", name: "get_forecast", arguments: { city: "Lisbon" } }] },
        (request) => {
          const [weather] = lastToolOutputs(request);
          return { content: `${weather.output.city} is ${weather.output.forecast} with a high of ${weather.output.highC}°C: pack sunglasses and a light jacket.` };
        }
      ]
    },
    maxCalls: 3
  });
}

// 4. Part 2's model: Gemini's native streaming endpoint. It streams tokens as they are produced and
//    reports thinking summaries on a separate channel. It takes a `serviceAccount` (see cookbook 05) or
//    a `tokenSource`; here a tokenSource returns a fake token. Thinking defaults to "high".
export const GEMINI_TURNS = [
  {
    thoughts: ["Packing advice depends on the weather, so check Oslo's forecast first."],
    functionCall: { name: "get_forecast", args: { city: "Oslo" }, thoughtSignature: "native-sig-1" },
    usage: { inputTokens: 88, outputTokens: 12, reasoningTokens: 40 }
  },
  (body) => {
    const weather = JSON.parse(body.contents.at(-1).parts[0].functionResponse.response.result);
    return {
      text: [`${weather.city} has ${weather.forecast} `, `and a high of ${weather.highC}°C: `, "pack a waterproof jacket."],
      usage: { inputTokens: 131, outputTokens: 17, reasoningTokens: 0 }
    };
  }
];

export function createNativeGeminiModel({ fetch, reasoningEffort } = {}) {
  return createVertexGeminiStreamingProvider({
    project: "demo-project",
    location: "global",
    model: "gemini-3.5-flash",
    tokenSource: async () => "fake-access-token",
    fetch,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {})
  });
}

// 5. Part 3: stream one model call without an agent. streamModelResponse yields the provider's events
//    (or, for a provider without stream(), a started and a completed event around one generate() call);
//    collectModelStream folds them into one response and passes each event to onEvent on the way.
export async function streamOnce(provider, prompt, onEvent) {
  return collectModelStream(streamModelResponse(provider, { messages: [{ role: "user", content: prompt }] }), { onEvent });
}

export function countKinds(kinds) {
  const counts = new Map();
  for (const kind of kinds) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return [...counts].map(([kind, count]) => `${kind.replace("model.stream.", "")}×${count}`).join(" ");
}

if (isMain(import.meta.url)) {
  console.log(`part 1: ${isLive() ? `${liveModelName()} (shared live helper)` : "a scripted streaming model"}`);
  const scripted = streamPrinter();
  const first = await runPackingAgent({ model: createScriptedModel(), onEvent: scripted.onEvent, ...(isLive() ? { maxTurns: 1 } : {}) });
  if (scripted.kinds.length === 0) console.log(`(no stream events: this provider has no stream(), so the runtime called generate())\n${first.content}`);
  console.log(`events: ${countKinds(scripted.kinds) || "none"}`);

  console.log("\npart 2: Vertex AI's native Gemini stream (fake fetch)");
  const fetch = fakeGeminiStreamFetch({ turns: GEMINI_TURNS });
  const native = streamPrinter();
  const second = await runPackingAgent({ model: createNativeGeminiModel({ fetch }), onEvent: native.onEvent, question: "What should I pack for Oslo today?" });
  console.log(`events: ${countKinds(native.kinds.filter((kind) => kind !== "model.stream.raw"))} (+ raw×${native.kinds.filter((kind) => kind === "model.stream.raw").length})`);
  console.log(`usage: ${JSON.stringify(second.usage)}`);
  console.log(`wire: POST ${fetch.calls[0].url}`);

  console.log("\npart 3: the helpers without an agent");
  const kinds = [];
  const echoed = await streamOnce(new EchoModelProvider(), "hello", (event) => kinds.push(event.kind));
  console.log(`echo (no stream()): ${kinds.join(", ")} -> ${echoed.content}`);
}
