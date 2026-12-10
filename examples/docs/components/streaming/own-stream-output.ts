// The output block under "Write a provider that streams": runs own-stream.ts (no key, no network)
// and prints each delta the callback received, then the run's answer.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./own-stream.ts";

export async function main(): Promise<string[]> {
  const lines: string[] = [];
  const result = await example((text) => lines.push(`delta ${JSON.stringify(text)}`));
  lines.push(`answer: ${String(result.content)}`);
  return lines;
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
