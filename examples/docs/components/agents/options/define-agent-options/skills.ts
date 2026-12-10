// DefineAgentOptions: `skills`. A skill's instructions are added to the agent's system message.
// The skills live in a SkillRegistry passed to createOmega; the agent names the ones it uses.
import { agent, createOmega, createProviderFromModel, SkillRegistry } from "@omega/core";

export async function main() {
  const skills = new SkillRegistry()
    .register({
      name: "refund-policy",
      version: "1.0.0",
      description: "When a refund is allowed.",
      instructions: "Refunds are allowed within 30 days of delivery."
    })
    .register({
      name: "tone",
      version: "1.0.0",
      description: "House tone.",
      instructions: "Be brief and friendly."
    });

  const model = "openai:gpt-4o-mini";
  const instructions = "Decide refund requests.";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    skills, // (1)
    agents: [
      agent({
        id: "refunds",
        name: "Refunds",
        instructions,
        model,
        skills: ["refund-policy"] // (2)
      }),
      agent({ id: "plain", name: "Plain", instructions, model }), // (3)
      agent({ id: "empty", name: "Empty", instructions, model, skills: [] }) // (4)
    ]
  });

  const question = "Can I return a lamp delivered 10 days ago?";
  const named = await app.run("refunds", question);
  const unnamed = await app.run("plain", question);
  const empty = await app.run("empty", question);
  return { named, unnamed, empty };
}

if (process.argv[1] === import.meta.filename) await main();
