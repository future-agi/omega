// Run executed-spec.ts once per case with no API key: the agent answers once in each run, and no
// verifier model call is made because no isolated attempt can be made.
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { CASES, main as example } from "./executed-spec.ts";

export async function main() {
  const lines: string[] = [];
  for (const label of Object.keys(CASES)) {
    const exchanges = [replyExchange(MODELS.openai, { id: "01", text: "Done: hello.txt holds hi." })];
    const { result, requests } = await withReplay({ exchanges }, () => example(label));
    lines.push(`${result} [${requests.length} request]`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
