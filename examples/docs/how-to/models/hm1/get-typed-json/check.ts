// The command behind "Check that it works" on the typed-JSON how-to
// (docs/public-docs/how-to/models/get-typed-json.md). It runs the task against recorded OpenAI
// replies, in OpenAI's own wire format: the first reply puts the ticket in a category the schema
// does not allow, and the repair turn's reply is valid. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./typed-json.ts";

export const VALID = {
  category: "billing",
  priority: 2,
  summary: "Charged twice for order A-1042."
};
export const OFF_SCHEMA = { ...VALID, category: "refund" };

export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, { id: "01", text: JSON.stringify(OFF_SCHEMA) }, {
      userIncludes: ["charged twice"]
    }),
    replyExchange(MODELS.openai, { id: "02", text: JSON.stringify(VALID) }, {
      userIncludes: ["Your last reply was rejected: Structured output failed validation"]
    })
  ]
};

export async function main() {
  const { result, requests } = await withReplay(fixture, task);
  return { ticket: result, requests };
}

if (process.argv[1] === import.meta.filename) await main();
