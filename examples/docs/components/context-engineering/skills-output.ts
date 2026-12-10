// The output block under the skills example: runs skills.ts against three recorded OpenAI replies (no
// key, no network) and prints the system prompt each agent's request carried, then the typo's error.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./skills.ts";

export async function main(): Promise<string[]> {
  const exchanges = ["01", "02", "03"].map((id) => replyExchange("openai:gpt-4o-mini", { id, text: "About 2 hours and 40 minutes." }));
  const { result, requests } = await withReplay({ exchanges }, example);
  const agents = ["brief", "unlisted", "empty"];
  return [
    ...requests.map((request, index) => `${agents[index]!.padEnd(8)} system: ${JSON.stringify(request.view.system)}`),
    `typo     ${result.typo.replace("\n", " ")}`,
    `requests: ${requests.length}`
  ];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
