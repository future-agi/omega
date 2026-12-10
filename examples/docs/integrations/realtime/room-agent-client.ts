// What a client in the room sends: JSON commands on the data channel, through the client of
// room-client.ts. Here the client's room is a stand-in connected to the agent of room-agent.ts.
import type { RealtimeDataChannelOutgoingMessage } from "@omega/core";
import { FakeRoom, describePublished } from "./fake-room.ts";
import { joinRoom } from "./room-agent.ts";
import { connect } from "./room-client.ts";

export async function main() {
  const agentRoom = new FakeRoom();
  const adapter = joinRoom(agentRoom);
  const answers: RealtimeDataChannelOutgoingMessage[] = [];
  const clientRoom = agentRoom.connectClient("caller");
  const send = connect(clientRoom, "agent", (message) => answers.push(message));
  await send({ id: "c1", kind: "realtime.session.start" }); // (1)
  await send({ id: "c2", kind: "realtime.input.append", input: "Where is order 88?" });
  await send({ id: "c3", kind: "realtime.turn.commit" }); // (2)
  const result = answers.find((message) => message.kind === "realtime.turn.result");
  const output = result?.result?.output as { content?: string } | undefined;
  for (const message of answers) {
    if (message.event?.kind === "realtime.response.model_stream") continue;
    console.log(describePublished(message));
  }
  console.log(`answer: ${output?.content ?? ""}`);
  adapter.stop();
  return { room: agentRoom, clientRoom, adapter, answers };
}
