// Tutorial "Give an agent skills, and keep only the ones that help", step 1: read a SKILL.md and
// see what Omega makes of it. Each step is a complete program that imports what the steps before
// it built.
import { fileURLToPath } from "node:url";
import { readCapabilityPackFromDirectory } from "@future-agi/omega-core";

/** The skills of this tutorial, one directory each. */
export const SKILLS_DIR = fileURLToPath(new URL("./skills", import.meta.url));
export const SALES_ANALYTICS = fileURLToPath(new URL("./skills/sales-analytics", import.meta.url));

export async function readSkill(root: string) {
  const pack = await readCapabilityPackFromDirectory({ root }); // (1)
  const [skill] = pack.skills; // (2)
  if (skill === undefined) throw new Error(`No SKILL.md under ${root}`);
  return { pack, skill: skill.manifest };
}

export async function main(root = SALES_ANALYTICS) {
  const { pack, skill } = await readSkill(root);
  console.log(`name: ${skill.name}`); // (3)
  console.log(`version: ${skill.version}`);
  console.log(`description: ${skill.description}`);
  console.log(`metadata.triggers: ${JSON.stringify(skill.metadata?.triggers)}`); // (4)
  console.log(`metadata.allowedTools: ${JSON.stringify(skill.metadata?.allowedTools)}`);
  const firstLine = skill.instructions?.split("\n")[0];
  console.log(`instructions: ${skill.instructions?.length} characters, from "${firstLine}"`); // (5)
  const { risk, mappingAssumptions } = pack.permissionDiff;
  console.log(`review: risk ${risk}; tool mapping ${mappingAssumptions.join(", ")}`); // (6)
  return { pack, skill };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
