// Orchestration "Agent rooms", speaker policies: when a request would take a free floor, the room
// asks its policy who should hold it instead. RoundRobinPolicy (the default) rotates through the
// members in join order; LlmSpeakerSelect returns whatever your function returns.
import {
  LlmSpeakerSelect, createAgentRoom, type InteractionParticipant, type SpeakerPolicy
} from "@omega/core";

const members = ["ana", "ben", "cy"].map((id): InteractionParticipant => ({
  id, kind: "agent", displayName: id,
  permissions: { canSpeak: true, canHear: true, canAddress: true }
}));

function holders(policy: SpeakerPolicy | undefined, requester: string, turns: number) {
  const room = createAgentRoom({
    participants: members,
    ...(policy !== undefined ? { speakerPolicy: policy } : {})
  });
  const got: string[] = [];
  for (let turn = 0; turn < turns; turn += 1) {
    const { holderId } = room.requestFloor(requester);
    got.push(holderId ?? "-");
    if (holderId !== undefined) room.releaseFloor(holderId);
  }
  return got;
}

export async function main() {
  const rotation = holders(undefined, "ana", 4); // (1)

  let chairPick: string | undefined = "cy"; // (2)
  const chosen = holders(new LlmSpeakerSelect(() => chairPick), "ana", 1);
  chairPick = undefined; // (3)
  const noOpinion = holders(new LlmSpeakerSelect(() => chairPick), "ana", 1);
  const offline = new LlmSpeakerSelect(() => { throw new Error("chair offline"); });
  const broken = holders(offline, "ana", 1);

  console.log(`round robin, ana asks 4 times: ${rotation.join(", ")}`);
  console.log(`chair picks cy, ana asks:      ${chosen.join(", ")}`);
  console.log(`chair has no pick, ana asks:   ${noOpinion.join(", ")}`);
  console.log(`chair throws, ana asks:        ${broken.join(", ")}`);
  return { rotation, chosen, noOpinion, broken };
}

if (process.argv[1] === import.meta.filename) await main();
