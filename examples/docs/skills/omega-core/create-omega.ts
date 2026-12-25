// The omega-core skill's application example: createOmega registers agents and providers once, then
// app.run answers one request and app.session() carries a user's conversation across turns.
import { createProviderFromModel } from "@future-agi/omega-core";
import { agent, createOmega } from "@future-agi/omega-sdk";

export async function main() {
  const assistant = agent({
    name: "Assistant",
    instructions: "Answer in one short sentence. Use the memory context when it holds the answer.",
    model: "openai:gpt-6-luna",
    memory: {
      enabled: true,
      scopes: ["session"], // recall this session's earlier turns
      writeUserMessages: true,
      writeAssistantMessages: true
    }
  });
  const app = createOmega({
    // createOmega does not infer providers from model strings: pass them.
    providers: [createProviderFromModel("openai:gpt-6-luna")],
    agents: [assistant]
  });

  const once = await app.run("Say hello.");

  const chat = app.session({ userId: "user-1" });
  await chat.run("My favourite number is 7.");
  const later = await chat.run("What is my favourite number?");
  console.log(once.content, later.content);
  return { once, later, sessionId: chat.id };
}

if (process.argv[1] === import.meta.filename) await main();
