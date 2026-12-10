// Transports, smallest example: two in-process transports wired to each other. Frames sent on one
// arrive on the other in order, with their sequence numbers, MIME type and final flag.
import { createLoopbackRealtimeTransportPair, type OmegaRealtimeMediaFrame } from "@omega/core";

export async function main() {
  const [agentSide, callerSide] = createLoopbackRealtimeTransportPair(); // (1)
  const heard: OmegaRealtimeMediaFrame[] = [];
  callerSide.onReceive((frame) => heard.push(frame)); // (2)
  await agentSide.negotiate({ codec: "text" }); // (3)
  await callerSide.negotiate({});

  const words = ["Order", "88", "ships", "tomorrow."];
  words.forEach((word, index) =>
    agentSide.send({
      data: new TextEncoder().encode(word),
      mimeType: "text/plain",
      sequence: index + 1,
      final: index === words.length - 1 // (4)
    })
  );
  await new Promise((resolve) => setTimeout(resolve, 0)); // (5)

  for (const frame of heard) {
    const text = new TextDecoder().decode(frame.data);
    console.log(`#${frame.sequence} ${frame.mimeType} ${text}${frame.final ? " (final)" : ""}`);
  }
  const sent = agentSide.stats().framesSent;
  console.log(`sent ${sent}, received ${callerSide.stats().framesReceived}`);
  agentSide.close();
  callerSide.close();
  return { heard, agentStats: agentSide.stats(), callerStats: callerSide.stats() };
}

if (process.argv[1] === import.meta.filename) await main();
