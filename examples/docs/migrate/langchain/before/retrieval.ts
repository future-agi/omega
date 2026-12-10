// Before (LangChain.js v1): load, split, embed and search a document, with the search as a tool the
// agent calls, for "Retrieval" on docs/public-docs/get-started/migrate/from-langchain.md. Written
// for that page, not copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against https://docs.langchain.com/oss/javascript/langchain/knowledge-base
// and https://docs.langchain.com/oss/javascript/langchain/rag

import { readFile } from "node:fs/promises";
import { createAgent, tool } from "langchain";
import { Document } from "@langchain/core/documents";
import { MemoryVectorStore } from "@langchain/classic/vectorstores/memory";
import { OpenAIEmbeddings } from "@langchain/openai";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import * as z from "zod";

export async function main() {
  const text = await readFile("travel-policy.md", "utf8");
  const docs = [new Document({ pageContent: text, metadata: { source: "travel-policy.md" } })];
  const splitter = new RecursiveCharacterTextSplitter({ chunkSize: 200, chunkOverlap: 0 });
  const chunks = await splitter.splitDocuments(docs);

  const vectorStore = new MemoryVectorStore(new OpenAIEmbeddings());
  await vectorStore.addDocuments(chunks);

  const retrieve = tool(
    async ({ query }) => {
      const hits = await vectorStore.similaritySearch(query, 2);
      return hits.map((hit) => hit.pageContent).join("\n\n");
    },
    {
      name: "retrieve",
      description: "Retrieve travel policy passages related to a query.",
      schema: z.object({ query: z.string() })
    }
  );

  const agent = createAgent({
    model: "openai:gpt-4o-mini",
    systemPrompt: "Answer travel questions from what the retrieve tool returns.",
    tools: [retrieve]
  });
  const result = await agent.invoke({
    messages: [{ role: "user", content: "How much can I spend on a hotel night?" }]
  });
  console.log(`${chunks.length} chunks`);
  console.log(`answer: ${result.messages.at(-1)?.content}`);
  return result;
}
