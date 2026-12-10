// Replay, complex example: one interaction over two transports. The same order desk agent answers
// the same question once over an in-process loopback pair and once over a real WebSocket. Each run
// records its realtime events; a portable trace replay turns both recordings into interaction
// traces, plus a third replay of the question through a fresh session, and checks they all match.
import {
  InMemoryRealtimeEventSink,
  OmegaRealtimeSession,
  OmegaRuntime,
  ProviderRegistry,
  WebSocketRealtimeTransport,
  createAgentEndpoint,
  createLoopbackRealtimeTransportPair,
  createOmegaPortableTraceReplayCaseFromRealtimeDriver,
  createOmegaPortableTraceReplayCaseFromRealtimeEvents,
  createOmegaTransportBindingFromRealtimeDescriptor,
  createOmegaWireContract,
  createProviderFromModel,
  describeRealtimeTransport,
  runOmegaPortableTraceReplay,
  type AgentSpec,
  type OmegaRealtimeTransport,
  type WebSocketLike
} from "@omega/core";
import { createOmegaRealtimeSessionPortableReplayDriver } from "@omega/realtime-adapter";

const agent: AgentSpec = {
  id: "order-desk",
  name: "Order desk",
  instructions: "Answer questions about orders in one sentence.",
  model: "openai:gpt-4o-mini"
};
const runtime = () =>
  new OmegaRuntime({
    providers: new ProviderRegistry().register(createProviderFromModel(agent.model))
  });
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const words = (value: string) => new TextEncoder().encode(value);

export function answerOn(transport: OmegaRealtimeTransport, events: InMemoryRealtimeEventSink) {
  const session = new OmegaRealtimeSession({
    agent,
    runtime: runtime(),
    sessionId: "order-88", // (1)
    recordingMode: "content", // (2)
    eventSink: events
  });
  transport.onReceive(async (frame) => {
    await session.appendInput(text(frame.data));
    const turn = await session.commitTurn();
    const answer = String(turn.output.content);
    transport.send({ data: words(answer), mimeType: "text/plain", final: true });
    await session.close("answered");
  });
  void transport.negotiate({});
}

async function ask(transport: OmegaRealtimeTransport, question: string) {
  const answer = new Promise<string>((resolve) => {
    transport.onReceive((frame) => resolve(text(frame.data)));
  });
  await transport.negotiate({});
  transport.send({ data: words(question), mimeType: "text/plain", sequence: 1, final: true });
  return answer;
}

type StartServer = (onSocket: (socket: WebSocketLike) => void) => Promise<{
  url: string;
  close(): Promise<void>;
}>;

export async function main(startServer: StartServer) {
  const question = "Where is order 88?";
  const overLoopback = new InMemoryRealtimeEventSink();
  const [serverEnd, clientEnd] = createLoopbackRealtimeTransportPair();
  answerOn(serverEnd, overLoopback);
  console.log(`loopback answer: ${await ask(clientEnd, question)}`);

  const overWebSocket = new InMemoryRealtimeEventSink();
  const server = await startServer((socket) => {
    answerOn(new WebSocketRealtimeTransport(socket), overWebSocket);
  });
  const socket = new WebSocket(server.url);
  socket.binaryType = "arraybuffer";
  await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
  console.log(`websocket answer: ${await ask(new WebSocketRealtimeTransport(socket), question)}`);
  await server.close();

  const caller = createAgentEndpoint({ id: "human:caller", kind: "human", name: "Caller" }); // (1)
  const desk = createAgentEndpoint({ id: "agent:desk", kind: "agent", name: agent.name });
  const bindingFor = (kind: "loopback" | "websocket") =>
    createOmegaTransportBindingFromRealtimeDescriptor(describeRealtimeTransport(kind));
  const replay = await runOmegaPortableTraceReplay({
    wireContract: createOmegaWireContract({
      id: "order-desk-v1",
      primitiveKinds: ["agent_message"]
    }),
    releaseId: "order-desk-2026-09",
    requireCrossFamily: false, // (2)
    cases: [
      createOmegaPortableTraceReplayCaseFromRealtimeEvents({
        id: "loopback",
        transportBinding: bindingFor("loopback"),
        events: await overLoopback.list("order-88"),
        sessionEndpoint: caller,
        agentEndpoint: desk
      }),
      createOmegaPortableTraceReplayCaseFromRealtimeEvents({
        id: "websocket",
        transportBinding: bindingFor("websocket"),
        events: await overWebSocket.list("order-88"),
        sessionEndpoint: caller,
        agentEndpoint: desk
      }),
      createOmegaPortableTraceReplayCaseFromRealtimeDriver({ // (3)
        id: "fresh session",
        transportBinding: bindingFor("loopback"),
        driver: createOmegaRealtimeSessionPortableReplayDriver({
          agent,
          runtime: runtime(),
          recordingMode: "content",
          inputs: [{ input: question }],
          closeReason: "answered"
        }),
        sessionId: "order-88",
        sessionEndpoint: caller,
        agentEndpoint: desk
      })
    ]
  });
  for (const item of replay.cases) {
    const fingerprint = item.semanticTraceFingerprint?.slice(0, 12);
    console.log(`${item.id}: ${item.status}, ${item.transportProtocol}, ${fingerprint}`);
  }
  const checks = replay.equalityReceipt.checks;
  const equality = checks.find((check) => check.id === "semantic_trace_equality");
  console.log(`replay: ${replay.status}; ${equality?.summary?.replace(/ [0-9a-f]{64}/, "")}`);
  return replay;
}
