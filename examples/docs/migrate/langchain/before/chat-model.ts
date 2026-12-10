// Before (LangChain.js v1): a chat model called directly, through a prompt template and an output
// parser, for "Chat models" on docs/public-docs/get-started/migrate/from-langchain.md. Written for
// that page, not copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against https://docs.langchain.com/oss/javascript/langchain/models
// and https://reference.langchain.com/javascript/langchain-core/prompts/ChatPromptTemplate

import { initChatModel } from "langchain";
import { ChatPromptTemplate } from "@langchain/core/prompts";
import { StringOutputParser } from "@langchain/core/output_parsers";

export async function main() {
  const model = await initChatModel("openai:gpt-4o-mini");
  const prompt = ChatPromptTemplate.fromMessages([
    ["system", "You are a helpful assistant."],
    ["human", "Explain {topic} in one sentence."]
  ]);

  const single = await prompt.pipe(model).invoke({ topic: "why parrots talk" });
  const chain = prompt.pipe(model).pipe(new StringOutputParser());
  const batch = await chain.batch(
    [{ topic: "why parrots have colorful feathers" }, { topic: "how airplanes fly" }],
    { maxConcurrency: 2 }
  );

  for (const text of [single.text, ...batch]) console.log(text);
  const usage = single.usage_metadata;
  console.log(
    `usage: ${usage?.input_tokens} in, ${usage?.output_tokens} out, ${usage?.total_tokens} total`
  );
  return { single, batch };
}
