// Tutorial "Share your agent, team or skill", step 3: the placeholder rule moves out of the
// translator's instructions into a skill, a folder with one SKILL.md. The team loads the folder and
// the translator names the skill, so the rule reaches the model from the file you share.
import { fileURLToPath } from "node:url";
import {
  SkillRegistry,
  agent,
  createCapabilityPackInstallPlan,
  createProviderFromModel,
  readCapabilityPackFromDirectory,
  registerCapabilityPackSkills,
  type ModelProvider
} from "@future-agi/omega-core";
import { summary, translate } from "./01-team.ts";

export const SKILLS_DIR = fileURLToPath(new URL("./skills", import.meta.url));

/** Read every SKILL.md under `root`, check the pack, and register its skills. */
export async function loadSkills(root = SKILLS_DIR) {
  const pack = await readCapabilityPackFromDirectory({ root, trustedLocal: true }); // (1)
  const plan = createCapabilityPackInstallPlan(
    pack,
    { permissionDiffReviewed: true, memorySeedDiffReviewed: true },
    {
      trustLocalSources: true, // (2)
      requirePinnedSource: false,
      requireDoctorPass: false,
      requireEvalPass: false,
      requireRollbackRef: false
    }
  );
  return registerCapabilityPackSkills(new SkillRegistry(), pack, plan);
}

export function translator(model: string) {
  return agent({
    name: "Translator",
    instructions: "Translate the strings you are given. Answer one line per string: key = text.",
    model,
    tools: [],
    skills: ["local.placeholders"] // (3)
  });
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const skills = await loadSkills();
  console.log(`skills: ${skills.list().map((skill) => skill.name).join(", ")}`);
  const run = await translate(provider, { translator: translator(provider.id), skills });
  for (const line of summary(run).slice(0, 3)) console.log(line);
  return run;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
