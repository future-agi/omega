// The command behind the LiveKit page's voice output block: livekit-voice-caller.ts in stand-in rooms
// that carry audio, with a stand-in speech service and the agent's model reply recorded.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/realtime/livekit/livekit-voice-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as call } from "./livekit-voice-caller.ts";
import { StandInLiveKitServer, standInRtc } from "./stand-in-livekit.ts";
import { createStandInSpeech } from "./stand-in-speech.ts";

export const ANSWER = "Order 88 is packed and ships tomorrow.";
export const RECORDED_VOICE = [replyExchange("openai:gpt-4o-mini", { id: "01", text: ANSWER })];

export async function main() {
  const server = new StandInLiveKitServer();
  const speech = createStandInSpeech();
  const { result, requests } = await withReplay({ exchanges: RECORDED_VOICE }, () =>
    call({ url: server.url, apiKey: server.apiKey, apiSecret: server.apiSecret, newRoom: server.newRoom, sdk: standInRtc }, speech));
  return { result, requests, speech };
}

if (process.argv[1] === import.meta.filename) await main();
