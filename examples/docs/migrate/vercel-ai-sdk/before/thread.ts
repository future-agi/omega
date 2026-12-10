// Before (AI SDK 7): a conversation kept as ModelMessage arrays, one per thread, for "Conversation
// history" on docs/public-docs/get-started/migrate/from-vercel-ai-sdk.md. Written for that page,
// not copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against https://ai-sdk.dev/docs/foundations/prompts and
// https://ai-sdk.dev/docs/reference/ai-sdk-core/generate-text (responseMessages)

import { openai } from "@ai-sdk/openai";
import { generateText, type ModelMessage } from "ai";

export async function main() {
  const threads = new Map<string, ModelMessage[]>();

  async function ask(threadId: string, question: string) {
    const messages: ModelMessage[] = [
      ...(threads.get(threadId) ?? []),
      { role: "user", content: question }
    ];
    const result = await generateText({
      model: openai("gpt-4o-mini"),
      instructions: "Be brief.",
      messages
    });
    threads.set(threadId, [...messages, ...result.responseMessages]);
    return result.text;
  }

  const answers = [
    await ask("1", "Hi! My name is Bob."),
    await ask("1", "What's my name?"),
    await ask("2", "What's my name?")
  ];
  for (const answer of answers) console.log(answer);
  return { answers, threads };
}
