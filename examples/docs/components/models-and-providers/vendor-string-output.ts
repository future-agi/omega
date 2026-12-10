// The output block under "A vendor:model string": runs vendor-string.ts against a recorded Groq
// reply (no key, no network), with a secret store that returns a placeholder key.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./vendor-string.ts";

export async function main(): Promise<string[]> {
  const asked: string[] = [];
  const { result, requests } = await withReplay(
    { exchanges: [replyExchange(MODELS.groq, { text: "Lisbon is the capital of Portugal." })] },
    () => example((name) => { asked.push(name); return "key-from-vault"; })
  );
  return [
    `secret read: ${asked.join(", ")}`,
    `sent to: ${requests[0]!.url}, model ${requests[0]!.view.model}`,
    `answer: ${String(result.content)}`
  ];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
