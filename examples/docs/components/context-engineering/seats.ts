// Context engineering, smallest example: one request built from four sources you control: the
// agent's instructions, memory recalled for the user, the conversation so far and the tools.
import {
  agent,
  createOmega,
  createProviderFromModel,
  InMemoryMemoryStore,
  tool,
  type Message
} from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  await memory.put({
    scope: "user",
    ownerId: "ada",
    content: "Ada wants a window seat, never a middle seat.", // (1)
    tags: ["preference"],
    importance: 0.8
  });
  const findSeats = tool({
    name: "find_seats",
    description: "Free seats on a flight.",
    inputSchema: { flight: "string" },
    execute: () => ({ free: ["14A", "14B", "22C"] })
  });

  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    memory,
    agents: [
      agent({
        name: "Seat picker",
        instructions: "Pick one free seat for the traveller.", // (2)
        model: "openai:gpt-4o-mini",
        tools: [findSeats], // (3)
        memory: { enabled: true, scopes: ["user"], topK: 3 }
      })
    ]
  });
  const history: Message[] = [
    { role: "user", content: "I fly TP123 tomorrow." },
    { role: "assistant", content: "Noted: TP123 tomorrow." }
  ];
  const result = await app.run("Pick a seat on TP123 for me.", { userId: "ada", history }); // (4)
  console.log(`answer: ${result.content}`);
  console.log(`recalled: ${result.memoriesRecalled?.map((record) => record.content).join("; ")}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
