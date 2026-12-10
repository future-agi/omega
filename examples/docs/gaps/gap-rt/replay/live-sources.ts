// Replay: cases that read their source when the replay runs. One reads a recorded call from the
// event store your sessions write to; the other reads an agent-to-agent call from the runtime
// adapter registry, and fails while that call is still running.
import {
  InMemoryOmegaRuntimeAdapterRegistry,
  InMemoryRealtimeEventSink,
  OmegaRealtimeSession,
  createAgentEndpoint,
  createOmegaPortableTraceReplayCaseFromLiveRealtimeEvents,
  createOmegaPortableTraceReplayCaseFromLiveRuntimeAdapterInvocation,
  createOmegaTransportBinding,
  createOmegaWireContract,
  runOmegaPortableTraceReplay,
  type OmegaTransportFamily
} from "@omega/core";

export async function main() {
  const store = new InMemoryRealtimeEventSink(); // (1)
  const call = new OmegaRealtimeSession({
    agent: {
      id: "desk",
      name: "Order desk",
      instructions: "Answer order questions in one sentence.",
      model: "openai:gpt-4o-mini"
    },
    sessionId: "call-31",
    recordingMode: "content",
    eventSink: store
  });
  await call.appendInput("Where is order 88?");
  await call.close("recorded");

  const registry = new InMemoryOmegaRuntimeAdapterRegistry(); // (2)
  await registry.saveInvocation({
    invocation: {
      id: "inv-302",
      adapterId: "billing",
      operation: "agent_run",
      objective: "Refund order 88.",
      status: "running"
    }
  });

  const caller = createAgentEndpoint({ id: "human:caller", kind: "human", name: "Caller" });
  const desk = createAgentEndpoint({ id: "agent:desk", kind: "agent", name: "Order desk" });
  const binding = (id: string, family: OmegaTransportFamily, protocol: string) =>
    createOmegaTransportBinding({ id, family, transportProtocol: protocol });
  const wireContract = createOmegaWireContract({
    id: "desk-v1",
    primitiveKinds: ["agent_message"]
  });

  const recorded = await runOmegaPortableTraceReplay({
    wireContract,
    releaseId: "desk-2026-09",
    cases: [binding("room", "continuous_duplex", "webrtc"), binding("feed", "event_stream", "sse")]
      .map((transportBinding) =>
        createOmegaPortableTraceReplayCaseFromLiveRealtimeEvents({
          id: transportBinding.id,
          transportBinding,
          eventSource: store,
          sessionId: "call-31",
          minEvents: 2, // (3)
          sessionEndpoint: caller,
          agentEndpoint: desk
        })
      )
  });
  console.log(`from the event store: ${recorded.status}, ${recorded.passedCases} cases`);

  const pending = await runOmegaPortableTraceReplay({
    wireContract,
    cases: [
      createOmegaPortableTraceReplayCaseFromLiveRuntimeAdapterInvocation({
        id: "billing-http",
        transportBinding: binding("billing-http", "discrete_invocation", "http"),
        invocationSource: registry,
        invocationId: "inv-302",
        allowedStatuses: ["succeeded"], // (4)
        local: desk,
        remote: caller
      })
    ]
  });
  console.log(`from the registry: ${pending.cases[0]?.status}: ${pending.cases[0]?.error}`);
  return { recorded, pending };
}

if (process.argv[1] === import.meta.filename) await main();
