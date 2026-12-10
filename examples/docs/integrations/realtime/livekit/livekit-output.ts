// The command behind the LiveKit page's output block: livekit-caller.ts in stand-in LiveKit rooms
// (stand-in-livekit.ts), with the agent's model reply recorded. The same code in a real LiveKit
// server is the live test of livekit-agent.test.ts.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/realtime/livekit/livekit-output.ts
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "../room-agent-output.ts";
import { main as call } from "./livekit-caller.ts";
import { StandInLiveKitServer } from "./stand-in-livekit.ts";

export async function main() {
  return withReplay({ exchanges: RECORDED }, () => call(new StandInLiveKitServer()));
}

if (process.argv[1] === import.meta.filename) await main();
