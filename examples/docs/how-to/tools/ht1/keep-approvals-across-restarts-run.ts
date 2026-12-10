// One run of the how-to "Keep approvals across restarts", in its own process, against two recorded
// OpenAI turns. The check script starts it twice, with an approval from the CLI in between, so the
// second run shares nothing with the first but the file. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/keep-approvals-across-restarts-run.ts <store file> <1|2>
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./keep-approvals-across-restarts.ts";

/** Run 1 is refused and answers that it is waiting; run 2 is covered by the grant and deploys. */
export function recordedRun(run: 1 | 2): ReplayFixture {
  const answer = run === 1 ? "The deploy is waiting for approval." : "2.4.0 is deployed to production.";
  return {
    exchanges: [
      replyExchange(MODELS.openai, {
        id: `${run}a`,
        toolCalls: [{ id: "call_1", name: "deploy", arguments: { version: "2.4.0" } }]
      }, { tools: ["deploy"] }),
      replyExchange(MODELS.openai, { id: `${run}b`, text: answer }, {
        toolResultIncludes: [run === 1 ? '"approval":"rejected"' : '"deployed":true']
      })
    ]
  };
}

export async function main(file: string, run: 1 | 2) {
  return withReplay(recordedRun(run), () => task(file));
}

if (process.argv[1] === import.meta.filename) {
  await main(process.argv[2] ?? ".omega/tool-permissions.json", process.argv[3] === "2" ? 2 : 1);
}
