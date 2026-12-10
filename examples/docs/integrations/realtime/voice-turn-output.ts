// The command behind the voice page's output block: voice-turn.ts with a stand-in for the audio API
// and the agent's model reply recorded.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/realtime/voice-turn-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { recordUtterance, withSpeechApi } from "./speech-fake.ts";
import { main as voiceTurn } from "./voice-turn.ts";

export const QUESTION = "what time does the mission branch close today";
export const RECORDED = [
  replyExchange(
    "openai:gpt-4o-mini",
    { id: "01", text: "The Mission branch closes at 6 pm today." },
    { userIncludes: [QUESTION] }
  )
];

export async function main() {
  const { result } = await withReplay({ exchanges: RECORDED }, () =>
    withSpeechApi(() => voiceTurn(recordUtterance(QUESTION)))
  );
  for (const call of result.calls) {
    const { model: _model, ...fields } = call.fields; // the default models are in the provider's options table
    console.log(`audio API ${call.api} ${JSON.stringify(fields)}`);
  }
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
