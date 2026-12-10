// The command behind the readiness output block. Two WebSocket servers on loopback
// (shared/ws-server.ts) echo every frame. Each adds a scripted delay to a simulated clock instead
// of waiting: the direct route takes 40 to 50 ms a round trip; the relay takes 60 ms, and every
// tenth frame takes 400 ms. The numbers are the same on every run. No network. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-rt/readiness/ready-output.ts
import { startLoopbackWebSocketServer, type ServerSocket } from "../shared/ws-server.ts";
import { main as ready } from "./ready.ts";

export async function main() {
  let now = 0;
  const clock = () => now;
  const sequenceOf = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset).getUint32(0, true);
  const echo = (handshakeMs: number, delay: (sequence: number) => number) => (socket: ServerSocket) => {
    now += handshakeMs;
    socket.on("message", (data) => {
      now += delay(sequenceOf(data as Uint8Array));
      socket.send(data as Uint8Array);
    });
  };
  const direct = await startLoopbackWebSocketServer(echo(90, (sequence) => 40 + (sequence % 3) * 5));
  const relay = await startLoopbackWebSocketServer(echo(180, (sequence) => (sequence % 10 === 0 ? 400 : 60)));
  try {
    return await ready(
      [
        { name: "direct", url: direct.url, productionUrl: "wss://voice.example.com/rt" },
        { name: "relay", url: relay.url, productionUrl: "wss://relay.example.net/rt" }
      ],
      clock
    );
  } finally {
    await direct.close();
    await relay.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
