// A provider is any object with an id, the modalities it accepts and generate(). This one calls an
// in-house model service with its own JSON API.
import { messageToText, runAgent, type ModelProvider } from "@omega/core";

export function inHouseModel(baseUrl: string): ModelProvider {
  return {
    id: "in-house", // (1)
    supports: ["text"], // (2)
    async generate(request) { // (3)
      const prompt = request.messages.map((m) => `${m.role}: ${messageToText(m)}`).join("\n");
      const response = await fetch(`${baseUrl}/generate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt }),
        ...(request.signal ? { signal: request.signal } : {}) // (4)
      });
      if (!response.ok) throw new Error(`in-house model failed: ${response.status}`); // (5)
      const body = (await response.json()) as { text: string; tokensIn: number; tokensOut: number };
      return {
        content: body.text,
        usage: { inputTokens: body.tokensIn, outputTokens: body.tokensOut } // (6)
      };
    }
  };
}

export async function main(baseUrl = "http://127.0.0.1:8787") {
  const model = inHouseModel(baseUrl);
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: model.id },
    "What is the capital of Portugal?",
    { providers: [model] }
  );
  console.log(result.content, result.usage);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
