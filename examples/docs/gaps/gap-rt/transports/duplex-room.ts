// Transports, complex example: an order desk agent with a tool, in a room carried over a WebSocket.
// The server turns each socket into a room and puts the agent in it; the client turns its socket
// into the same kind of room and speaks the realtime command protocol.
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createProviderFromModel,
  createRealtimeDuplexRoom,
  createRealtimeRoomDataChannelAdapter,
  createWebSocketDuplexChannel,
  decodeRealtimeDataChannelOutgoingMessage,
  encodeRealtimeDataChannelCommand,
  tool,
  type RealtimeDataChannelCommand,
  type RealtimeDataChannelOutgoingMessage,
  type WebSocketLike
} from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order's shipping status by its number.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped", arrives: "Friday" })
});

export function serveOrderDesk(socket: WebSocketLike, model = "openai:gpt-4o-mini") {
  const channel = createWebSocketDuplexChannel(socket); // (1)
  const room = createRealtimeDuplexRoom(channel, { remoteIdentity: "caller" }); // (2)
  const adapter = createRealtimeRoomDataChannelAdapter({
    room,
    allowedParticipantIdentities: ["caller"],
    agent: {
      id: "order-desk",
      name: "Order desk",
      instructions: "Check the order with lookup_order, then answer in one sentence.",
      model,
      tools: ["lookup_order"]
    },
    runtime: new OmegaRuntime({
      providers: new ProviderRegistry().register(createProviderFromModel(model)),
      tools: new ToolRegistry().register(lookupOrder)
    }),
    sessionId: "call-9"
  });
  adapter.start(); // (3)
  return adapter;
}

interface ToolCallSeen {
  readonly name: string;
  readonly argumentKeys: readonly string[];
}

export async function main(url: string) {
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
  const room = createRealtimeDuplexRoom(createWebSocketDuplexChannel(socket)); // (1)

  const received: RealtimeDataChannelOutgoingMessage[] = [];
  const waiting = new Map<string, () => void>();
  room.on("dataReceived", (payload) => {
    const message = decodeRealtimeDataChannelOutgoingMessage(payload as Uint8Array);
    received.push(message);
    if (message.event === undefined) waiting.get(message.requestId ?? "")?.(); // (2)
  });
  const request = (command: RealtimeDataChannelCommand) =>
    new Promise<void>((resolve) => {
      waiting.set(command.id ?? "", resolve);
      void room.localParticipant.publishData(encodeRealtimeDataChannelCommand(command));
    });
  await request({ id: "c1", kind: "realtime.input.append", input: "Where is order 88?" });
  await request({ id: "c2", kind: "realtime.turn.commit" });

  const kinds = received
    .map((m) => m.event?.kind ?? `${m.kind} ${m.requestId}`)
    .filter((kind) => !kind.endsWith("model_stream"));
  const shown = kinds.filter((kind, i) => kind !== kinds[i - 1]);
  for (const kind of shown) console.log(kind);
  const toolCalls = received.flatMap((m) => { // (1)
    const data = m.event?.data as { modelStreamEvent?: { toolCall?: ToolCallSeen } } | undefined;
    const call = data?.modelStreamEvent?.toolCall;
    return call ? [`${call.name}(${call.argumentKeys.join(", ")})`] : [];
  });
  console.log(`the model called: ${toolCalls.join(", ")}`);
  const result = received.find((m) => m.kind === "realtime.turn.result")?.result;
  const output = result?.output as { content?: string } | undefined;
  console.log(`answer: ${output?.content ?? ""}`);
  room.close();
  return { received };
}
