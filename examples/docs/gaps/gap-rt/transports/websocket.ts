// Transports: the same frames over a real WebSocket. The server wraps each accepted socket in a
// WebSocketRealtimeTransport; the client wraps a browser or Node `WebSocket` the same way.
import { WebSocketRealtimeTransport, type WebSocketLike } from "@omega/core";

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const frame = (words: string, sequence: number) => ({
  data: new TextEncoder().encode(words),
  mimeType: "text/plain",
  sequence,
  final: true
});

export function serveDesk(socket: WebSocketLike) {
  const transport = new WebSocketRealtimeTransport(socket); // (1)
  void transport.negotiate({});
  transport.onReceive((incoming) => {
    const answer = text(incoming.data).includes("88") ? "Order 88 ships tomorrow." : "Which order?";
    transport.send(frame(answer, incoming.sequence ?? 0));
  });
  return transport;
}

export async function main(url: string) {
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer"; // (1)
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true }); // (2)
    socket.addEventListener("error", reject, { once: true });
  });
  const transport = new WebSocketRealtimeTransport(socket);
  const answered = new Promise<string>((resolve) => {
    transport.onReceive((frame) => resolve(text(frame.data)));
  });
  const session = await transport.negotiate({ client: "web" });
  transport.send(frame("Where is order 88?", 1));

  const answer = await answered;
  const { framesSent, framesReceived } = transport.stats();
  console.log(`negotiated: ${session.kind}`);
  console.log(`answer: ${answer}`);
  console.log(`sent ${framesSent}, received ${framesReceived}`);
  transport.close(); // (3)
  return { answer, stats: transport.stats() };
}
