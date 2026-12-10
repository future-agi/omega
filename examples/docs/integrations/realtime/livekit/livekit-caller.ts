// The desk agent of livekit-agent.ts, a caller and a bystander in one LiveKit room. The caller asks
// about order 88 through the client of room-client.ts; the bystander listens on the same topic and
// must hear none of the agent's answers. `newRoom` makes each participant's Room: rtc-node's by
// default, stand-in rooms in the keyless test.
import { Room } from "@livekit/rtc-node";
import type { RealtimeDataChannelOutgoingMessage } from "@omega/core";
import { describePublished } from "../fake-room.ts";
import { connect } from "../room-client.ts";
import { accessToken, connectRoom, startDeskAgent } from "./livekit-agent.ts";

export type LiveKitServer = { url: string; apiKey: string; apiSecret: string; newRoom?: () => Room };

async function until(check: () => boolean, timeoutMs: number): Promise<boolean> {
  for (const deadline = Date.now() + timeoutMs; !check(); await new Promise((resolve) => setTimeout(resolve, 25))) {
    if (Date.now() > deadline) return false;
  }
  return true;
}

export async function main({ url, apiKey, apiSecret, newRoom = () => new Room() }: LiveKitServer, roomName = "call-1") {
  const join = (identity: string) => connectRoom(url, accessToken(apiKey, apiSecret, identity, roomName), newRoom());
  const agentRoom = await join("desk-agent");
  const agent = startDeskAgent(agentRoom, ["caller"]);
  const heard: RealtimeDataChannelOutgoingMessage[] = [];
  const overheard: RealtimeDataChannelOutgoingMessage[] = [];
  const callerRoom = await join("caller");
  const ask = connect(callerRoom, "desk-agent", (message) => heard.push(message)); // (1)
  const bystanderRoom = await join("bystander");
  connect(bystanderRoom, "desk-agent", (message) => overheard.push(message));

  const acked = () => heard.some((message) => message.kind === "realtime.command.ack" && message.requestId === "c1");
  for (let attempt = 1; !acked(); attempt += 1) { // (2)
    if (attempt > 20) throw new Error("the agent never acknowledged realtime.session.start");
    await ask({ id: "c1", kind: "realtime.session.start" });
    await until(acked, 500);
  }
  await ask({ id: "c2", kind: "realtime.input.append", input: "Where is order 88?" });
  await ask({ id: "c3", kind: "realtime.turn.commit" });
  if (!(await until(() => heard.some((message) => message.kind === "realtime.turn.result"), 15_000))) {
    throw new Error("no answer from the agent");
  }

  const result = heard.find((message) => message.kind === "realtime.turn.result");
  for (const message of heard) {
    if (message.event?.kind !== "realtime.response.model_stream") console.log(`caller heard: ${describePublished(message)}`);
  }
  console.log(`answer: ${(result?.result?.output as { content?: string } | undefined)?.content ?? ""}`);
  console.log(`bystander heard: ${overheard.length} message(s)`); // (3)
  agent.stop();
  for (const room of [callerRoom, bystanderRoom, agentRoom]) await room.disconnect();
  return { heard, overheard };
}
