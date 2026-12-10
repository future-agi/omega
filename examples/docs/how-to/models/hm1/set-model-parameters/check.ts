// The command behind "Check that it works" on the model-parameters how-to
// (docs/public-docs/how-to/models/set-model-parameters.md). It runs the task against a recorded
// OpenAI reply, in OpenAI's own wire format, and prints the parameters the request carried. From
// the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../../../_shared/models.ts";
import { type RecordedRequest, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./parameters.ts";

export const ANSWER = "Forno da Graça";

/** The request-body fields that carry a temperature, an output limit or a reasoning setting. */
export const PARAMETER_FIELDS = [
  "temperature",
  "max_output_tokens",
  "max_tokens",
  "reasoning",
  "reasoning_effort",
  "thinking",
  "output_config",
  "extra_body"
] as const;

/** `field value` pairs for each parameter field present in a request body, in that order. */
export function parameters(request: RecordedRequest): string {
  return PARAMETER_FIELDS.filter((field) => field in request.body)
    .map((field) => {
      const value = request.body[field];
      return `${field} ${typeof value === "object" ? JSON.stringify(value) : String(value)}`;
    })
    .join(", ");
}

export async function main() {
  const reply = replyExchange(MODELS.openai, { text: ANSWER }, { body: { temperature: 0.2 } });
  const { result, requests } = await withReplay({ exchanges: [reply] }, () => task());
  console.log(`sent to ${new URL(requests[0]!.url).host}: ${parameters(requests[0]!)}`);
  return { result, requests };
}

if (process.argv[1] === import.meta.filename) await main();
