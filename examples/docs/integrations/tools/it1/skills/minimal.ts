// The Skills page's minimal example: load SKILL.md files from a directory, check the install
// gates, register the skills, and run an agent that uses one of them.
import {
  createCapabilityPackInstallPlan,
  readCapabilityPackFromDirectory,
  registerCapabilityPackSkills,
  runAgent,
  SkillRegistry
} from "@omega/core";

export async function main(root: string) {
  const pack = await readCapabilityPackFromDirectory({ root, trustedLocal: true }); // (1)
  console.log(`skills: ${pack.skills.map((skill) => skill.manifest.name).join(", ")}`);

  const plan = createCapabilityPackInstallPlan(
    pack,
    { permissionDiffReviewed: true, memorySeedDiffReviewed: true }, // (2)
    {
      trustLocalSources: true, // (3)
      requirePinnedSource: false,
      requireDoctorPass: false,
      requireEvalPass: false,
      requireRollbackRef: false
    }
  );
  console.log(`install plan: ${plan.status}`);
  const skills = registerCapabilityPackSkills(new SkillRegistry(), pack, plan); // (4)

  const result = await runAgent(
    {
      name: "Support desk",
      instructions: "Answer customers in one sentence.",
      model: "openai:gpt-4o-mini",
      skills: ["local.refunds"] // (5)
    },
    "Order A-17 arrived 40 days ago. Can I get my money back?",
    { skills }
  );
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? ".");
