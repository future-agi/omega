// The chat-model example kept as a chain. The prompt template, the model and the output parser are
// three steps joined with .pipe, and the chain has invoke and batch, as it does in LangChain.
import {
  chatPromptRunnable,
  chatPromptTemplate,
  createProviderFromModel,
  modelRunnable,
  parserRunnable
} from "@omega/core";

export async function main() {
  const chain = chatPromptRunnable(
    chatPromptTemplate([
      ["system", "You are a helpful assistant."],
      ["user", "Explain {topic} in one sentence."]
    ])
  )
    .pipe(modelRunnable(createProviderFromModel("openai:gpt-4o-mini")))
    .pipe(parserRunnable());

  const single = await chain.invoke({ topic: "why parrots talk" });
  const batch = await chain.batch(
    [{ topic: "why parrots have colorful feathers" }, { topic: "how airplanes fly" }],
    { maxConcurrency: 2 }
  );

  for (const text of [single, ...batch]) console.log(text);
  return { single, batch };
}

if (process.argv[1] === import.meta.filename) await main();
