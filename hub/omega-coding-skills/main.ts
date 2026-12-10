// List the Omega coding skills, one line each, and check their frontmatter.
import { firstSentence, readSkills } from "./skills.ts";

if (process.argv[1] === import.meta.filename) {
  const skills = readSkills();
  console.log(`${skills.length} skills for coding agents that write Omega code:`);
  for (const skill of skills) {
    console.log(`- ${skill.name} (${skill.files} file${skill.files === 1 ? "" : "s"}, ${skill.license})`);
    console.log(`    ${firstSentence(skill.description)}`);
  }
  const invalid = skills.filter((skill) => skill.name !== skill.folder || skill.description.length < 20);
  console.log(invalid.length === 0 ? "Every SKILL.md names its folder and says when to use it." : `Check these: ${invalid.map((skill) => skill.folder).join(", ")}`);
}
