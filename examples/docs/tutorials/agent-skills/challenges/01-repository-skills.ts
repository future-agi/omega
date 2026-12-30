// Challenge 1 of "Give an agent skills, and keep only the ones that help": the skills this
// repository ships for coding agents are SKILL.md folders too. Load them and list them.
import { fileURLToPath } from "node:url";
import { readCapabilityPackFromDirectory } from "@future-agi/omega-core";

/** The repository's `skills/` directory, five levels up from this file. */
export const REPOSITORY_SKILLS = fileURLToPath(new URL("../../../../../skills", import.meta.url));

export async function main(root = REPOSITORY_SKILLS) {
  const pack = await readCapabilityPackFromDirectory({ root }); // (1)
  for (const { manifest } of pack.skills) {
    const size = manifest.instructions?.length ?? 0;
    console.log(`${manifest.name} (${manifest.metadata?.license}): ${size} characters`); // (2)
  }
  return pack;
}

if (process.argv[1] === import.meta.filename) await main();
