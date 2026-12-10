// RealtimeAppendOptions: label where a piece of input came from, and attach metadata to its
// realtime.input.appended event. Neither reaches the model.
import {
  OmegaRealtimeSession,
  OmegaRuntime,
  ProviderRegistry,
  createProviderFromModel
} from "@omega/core";

export async function main() {
  const session = new OmegaRealtimeSession({
    agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" },
    runtime: new OmegaRuntime({
      providers: new ProviderRegistry().register(createProviderFromModel("openai:gpt-4o-mini"))
    })
  });
  await session.appendInput("My order arrived broken."); // (1)
  await session.appendInput("Order 88, placed on the web shop.", {
    source: "frontend", // (2)
    metadata: { form: "order-picker", orderId: "88" } // (3)
  });
  const turn = await session.commitTurn(); // (4)
  const appended = (await session.events()).filter((e) => e.kind === "realtime.input.appended");
  const recorded = appended.map((e) => ({ source: e.data.source, metadata: e.data.metadata }));
  return { recorded, turn };
}

if (process.argv[1] === import.meta.filename) await main();
