// The output block under "Citations and search results": runs citations.ts against two recorded
// Anthropic replies and prints the search_result blocks as the provider sent them.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./citations.ts";

export const ANSWER = "About 14 days.";

type Block = { type: string; content?: unknown };

export async function main(): Promise<string[]> {
  const print = console.log;
  console.log = () => {};
  try {
    const { result, requests } = await withReplay(
      {
        exchanges: [
          replyExchange(MODELS.anthropic, { toolCalls: [{ id: "toolu_01", name: "lookup", arguments: {} }] }),
          replyExchange(MODELS.anthropic, { text: ANSWER })
        ]
      },
      () => example(MODELS.anthropic)
    );
    const messages = requests[1]!.body.messages as { role: string; content: Block[] }[];
    const user = messages[0]!.content.find((block) => block.type === "search_result")!;
    const toolResult = messages[2]!.content.find((block) => block.type === "tool_result")!;
    return [
      `answer: ${result.content}`,
      "search_result in the user message:",
      ...JSON.stringify(user, null, 2).split("\n"),
      "search_result in the tool result:",
      ...JSON.stringify((toolResult.content as Block[]).find((block) => block.type === "search_result"), null, 2).split("\n")
    ];
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
