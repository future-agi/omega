// The output block under the transform example: runs zod-transform.ts against a recorded OpenAI
// reply (no key) and prints what the model wrote and what the transform returned.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { reply } from "./replies.ts";
import { main as example } from "./zod-transform.ts";

export async function main(): Promise<string[]> {
  const { result } = await withReplay({ exchanges: [reply('{"cents":4250}')] }, example);
  return [`model wrote: ${JSON.stringify(result.json)}`, `value:       ${JSON.stringify(result.amount)}`];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
