// The "Check that it works" command of the how-to "Run the cookbook on your provider". For several
// OMEGA_LIVE_MODEL values it builds the model the cookbook's live mode builds (createLiveModel behind
// withCallBudget, from @omega/core/testing) with a placeholder key, and runs recipe 01 on it: the
// vendors' real provider code against recorded replies in each vendor's wire format, and a Chat
// Completions server on 127.0.0.1 for openai-compatible. Nothing leaves the machine.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import type { ModelProvider, RunOutput } from "@omega/core";
import {
  createLiveModel,
  replyExchange,
  startFakeOpenAIServer,
  withCallBudget,
  withReplay,
  type RecordedRequest
} from "@omega/core/testing";
import { MODEL_KEY_ENV, MODELS, type ModelVendor } from "../../../_shared/models.ts";

interface FirstAgent {
  runFirstAgent(options: { model: ModelProvider }): Promise<RunOutput>;
}

// The cookbook is plain JavaScript; load the recipe by URL so the type-check does not follow it.
const load = async <T>(path: string) => (await import(new URL(path, import.meta.url).href)) as T;
const recipe = await load<FirstAgent>("../../../../cookbook/01-first-agent/index.mjs");

export const ANSWER = "In Lisbon today: sunny, 24 degrees.";
export const VENDORS: readonly ModelVendor[] = ["openai", "anthropic", "groq"];
export const LOCAL_SPEC = "openai-compatible:qwen2.5:7b-instruct";
export const UNKEYED: ModelVendor = "mistral";

/** The model recipe 01's live mode builds for `spec`: createLiveModel, capped at two calls. */
function liveModel(env: NodeJS.ProcessEnv) {
  const model = createLiveModel(String(env.OMEGA_LIVE_MODEL), { env });
  return withCallBudget(model, { maxCalls: 2, label: "01-first-agent" });
}

function weatherExchanges(model: string) {
  // Anthropic's own endpoint adds the web_search and web_fetch server tools by default.
  const tools = model.startsWith("anthropic:") ? ["get_weather", "web_search", "web_fetch"] : ["get_weather"];
  return [
    replyExchange(model, {
      id: "w1",
      toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Lisbon" } }]
    }, { tools, userIncludes: ["What's the weather in Lisbon today?"] }),
    replyExchange(model, { id: "w2", text: ANSWER }, { toolResultIncludes: ["sunny, 24 degrees"] })
  ];
}

/** Recipe 01 on one vendor, with a placeholder in that vendor's key variable only. */
export async function runOnVendor(vendor: ModelVendor) {
  const env = { OMEGA_LIVE_MODEL: MODELS[vendor], [MODEL_KEY_ENV[vendor]]: "placeholder-key" };
  return withReplay({ exchanges: weatherExchanges(MODELS[vendor]) }, () =>
    recipe.runFirstAgent({ model: liveModel(env) })
  );
}

/** Recipe 01 on a local Chat Completions server, reached through OMEGA_LIVE_BASE_URL. */
export async function runOnLocalServer() {
  const server = await startFakeOpenAIServer({
    turns: [
      { toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Lisbon" } }] },
      { content: ANSWER }
    ]
  });
  try {
    const env = { OMEGA_LIVE_MODEL: LOCAL_SPEC, OMEGA_LIVE_BASE_URL: server.baseUrl };
    const result = await recipe.runFirstAgent({ model: liveModel(env) });
    return { result, requests: server.requests };
  } finally {
    await server.close();
  }
}

/** Recipe 01 with a vendor named but its key variable unset: refused before any request. */
export async function runWithoutKey(vendor: ModelVendor = UNKEYED) {
  const { result: message, requests } = await withReplay({ exchanges: [] }, async () => {
    try {
      await recipe.runFirstAgent({ model: liveModel({ OMEGA_LIVE_MODEL: MODELS[vendor] }) });
      return "ran";
    } catch (error) {
      return (error as Error).message;
    }
  });
  return { message, requests };
}

const keyHeader = (request: RecordedRequest) =>
  ["authorization", "x-api-key"].find((name) => request.headers[name] === "<redacted>") ?? "no";

export async function main() {
  for (const vendor of VENDORS) {
    const { result, requests } = await runOnVendor(vendor);
    console.log(`OMEGA_LIVE_MODEL=${MODELS[vendor]} with ${MODEL_KEY_ENV[vendor]} set`);
    console.log(`  ${requests.length} calls to ${requests[0]!.url}, key in the ${keyHeader(requests[0]!)} header`);
    console.log(`  answer: ${result.content}`);
  }
  const local = await runOnLocalServer();
  const auth = local.requests[0]!.headers.authorization === undefined ? "no key" : "a key";
  console.log(`OMEGA_LIVE_MODEL=${LOCAL_SPEC} with OMEGA_LIVE_BASE_URL set`);
  console.log(`  ${local.requests.length} calls to <OMEGA_LIVE_BASE_URL>/chat/completions, ${auth}`);
  console.log(`  answer: ${local.result.content}`);
  const refused = await runWithoutKey();
  console.log(`OMEGA_LIVE_MODEL=${MODELS[UNKEYED]} with no key: ${refused.requests.length} calls`);
  console.log(`  ${refused.message}`);
}

if (process.argv[1] === import.meta.filename) await main();
