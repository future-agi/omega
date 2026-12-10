// OmegaRealtimeSessionOptions: recordingMode and eventSink.
import {
  OmegaRealtimeSession,
  audioPart,
  type RealtimeEvent,
  type RealtimeEventSink
} from "@omega/core";

export async function main() {
  const agent = { id: "desk", name: "Desk", instructions: "x", model: "openai:gpt-4o-mini" };
  const clip = audioPart({ data: "UklGRg==", mimeType: "audio/wav" });

  const summarized = new OmegaRealtimeSession({ agent }); // (1)
  await summarized.appendInput(clip);

  const full = new OmegaRealtimeSession({ agent, recordingMode: "content" }); // (2)
  await full.appendInput(clip);

  const shipped: RealtimeEvent[] = [];
  const sink: RealtimeEventSink = { record: (event) => { shipped.push(event); } }; // (3)
  const shipping = new OmegaRealtimeSession({ agent, eventSink: sink });
  await shipping.appendInput("hello");

  const part = async (session: OmegaRealtimeSession) => (await session.events())[1]!.data.part;
  return {
    summarized: await part(summarized),
    full: await part(full),
    shippedKinds: shipped.map((event) => event.kind),
    readBack: await shipping.events()
  };
}
