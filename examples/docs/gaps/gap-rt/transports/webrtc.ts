// Transports: WebRTC. You pass the peer connection (a browser `RTCPeerConnection`, or a Node WebRTC
// library's) and a signaling relay; the transport runs the offer and answer, opens an ordered data
// channel and carries frames on it.
import {
  createWebRtcRealtimeTransport,
  type RtcPeerLike,
  type WebRtcRole,
  type WebRtcSignaling
} from "@omega/core";

export async function connect(peer: RtcPeerLike, signaling: WebRtcSignaling, role: WebRtcRole) {
  const transport = createWebRtcRealtimeTransport({
    peer, // (1)
    signaling, // (2)
    role, // (3)
    channelLabel: "omega-media",
    openTimeoutMs: 5_000 // (4)
  });
  transport.onConnectionFailure((state) => console.log(`${role}: connection ${state}`)); // (5)
  const session = await transport.negotiate({ codecs: ["opus"] });
  console.log(`${role}: ${session.sessionId}, remote ${String(session.answer.remoteSdpType)}`);
  return transport;
}

export async function main(pair: {
  offerer: RtcPeerLike;
  answerer: RtcPeerLike;
  signaling: { offerer: WebRtcSignaling; answerer: WebRtcSignaling };
}) {
  const [caller, agent] = await Promise.all([ // (1)
    connect(pair.offerer, pair.signaling.offerer, "offerer"),
    connect(pair.answerer, pair.signaling.answerer, "answerer")
  ]);
  const heard: string[] = [];
  agent.onReceive((frame) => heard.push(`${frame.mimeType} ${frame.data.byteLength} bytes`));
  caller.send({ data: new Uint8Array(320), mimeType: "audio/pcm", sequence: 1 });
  caller.interrupt(); // (2)
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (const line of heard) console.log(`agent heard: ${line}`);
  console.log(`caller stats: ${caller.stats().kind}, sent ${caller.stats().framesSent}`);
  caller.close();
  agent.close();
  return { heard, interrupted: caller.wasInterrupted };
}
