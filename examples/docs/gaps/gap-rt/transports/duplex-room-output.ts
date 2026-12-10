// The command behind the room-over-WebSocket output block: a WebSocket server on loopback serves the
// order desk, and a stand-in model (shared/stand-in-model.ts) answers in the vendor's wire format:
// first a lookup_order call, then the sentence. No key, no network. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-rt/transports/duplex-room-output.ts
import { startLoopbackWebSocketServer } from "../shared/ws-server.ts";
import { withStandInModel } from "../shared/stand-in-model.ts";
import type { ModelRequestView } from "@omega/core/testing";
import { main as client, serveOrderDesk } from "./duplex-room.ts";

export const MODEL = "openai:gpt-4o-mini";

export function orderDeskModel(view: ModelRequestView) {
  if (view.toolResults.length === 0) {
    return { toolCalls: [{ id: "call_1", name: "lookup_order", arguments: { orderId: "88" } }] };
  }
  return { text: "Order 88 has shipped and arrives on Friday." };
}

export async function main() {
  return withStandInModel(MODEL, orderDeskModel, async () => {
    const server = await startLoopbackWebSocketServer((socket) => void serveOrderDesk(socket, MODEL));
    try {
      return await client(server.url);
    } finally {
      await server.close();
    }
  });
}

if (process.argv[1] === import.meta.filename) await main();
