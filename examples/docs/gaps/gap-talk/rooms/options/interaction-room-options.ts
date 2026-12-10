// Interaction room options and routing options: the default id generator, onDeliver's arguments,
// role and metadata (labels only), an empty addresseeIds (a broadcast) and RouteOptions.metadata, which is
// recorded on each delivery record and handed to onDeliver with it.
import { OMEGA_SEMANTIC_MEDIA_PROTOCOL, createInteractionRoom } from "@omega/core";
import type { InteractionParticipant, SemanticMediaFrame } from "@omega/core";

const frame = (frameId: string): SemanticMediaFrame => ({
  protocol: OMEGA_SEMANTIC_MEDIA_PROTOCOL, frameId, timestampMs: 0,
  turnSignal: "start", fidelity: "semantic"
});

export async function main() {
  const calls: string[] = [];
  const moderator: InteractionParticipant = {
    id: "mod", kind: "human", displayName: "Moderator", role: "moderator", // (1)
    metadata: { locale: "en-GB" },
    permissions: { canSpeak: false, canHear: true, canAddress: true }
  };
  const bot: InteractionParticipant = {
    id: "bot", kind: "agent", displayName: "Bot",
    permissions: { canSpeak: true, canHear: true, canAddress: true }
  };
  const room = createInteractionRoom({
    participants: [moderator, bot],
    onDeliver: (delivered, from, to, turnSignal, delivery) => { // (2)
      calls.push(`${delivered.frameId}: ${from.displayName} -> ${to.displayName}, ${turnSignal}, metadata ${JSON.stringify(delivery?.metadata)}`);
    }
  });

  const moderatorSpeaks = room.route(frame("f1"), "mod");
  const toEveryone = room.route(frame("f2"), "bot", { addresseeIds: [] }); // (3)
  const tagged = room.route(frame("f3"), "bot", {
    addresseeIds: ["mod"],
    metadata: { ticket: "T-9" } // (4)
  });

  const ids = room.deliveryLog().map((entry) => entry.deliveryId);
  const moderatorBlocked = moderatorSpeaks.traces.map((trace) => trace.blockReason);
  const emptyAddressees = toEveryone.traces.map((trace) => trace.toId);
  const taggedTrace = tagged.traces[0];
  console.log(`delivery ids: ${ids.join(", ")}`);
  console.log(`moderator speaks: ${moderatorBlocked.join(", ")}`);
  console.log(`empty addresseeIds reach: ${emptyAddressees.join(", ")}`);
  console.log(`route metadata on the trace: ${JSON.stringify(taggedTrace?.metadata)}`);
  for (const call of calls) console.log(`onDeliver ${call}`);
  return { ids, moderatorBlocked, emptyAddressees, taggedTrace, calls };
}

if (process.argv[1] === import.meta.filename) await main();
