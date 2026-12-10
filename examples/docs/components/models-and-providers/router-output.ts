// The output block under "Fall back to another vendor": runs router.ts with OpenAI answering 500 and
// Anthropic answering (recorded, no key, no network). Prints the trace's routing record, one field
// a line, then the answer.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { failure } from "./recorded-failures.ts";
import { main as example } from "./router.ts";

export const RECORDED = [failure(500), replyExchange(MODELS.anthropic, { text: "Lisbon is the capital of Portugal." })];

export async function main(): Promise<string[]> {
  const logged: string[] = [];
  const log = console.log;
  console.log = (line: unknown) => { logged.push(String(line)); };
  let content = "";
  try {
    const { result } = await withReplay({ exchanges: RECORDED }, example);
    content = String(result.content);
  } finally {
    console.log = log;
  }
  const record = JSON.parse(logged[0]!.replace("answered by ", "")) as Record<string, unknown>;
  return [...Object.entries(record).map(([key, value]) => `${key}: ${JSON.stringify(value)}`), `answer: ${content}`];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
