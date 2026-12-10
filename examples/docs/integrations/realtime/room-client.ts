// A client in the room: publish JSON commands on the agent's topic with a LiveKit-style client
// room, and read the agent's answers from the same topic. Other clients' commands arrive on that
// topic too, so the client reads only what the agent's participant sends.
import {
  decodeRealtimeDataChannelOutgoingMessage,
  encodeRealtimeDataChannelCommand,
  type RealtimeDataChannelCommand,
  type RealtimeDataChannelOutgoingMessage
} from "@omega/core";

type OnData = (payload: Uint8Array, participant?: { identity?: string }, kind?: unknown, topic?: string) => void;
export type ClientRoom = {
  localParticipant: {
    publishData(data: Uint8Array, options: { reliable: boolean; topic: string }): Promise<void>;
  };
  on(event: "dataReceived", listener: OnData): unknown;
};
type OnAnswer = (message: RealtimeDataChannelOutgoingMessage) => void;

export function connect(room: ClientRoom, agentIdentity: string, onAnswer: OnAnswer) {
  room.on("dataReceived", (payload, participant, _kind, topic) => {
    if (topic !== "omega.realtime" || participant?.identity !== agentIdentity) return; // (1)
    onAnswer(decodeRealtimeDataChannelOutgoingMessage(payload)); // (2)
  });
  return (command: RealtimeDataChannelCommand) =>
    room.localParticipant.publishData(encodeRealtimeDataChannelCommand(command), { // (3)
      reliable: true,
      topic: "omega.realtime"
    });
}
