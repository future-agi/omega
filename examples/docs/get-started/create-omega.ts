// An application: register the agent once with createOmega, then run it with app.run, or through a
// session that gives every run the same session id and user.
import { agent, createOmega, createProviderFromModel } from "@future-agi/omega-core";
import { getWeather } from "./hello.ts";

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-6-luna")], // (1)
    agents: [
      agent({
        name: "Weather helper",
        instructions: "Call get_weather, then answer in one sentence.",
        model: "openai:gpt-6-luna",
        tools: [getWeather]
      })
    ]
  });

  const once = await app.run("What's the weather in Lisbon today?"); // (2)
  const chat = app.session({ userId: "traveller-1" }); // (3)
  const inChat = await chat.run("And in Oslo?");

  console.log(`app.run: ${once.content}`);
  const kept = chat.id === inChat.sessionId ? "kept" : "lost";
  console.log(`session ${kept} its id: ${inChat.content}`);
  return { once, inChat, sessionId: chat.id };
}

if (process.argv[1] === import.meta.filename) await main();
