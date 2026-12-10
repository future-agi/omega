// The output block under "Keep secrets out of the model's tool messages": runs screen-output.ts
// against two recorded OpenAI replies (no key, no network) and prints what the model read and
// whether the run kept the key. The key itself is not printed.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { replyExchange, withReplay } from "@omega/core/testing";
import { DEPLOY_KEY, main as example } from "./screen-output.ts";

const MODEL = "openai:gpt-4o-mini";
export const RECORDED = [
  replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", name: "read_deploy_config", arguments: { service: "billing" } }] }),
  replyExchange(MODEL, { id: "02", text: "Billing runs in eu-west-1." })
];

export async function main(): Promise<string[]> {
  const { result, requests } = await withReplay({ exchanges: RECORDED }, example);
  const kept = (result.toolResults[0]!.content as { apiKey: string }).apiKey === DEPLOY_KEY;
  return [
    `model read: ${requests[1]!.view.toolResults[0]!.output}`,
    `result.toolResults keeps the real key: ${kept}`,
    `answer: ${String(result.content)}`
  ];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
