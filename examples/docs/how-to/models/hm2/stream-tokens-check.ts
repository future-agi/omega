// The "Check that it works" command of the Stream tokens how-to. It runs stream-tokens.ts against
// recorded OpenAI replies, served as the Responses API's event stream, and writes to the terminal
// exactly what the how-to's handlers write. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./stream-tokens.ts";

export const ANSWER = "In Lisbon today it is sunny and 24 degrees.";

/** The model's two turns: stream a tool call, then stream the answer (in two pieces). */
export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, {
      id: "01",
      toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Lisbon" } }]
    }, { stream: true, tools: ["get_weather"] }),
    replyExchange(MODELS.openai, { id: "02", text: ANSWER }, {
      stream: true,
      toolResultIncludes: ["sunny, 24 degrees"]
    })
  ]
};

/** Run the task under the replay, collecting what it writes piece by piece. */
export async function runChecked() {
  const pieces: string[] = [];
  const { result, requests } = await withReplay(fixture, () => task((text) => pieces.push(text)));
  return { result, requests, pieces };
}

export async function main() {
  const { result, pieces } = await runChecked();
  process.stdout.write(pieces.join(""));
  const answerPieces = pieces.filter((piece) => !piece.startsWith("[") && piece !== "\n");
  console.log(`(the answer arrived in ${answerPieces.length} pieces)`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
