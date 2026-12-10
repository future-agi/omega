// Instructions and skills: the system prompt is the agent's instructions, then the instructions of
// its skills, then recalled memory, joined by blank lines.
import {
  agent,
  createOmega,
  createProviderFromModel,
  defineSkill,
  SkillRegistry
} from "@omega/core";

export async function main() {
  const skills = new SkillRegistry()
    .register(defineSkill({
      name: "concise",
      version: "1.0.0",
      description: "Short answers.",
      instructions: "Answer in at most two sentences." // (1)
    }))
    .register(defineSkill({
      name: "cite-sources",
      version: "1.0.0",
      description: "Name the source of every figure.",
      instructions: "Name the source of every figure you give."
    }));

  const model = "openai:gpt-4o-mini";
  const travel = { instructions: "You answer travel questions.", model };
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    skills, // (2)
    agents: [
      agent({ ...travel, id: "brief", name: "Brief", skills: ["concise"] }),
      agent({ ...travel, id: "unlisted", name: "Unlisted" }), // (3)
      agent({ ...travel, id: "empty", name: "Empty", skills: [] }),
      agent({ ...travel, id: "typo", name: "Typo", skills: ["consise"] })
    ]
  });
  const question = "How long is the flight to Lisbon?";
  const brief = await app.run("brief", question);
  const unlisted = await app.run("unlisted", question);
  const empty = await app.run("empty", question);
  let typo = "";
  try {
    await app.run("typo", question);
  } catch (error) {
    typo = (error as Error).message; // (4)
  }
  return { brief, unlisted, empty, typo };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
