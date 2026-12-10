// The output block under "With tools": runs with-tools.ts against two recorded OpenAI replies (no
// key): a lookup_order call, then the JSON answer. Prints the tool result and the checked value.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { callTools, reply } from "./replies.ts";
import { main as example } from "./with-tools.ts";

export const RECORDED = [
  callTools([{ id: "call_01", name: "lookup_order", arguments: { orderId: "A-1042" } }]),
  reply('{"orderId":"A-1042","status":"shipped","eta":"2 October"}', "02")
];

export async function main(): Promise<string[]> {
  const { result, requests } = await withReplay({ exchanges: RECORDED }, example);
  return [
    ...result.run.toolResults.map((each) => `tool ${each.name} ok=${each.ok} -> ${JSON.stringify(each.content)}`),
    `value: ${JSON.stringify(result.value)}`,
    `validation passed: ${result.validation.passed}, model calls: ${requests.length}`
  ];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
