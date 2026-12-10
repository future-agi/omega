/**
 * Cookbook 05: an agent on the house model, Gemini on Vertex AI, authenticated with a service account.
 *
 * createVertexGeminiProvider turns a service-account key into a model provider. It mints Google access
 * tokens from the key (an RS256-signed JWT exchanged at Google's token endpoint, cached until shortly
 * before expiry) and calls Gemini through Vertex AI's OpenAI-compatible endpoint. It also replays
 * Gemini's thought signatures on tool turns, which Gemini 3.x requires.
 *
 * Keyless by default: a key generated on the spot stands in for yours, and a fake `fetch` plays
 * Google's token and chat endpoints (fake-vertex.mjs), so nothing leaves the machine. With
 * OMEGA_LIVE_VERTEX=1 (and OMEGA_VERTEX_CREDS) it runs on the real Gemini, capped at three model calls.
 *
 *     node examples/cookbook/05-vertex-house-model/index.mjs
 */
import { readFileSync } from "node:fs";
import { createVertexGeminiProvider, requireVertexCredentialsPath, runAgent, tool } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { createLiveModel, liveModelSpec, withCallBudget } from "@omega/core/testing";
import { demoServiceAccount, fakeVertexFetch } from "./fake-vertex.mjs";

// 1. A tool: currency conversion at fixed rates.
const EUR_PER_UNIT = { USD: 0.92, GBP: 1.17, JPY: 0.0062 };

export const convertToEur = tool({
  name: "convert_to_eur",
  description: "Convert an amount of money to euros at today's rate.",
  inputSchema: { amount: { type: "number", minimum: 0 }, currency: { type: "string", enum: Object.keys(EUR_PER_UNIT) } },
  execute: ({ amount, currency }) => ({
    amount,
    currency,
    rate: EUR_PER_UNIT[currency],
    eur: Math.round(amount * EUR_PER_UNIT[currency] * 100) / 100
  })
});

// 2. The house-model provider. `serviceAccount` is the parsed key file; the provider mints and caches
//    tokens from it. `location: "global"` is where Gemini 3.x is served. `reasoningEffort` defaults to
//    "high" (full thinking); "" turns thinking off. `fetch` is only for tests and proxies.
export function houseModel({ serviceAccount, project, location = "global", model = "gemini-3.5-flash", reasoningEffort, fetch }) {
  return createVertexGeminiProvider({
    serviceAccount,
    project,
    location,
    model,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(fetch ? { fetch } : {})
  });
}

// 3. Loading your key: requireVertexCredentialsPath checks OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA and
//    GOOGLE_APPLICATION_CREDENTIALS, in that order, and fails when none names a readable file.
export function loadServiceAccount(env = process.env) {
  const key = JSON.parse(readFileSync(requireVertexCredentialsPath(env), "utf8"));
  if (typeof key.client_email !== "string" || typeof key.private_key !== "string") {
    throw new Error("That file is not a service-account key: client_email or private_key is missing.");
  }
  return key;
}

// 4. Keyless: Gemini's replies, scripted. Turn 1 calls the tool and carries a thought signature, the
//    way Gemini 3.x marks its function calls. Turn 2 answers from the tool result it was sent.
export const VERTEX_TURNS = [
  {
    toolCalls: [{ id: "call_1", name: "convert_to_eur", arguments: { amount: 250, currency: "USD" }, thoughtSignature: "sig-convert-1" }],
    usage: { inputTokens: 120, outputTokens: 24 }
  },
  (body) => {
    const converted = JSON.parse(body.messages.at(-1).content);
    return {
      content: `${converted.amount} ${converted.currency} is ${converted.eur.toFixed(2)} EUR at ${converted.rate} EUR per ${converted.currency}.`,
      usage: { inputTokens: 171, outputTokens: 19 }
    };
  }
];

// 5. The model for this run: the real Gemini when live (createLiveModel from @omega/core/testing builds the
//    same provider from the same key-file variables, thinking off, three calls at most), else the fake Google.
export function createModel() {
  const live = liveModelSpec();
  if (live !== undefined) return { model: withCallBudget(createLiveModel(live), { maxCalls: 3 }), runOptions: { maxTurns: 1 } };
  const { key, publicKey } = demoServiceAccount();
  const fetch = fakeVertexFetch({ turns: VERTEX_TURNS });
  return { model: houseModel({ serviceAccount: key, project: key.project_id, fetch }), fetch, key, publicKey, runOptions: {} };
}

// 6. The agent. Its `model` is the provider's id, "vertex:gemini-3.5-flash".
export async function runConverter({ model, question = "What is 250 USD in euros?", ...runOptions }) {
  return runAgent(
    {
      name: "Currency converter",
      instructions: "Convert money with convert_to_eur, never by yourself, then answer in one sentence.",
      model: model.id,
      tools: [convertToEur]
    },
    question,
    { providers: [model], ...runOptions }
  );
}

if (isMain(import.meta.url)) {
  const { model, fetch, runOptions } = createModel();
  const result = await runConverter({ model, ...runOptions });
  console.log("provider:", model.id);
  console.log("answer:", result.content);
  for (const call of result.toolResults) {
    console.log(`tool ${call.name} ok=${call.ok} ->`, JSON.stringify(call.content));
  }
  console.log("usage:", JSON.stringify(result.usage ?? null));
  for (const call of fetch?.calls ?? []) {
    if (!call.url.includes("/chat/completions")) {
      console.log(`wire: POST ${call.url} (token exchange)`);
      continue;
    }
    const replayed = call.body.messages.flatMap((message) => message.tool_calls ?? []).map((toolCall) => toolCall.extra_content?.google?.thought_signature);
    console.log(
      `wire: POST ${call.url} model=${call.body.model} reasoning_effort=${call.body.reasoning_effort}` +
        (replayed.length > 0 ? ` replayed_signature=${replayed.join(",")}` : "")
    );
  }
}
