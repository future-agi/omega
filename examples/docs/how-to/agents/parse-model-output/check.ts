// The command behind "Check that it works" on the parse-model-output how-to
// (docs/public-docs/how-to/agents/parse-model-output.md). It runs the repair against a recorded
// OpenAI reply, in OpenAI's own wire format: the reply is missing `tags`, so the parser asks the
// model once to rewrite it, and the rewrite parses. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./parse-model-output.ts";

export const REPAIRED = { name: "Ada Lovelace", email: "ada@example.com", tags: ["math"] };

export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, { id: "01", text: JSON.stringify(REPAIRED) }, {
      userIncludes: ["Output does not match the schema at /tags.", "Ada Lovelace"]
    })
  ]
};

export async function main() {
  const { result, requests } = await withReplay(fixture, () => task());
  return { result, requests };
}

if (process.argv[1] === import.meta.filename) await main();
