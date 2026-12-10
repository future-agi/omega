// The output block under "Only runJson validates": runs run-agent-text.ts against a recorded OpenAI
// reply whose category is outside the enum (no key), and prints what runAgent returns.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { reply } from "./replies.ts";
import { main as example } from "./run-agent-text.ts";

export async function main(): Promise<string[]> {
  const { result } = await withReplay({ exchanges: [reply('{"category":"feature request"}')] }, example);
  return [`content: ${result}`, `type: ${typeof result}`];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
