// The output block of the "In code" variation on "Run an experiment": run `in-code.ts` against
// recorded OpenAI responses, one per case per version, whose answers follow the rules each version's
// instructions state. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { readFileSync } from "node:fs";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { returnsModel } from "../write-an-eval-suite/check.ts";
import { main as inCode } from "./in-code.ts";

const project = (path: string) =>
  JSON.parse(readFileSync(new URL(`./project/${path}`, import.meta.url), "utf8"));
const inputs: string[] = project("omega.eval.json").cases.map((item: { input: string }) => item.input);

/** One exchange per case, per version, in the order runExperiment scores them: variants, then baseline. */
export const fixture: ReplayFixture = {
  exchanges: ["photo-rule", "short-policy", "current"].flatMap((id, v) => {
    const { instructions } = project(`specs/${id}.agent.json`) as { instructions: string };
    return inputs.map((user, c) =>
      replyExchange(MODELS.openai, {
        id: `${v}${c}`,
        text: returnsModel({ model: "gpt-4o-mini", system: instructions, user, authorization: undefined })
      }, { system: instructions, userIncludes: [user] })
    );
  })
};

export async function main() {
  return withReplay(fixture, inCode);
}

if (process.argv[1] === import.meta.filename) await main();
