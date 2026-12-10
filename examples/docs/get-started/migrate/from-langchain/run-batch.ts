// "Migrate from LangChain": runBatch, the port of .batch(inputs, { maxConcurrency }, { returnExceptions }).
import { agent, createOmega, createProviderFromModel } from "@omega/core";

const app = createOmega({
  providers: [createProviderFromModel("openai:gpt-4o-mini")],
  agents: [agent({ name: "Explainer", instructions: "You are a helpful assistant.", model: "openai:gpt-4o-mini", tools: [] })]
});

import { runBatch } from "@omega/core";

const topics = ["why parrots talk", "how airplanes fly", "why the sky is blue"];
const slots = await runBatch(app, topics.map((topic) => `Explain ${topic} in one sentence.`), {
  concurrency: 2,
  returnExceptions: true
});
for (const slot of slots) console.log(slot.ok ? slot.output.content : `failed: ${String(slot.error)}`);
