// Carry a conversation across requests: store the transcript as JSON, keyed by the conversation id,
// and rebuild the session from that id on the next request. Tool turns survive the round trip.
import { agent, createOmega, createProviderFromModel, tool, type Message } from "@omega/core";

export async function main() {
  const lookUpFlight = tool({
    name: "look_up_flight",
    description: "Departure time of a flight.",
    inputSchema: { flight: "string" },
    execute: ({ flight }: { flight: string }) => ({ flight, departs: "07:40" })
  });
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Trip helper",
        instructions: "Answer in one sentence.",
        model: "openai:gpt-4o-mini",
        tools: [lookUpFlight]
      })
    ]
  });
  const saved = new Map<string, string>(); // (1)

  async function handle(conversationId: string, question: string) {
    const history: Message[] = JSON.parse(saved.get(conversationId) ?? "[]"); // (2)
    const chat = app.session({ id: conversationId }); // (3)
    const result = await chat.run(question, { history });
    const kept = result.messages.filter((message) => message.role !== "system");
    saved.set(conversationId, JSON.stringify(kept)); // (4)
    return result;
  }

  const first = await handle("thread-9", "When does TP123 leave?");
  const second = await handle("thread-9", "Which flight did I ask about?");
  const stored: Message[] = JSON.parse(saved.get("thread-9") ?? "[]");
  return { first, second, stored };
}

if (process.argv[1] === import.meta.filename) await main();
