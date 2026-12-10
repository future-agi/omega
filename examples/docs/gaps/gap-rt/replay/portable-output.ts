// The command behind the portable replay output block. A WebSocket server on loopback
// (shared/ws-server.ts) stands in for your server, and a stand-in model (shared/stand-in-model.ts)
// answers every run the same way in OpenAI's wire format. No key, no network. From the repository
// root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-rt/replay/portable-output.ts
import { startLoopbackWebSocketServer } from "../shared/ws-server.ts";
import { withStandInModel } from "../shared/stand-in-model.ts";
import { main as portable } from "./portable.ts";

export const MODEL = "openai:gpt-4o-mini";

export async function main() {
  return withStandInModel(MODEL, () => ({ text: "Order 88 ships tomorrow." }), () =>
    portable(startLoopbackWebSocketServer)
  );
}

if (process.argv[1] === import.meta.filename) await main();
