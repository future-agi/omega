// The output block under "Long conversations": runs too-long.ts against OpenAI's recorded 400
// refusal (no key, no network) and prints how many messages went out and the error the run rejects with.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { main as example } from "./too-long.ts";

const REFUSAL = {
  error: {
    message: "This model's maximum context length is 1050000 tokens.",
    type: "invalid_request_error",
    param: "input",
    code: "context_length_exceeded"
  }
};

export async function main(): Promise<string[]> {
  const { result, requests } = await withReplay(
    { exchanges: [{ request: { url: "https://api.openai.com/v1/responses" }, response: { status: 400, json: REFUSAL } }] },
    example
  );
  return [`requests: ${requests.length}, messages in it: ${requests[0]!.view.messages.length}`, `error: ${result}`];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
