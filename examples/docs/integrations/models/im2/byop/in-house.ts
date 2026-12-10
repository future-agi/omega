// The minimal example on integrations/models/bring-your-own-provider: an adapter for an in-house model
// service with its own JSON API, an agent run on it, and the conformance kit's verdict.
import { messageToText, runAgent } from "@omega/core";
import {
  createOmegaModelProviderAdapter,
  runOmegaModelProviderConformanceKit
} from "@omega/model-provider-adapter";

interface GenerateReply {
  readonly text: string;
  readonly tokens: { readonly prompt: number; readonly generated: number };
}

export function inHouseModel(baseUrl: string, apiKey: string) {
  return createOmegaModelProviderAdapter({
    id: "in-house:support-7b", // (1)
    supports: ["text"],
    providerKind: "in-house-generate", // (2)
    providerModel: "support-7b",
    credentialRef: "IN_HOUSE_API_KEY",
    async generate({ request }) { // (3)
      const prompt = request.messages.map((m) => `${m.role}: ${messageToText(m)}`).join("\n");
      const response = await fetch(`${baseUrl}/generate`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: "support-7b", prompt }),
        ...(request.signal ? { signal: request.signal } : {})
      });
      if (!response.ok) throw new Error(`in-house model failed: ${response.status}`); // (4)
      const body = (await response.json()) as GenerateReply;
      return {
        content: body.text,
        usage: { inputTokens: body.tokens.prompt, outputTokens: body.tokens.generated } // (5)
      };
    }
  });
}

export async function main(live = false) {
  const apiKey = process.env.IN_HOUSE_API_KEY ?? "";
  const model = inHouseModel("https://llm.internal.example/v1", apiKey);
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: model.id }, // (6)
    "What is the capital of Portugal?",
    { providers: [model] }
  );
  const kit = await runOmegaModelProviderConformanceKit({
    provider: model, // (7)
    live, // (8)
    redactionSecrets: [apiKey] // (9)
  });
  console.log(`answer: ${result.content}`);
  console.log(`kit: ${kit.status}, ready: ${kit.ready}`);
  for (const gate of kit.report.gates) console.log(`  ${gate.id}: ${gate.status}`);
  return { result, kit };
}

if (process.argv[1] === import.meta.filename) await main(true);
