// Where the requests go and how they authenticate: an internal gateway that takes a short-lived
// token and a routing header.
import { chatCompletionsModel, runAgent } from "@omega/core";

export async function main(getToken: () => Promise<string>) {
  const gateway = chatCompletionsModel({
    id: "gateway", // (1)
    baseUrl: "https://llm.internal.example/v1", // (2)
    model: "qwen2.5-7b-instruct", // (3)
    token: getToken, // (4)
    defaultHeaders: { "x-team": "support" } // (5)
  });

  const ask = (question: string) =>
    runAgent(
      { name: "Helper", instructions: "Answer in one sentence.", model: gateway.id },
      question,
      { providers: [gateway] }
    );
  return [await ask("Capital of Portugal?"), await ask("Capital of Spain?")];
}

if (process.argv[1] === import.meta.filename) {
  await main(async () => process.env.MY_GATEWAY_TOKEN ?? "");
}
