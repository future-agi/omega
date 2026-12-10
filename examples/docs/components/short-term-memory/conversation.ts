// Short-term memory, smallest example: a session keeps the run identity, and the conversation is the
// `history` you pass to each run. Every run returns its full transcript in `result.messages`.
import { agent, createOmega, createProviderFromModel, type Message } from "@omega/core";

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Trip helper",
        instructions: "Answer in one sentence.",
        model: "openai:gpt-4o-mini"
      })
    ]
  });
  const chat = app.session({ id: "trip-1", userId: "traveller-1" }); // (1)
  let history: Message[] = []; // (2)

  for (const question of ["My flight to Lisbon leaves at 07:40.", "When does my flight leave?"]) {
    const result = await chat.run(question, { history }); // (3)
    history = result.messages.filter((message) => message.role !== "system"); // (4)
    console.log(`user: ${question}`);
    console.log(`assistant: ${result.content}`);
  }
  console.log(`session ${chat.id} carries ${history.length} messages`);
  return { sessionId: chat.id, history };
}

if (process.argv[1] === import.meta.filename) await main();
