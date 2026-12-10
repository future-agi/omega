// Replay, smallest example: a realtime session records every step; the replay rebuilds its turns,
// and the diagnostics summary adds up what the transport reported.
import {
  OmegaRealtimeSession,
  OmegaRuntime,
  ProviderRegistry,
  createProviderFromModel,
  describeRealtimeTransport
} from "@omega/core";
import {
  buildRealtimeReplay,
  summarizeRealtimeTransportDiagnostics
} from "@omega/core/realtime-replay"; // (1)

export async function main() {
  const session = new OmegaRealtimeSession({
    agent: {
      id: "desk",
      name: "Order desk",
      instructions: "Answer in one sentence.",
      model: "openai:gpt-4o-mini"
    },
    runtime: new OmegaRuntime({
      providers: new ProviderRegistry().register(createProviderFromModel("openai:gpt-4o-mini"))
    }),
    sessionId: "call-12",
    transport: describeRealtimeTransport("websocket"),
    turnHandling: { turnDetection: { mode: "stt" } } // (2)
  });
  await session.recordTransportStats([
    { latencyMs: 80, jitterMs: 6 },
    { latencyMs: 120, packetLoss: 0.02 }
  ]);
  await session.observeTurnSignal({ kind: "transcript.final", text: "Where is order 88?" }); // (3)
  await session.appendInput("And order 90?");
  const second = session.commitTurn();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await session.interrupt({ source: "user", reason: "caller spoke" }); // (4)
  await second.catch(() => undefined);
  await session.close("caller hung up");

  const events = await session.events();
  const replay = buildRealtimeReplay(events, "call-12"); // (5)
  for (const turn of replay.turns) {
    const said = turn.responseDeltas.map((delta) => delta.textDelta ?? "").join("");
    const outcome = turn.interrupted ? `interrupted (${turn.interruptions[0]?.reason})` : said;
    console.log(`turn ${turn.turnIndex}: ${outcome}`);
  }
  const summary = summarizeRealtimeTransportDiagnostics(events, "call-12"); // (6)
  console.log(`status ${summary.status}, ${summary.eventCount} events, ${summary.turnCount} turns`);
  console.log(`signals: ${JSON.stringify(summary.signalActionCounts)}`);
  const { averageLatencyMs, maxPacketLoss } = summary;
  console.log(`latency ${averageLatencyMs} ms average, packet loss up to ${maxPacketLoss}`);
  console.log(`findings: ${summary.findings.length === 0 ? "none" : summary.findings.join(" ")}`);
  return { replay, summary };
}
