// Replay: script a session for the portable replay driver. Each step drives a fresh realtime
// session (stats, a spoken turn, input that is cleared, the close) and the driver hands the
// recorded events, with a proof receipt, to the replay.
import {
  OmegaRuntime,
  ProviderRegistry,
  createAgentEndpoint,
  createOmegaPortableTraceReplayCaseFromRealtimeDriver,
  createOmegaTransportBindingFromRealtimeDescriptor,
  createOmegaWireContract,
  createProviderFromModel,
  describeRealtimeTransport,
  runOmegaPortableTraceReplay
} from "@omega/core";
import { createOmegaRealtimeSessionPortableReplayDriver } from "@omega/realtime-adapter";

export async function main() {
  const driver = createOmegaRealtimeSessionPortableReplayDriver({
    id: "desk-script",
    agent: {
      id: "desk",
      name: "Order desk",
      instructions: "Answer in one sentence.",
      model: "openai:gpt-4o-mini"
    },
    runtime: new OmegaRuntime({
      providers: new ProviderRegistry().register(createProviderFromModel("openai:gpt-4o-mini"))
    }),
    turnHandling: { turnDetection: { mode: "stt" } }, // (1)
    steps: [
      { kind: "transport_stats", stats: { latencyMs: 90 } },
      { kind: "turn_signal", signal: { kind: "transcript.final", text: "Where is order 88?" } },
      { kind: "append_input", input: "Cancel it." }, // (2)
      { kind: "clear_input", reason: "caller said never mind" },
      { kind: "close", reason: "done" }
    ]
  });
  const caller = createAgentEndpoint({ id: "human:caller", kind: "human", name: "Caller" });
  const desk = createAgentEndpoint({ id: "agent:desk", kind: "agent", name: "Order desk" });
  const replay = await runOmegaPortableTraceReplay({
    wireContract: createOmegaWireContract({ id: "desk-v1", primitiveKinds: ["agent_message"] }),
    releaseId: "desk-2026-09",
    requireCrossFamily: false,
    cases: (["loopback", "websocket"] as const).map((kind) =>
      createOmegaPortableTraceReplayCaseFromRealtimeDriver({
        id: kind,
        transportBinding: createOmegaTransportBindingFromRealtimeDescriptor(
          describeRealtimeTransport(kind)
        ),
        driver, // (3)
        sessionId: "script-1",
        sessionEndpoint: caller,
        agentEndpoint: desk
      })
    )
  });
  const run = replay.cases[0]!;
  const { stepCount, committedTurnCount, eventKinds } = run.metadata ?? {};
  console.log(`steps ${stepCount}: ${committedTurnCount} turn committed`);
  console.log(`events: ${(eventKinds as string[]).join(", ")}`);
  console.log(`driver proof receipt: ${run.proofReceiptStatus}; replay: ${replay.status}`);
  return replay;
}
