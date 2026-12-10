// The session underneath the room: append input, commit a turn, and read the recorded events back.
import {
  OmegaRealtimeSession,
  OmegaRuntime,
  ProviderRegistry,
  buildRealtimeReplay,
  createProviderFromModel,
  textPart
} from "@omega/core";

export async function main() {
  const session = new OmegaRealtimeSession({
    agent: {
      id: "support-desk",
      name: "Support desk",
      instructions: "You answer callers in one short sentence.",
      model: "openai:gpt-4o-mini"
    },
    runtime: new OmegaRuntime({
      providers: new ProviderRegistry().register(createProviderFromModel("openai:gpt-4o-mini"))
    }),
    sessionId: "call-7"
  });
  await session.appendInput("Order 88,"); // (1)
  await session.appendInput(textPart("is it shipped yet?"));
  const turn = await session.commitTurn(); // (2)
  await session.close("caller hung up"); // (3)

  const events = await session.events(); // (4)
  const replay = buildRealtimeReplay(events, session.sessionId);
  console.log(`turn ${turn.turnIndex}: ${String(turn.output.content)}`);
  console.log(`status: ${session.status}; replay: ${replay.turns.length} turn(s)`);
  for (const kind of new Set(events.map((event) => event.kind))) console.log(kind);
  return { turn, events, replay };
}
