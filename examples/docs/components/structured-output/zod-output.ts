// The output block under "Zod and Standard Schema": runs zod.ts against two recorded OpenAI replies
// (no key). The first passes the JSON Schema but fails Zod's refinement; the repair passes.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { reply } from "./replies.ts";
import { main as example } from "./zod.ts";

export const RECORDED = [
  reply('{"orderId":"A-1042","lines":[1250,3000],"totalCents":4000}', "01"),
  reply('{"orderId":"A-1042","lines":[1250,3000],"totalCents":4250}', "02")
];

export async function main(): Promise<string[]> {
  const { result, requests } = await withReplay({ exchanges: RECORDED }, example);
  return [
    `repair turn: ${requests[1]!.view.messages.at(-1)!.text.split("\n")[0]}`,
    `refund: ${JSON.stringify(result.refund)}`,
    `repairs: ${result.repairs}`
  ];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
