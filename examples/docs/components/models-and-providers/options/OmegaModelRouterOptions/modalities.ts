// Routes are filtered by modality before any policy ranks them. A route that cannot take something
// the request contains, such as an image, is skipped; `modalities` on a route narrows what it takes.
import { chatCompletionsModel, echoModel, modelRouter, runAgent, type ContentPart } from "@omega/core";

export async function main(input: string | ContentPart[]) {
  const router = modelRouter({
    id: "picker",
    providers: [
      echoModel("text-only"), // (1)
      {
        provider: chatCompletionsModel({
          id: "vision",
          baseUrl: "https://llm.internal.example/v1",
          model: "qwen2.5-vl-7b-instruct"
        }),
        modalities: ["text", "image"] // (2)
      }
    ]
  });
  return runAgent(
    { name: "Describer", instructions: "Describe what you are given.", model: router.id },
    input,
    { providers: [router] }
  );
}

if (process.argv[1] === import.meta.filename) await main("Say hello.");
