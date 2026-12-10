// The command behind the WebSocket output block: it starts a WebSocket server on loopback, serves it
// with `serveDesk`, and runs the client. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-rt/transports/websocket-output.ts
import { startLoopbackWebSocketServer } from "../shared/ws-server.ts";
import { main as client, serveDesk } from "./websocket.ts";

export async function main() {
  const server = await startLoopbackWebSocketServer((socket) => void serveDesk(socket));
  try {
    return await client(server.url);
  } finally {
    await server.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
