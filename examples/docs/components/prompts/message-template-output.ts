// The output block under the user-template example: runs message-template.ts against a recorded
// OpenAI reply (no key, no network) and prints the pinned version, the message sent and the answer.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { reply } from "./replies.ts";
import { main as example } from "./message-template.ts";

export async function main(): Promise<string[]> {
  const { result, requests } = await withReplay({ exchanges: [reply("billing")] }, example);
  return [
    `pinned: version ${result.pinned.version}, tags ${JSON.stringify(result.pinned.tags)}`,
    `user message sent: ${JSON.stringify(requests[0]!.view.messages[0]!.text)}`,
    `answer: ${String(result.result.content)}`
  ];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
