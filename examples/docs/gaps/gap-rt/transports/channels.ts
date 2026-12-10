// Transports, duplex channels: the byte wire under the loopback and WebSocket transports. A
// loopback channel pair carries a room's raw bytes from one end to the other; a channel you wrap
// yourself (here, to count bytes) carries a LoopbackRealtimeTransport and its frame envelope.
import {
  LoopbackRealtimeTransport,
  createRealtimeDuplexRoom,
  createRealtimeLoopbackChannelPair,
  type RealtimeDuplexChannel
} from "@omega/core";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

export async function main() {
  const [deskWire, callerWire] = createRealtimeLoopbackChannelPair(); // (1)
  const desk = createRealtimeDuplexRoom(deskWire, { remoteIdentity: "caller" });
  const caller = createRealtimeDuplexRoom(callerWire, { remoteIdentity: "desk", topic: "orders" });
  caller.on("dataReceived", (payload, participant, kind, topic) => { // (2)
    const text = new TextDecoder().decode(payload as Uint8Array);
    const from = (participant as { identity: string }).identity;
    console.log(`caller got "${text}" from ${from} (${String(kind)}, topic ${String(topic)})`);
  });
  await desk.localParticipant.publishData(new TextEncoder().encode("Order 88 ships tomorrow."));
  await tick();
  desk.close(); // (3)

  const [left, right] = createRealtimeLoopbackChannelPair();
  let wireBytes = 0;
  const counted: RealtimeDuplexChannel = { // (4)
    send: (data) => {
      wireBytes += data.byteLength;
      return left.send(data);
    },
    onMessage: (listener) => left.onMessage(listener),
    close: () => left.close?.()
  };
  const sender = new LoopbackRealtimeTransport(counted); // (5)
  const receiver = new LoopbackRealtimeTransport(right);
  const sizes: number[] = [];
  receiver.onReceive((frame) => sizes.push(frame.data.byteLength));
  await sender.negotiate({});
  sender.send({ data: new Uint8Array(320), mimeType: "audio/pcm", sequence: 1 });
  await tick();
  console.log(`receiver got ${sizes.join(", ")} bytes of audio; the wire carried ${wireBytes}`);
  sender.close();
  receiver.close();
  return { caller, wireBytes, sizes };
}

if (process.argv[1] === import.meta.filename) await main();
