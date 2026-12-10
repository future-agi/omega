// OmegaSessionOptions.history: earlier turns for one run. It takes effect per call only.
import { agent, createOmega, createProviderFromModel, type Message } from "@omega/core";

const EARLIER: Message[] = [
  { role: "user", content: "My name is Ada." },
  { role: "assistant", content: "Nice to meet you, Ada." }
];

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({ name: "Helper", instructions: "Answer briefly.", model: "openai:gpt-4o-mini" })
    ]
  });

  const perCall = await app.session().run("What is my name?", { history: EARLIER }); // (1)
  const onSession = await app.session({ history: EARLIER }).run("What is my name?"); // (2)
  const withSystem = await app.session().run("What is my name?", {
    history: perCall.messages // (3)
  });
  return { perCall, onSession, withSystem };
}

if (process.argv[1] === import.meta.filename) await main();
