// A chat model called directly (model.invoke, model.batch), ported. Omega has no chat-model object:
// the model is called through an agent with no tools, which makes one model call per run. A prompt
// template becomes a function that builds the input, and the output parser is result.content.
import { agent, createOmega, createProviderFromModel } from "@omega/core";

const explain = (topic: string) => `Explain ${topic} in one sentence.`; // (1)

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Explainer",
        instructions: "You are a helpful assistant.", // (2)
        model: "openai:gpt-4o-mini",
        tools: [] // (3)
      })
    ]
  });

  const single = await app.run(explain("why parrots talk")); // (4)
  const topics = ["why parrots have colorful feathers", "how airplanes fly"];
  const batch = await Promise.all(topics.map((topic) => app.run(explain(topic)))); // (5)

  for (const result of [single, ...batch]) console.log(result.content);
  const usage = single.usage; // (6)
  console.log(
    `usage: ${usage?.inputTokens} in, ${usage?.outputTokens} out, ${usage?.totalTokens} total`
  );
  return { single, batch };
}

if (process.argv[1] === import.meta.filename) await main();
