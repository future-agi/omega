// The how-to "Summarize long conversations": a thread store that keeps the last few turns word for word and folds
// older ones into a persistent summary. The summarizer here is scripted, so the example needs no key or network.
// `SummaryBufferThreadStore` comes from the @omega/core package root.
import { agent, createOmega, InMemoryThreadStore, type ModelProvider } from "@omega/core";
import { SummaryBufferThreadStore } from "@omega/core";

export function createStores() {
  const raw = new InMemoryThreadStore();
  const threads = new SummaryBufferThreadStore({
    store: raw, // (1)
    maxTokenLimit: 40, // (2)
    tokenCounter: (messages) => messages.length * 10,
    summarize: async ({ priorSummary, messages }) => // (3)
      `${priorSummary ?? "Earlier:"} ${messages.filter((m) => m.role === "user").map((m) => String(m.content)).join("; ")}.`
  });
  return { raw, threads };
}

export async function main() {
  const { raw, threads } = createStores();
  const provider: ModelProvider = {
    id: "scripted", supports: ["text"],
    async generate(request) { return { content: `Noted (${request.messages.length} messages sent).` }; }
  };
  const app = createOmega({
    providers: [provider],
    agents: [agent({ id: "assistant", name: "Assistant", instructions: "Answer briefly.", model: provider.id, tools: [], memory: false })],
    threadStore: threads // (1)
  });
  for (const input of ["I fly to Lisbon", "My gate is B12", "I want an aisle seat", "Book a taxi at 6"]) {
    await app.run(input, { sessionId: "trip" });
  }
  const loaded = await threads.load("trip");
  const state = await threads.getState("trip");
  return { loaded, state, rawCount: (await raw.load("trip")).length };
}
