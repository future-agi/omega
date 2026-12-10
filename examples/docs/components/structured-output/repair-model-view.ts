// The script behind the structured-output page's repair-turn block: runs repair.ts against a reply
// outside the enum and a fixed one, and prints the conversation the model received on each request.
// Both requests carry the same system prompt and format, so they are left out.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { reply } from "./replies.ts";
import { main as example } from "./repair.ts";

export const REPAIR_REPLIES = [reply('{"category":"feature"}', "01"), reply('{"category":"bug"}', "02")];

export async function main(): Promise<string[]> {
  const { requests } = await withReplay({ exchanges: REPAIR_REPLIES }, () => example());
  return requests.flatMap((request, index) => [
    ...(index > 0 ? [""] : []),
    `request ${index + 1}: ${request.view.model}`,
    ...request.view.messages.map((message) => `${message.role}: ${message.text}`)
  ]);
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
