// Reads the skill pack in skills/ and checks each SKILL.md: the name equals the folder, and a
// description and a version exist. No model runs: a skill is files an agent reads.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export interface Skill {
  readonly folder: string;
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly triggers: string[];
  readonly tools: string[];
  readonly problems: string[];
}

function parseList(front: string, key: string): string[] {
  const inline = new RegExp(`^${key}:\\s*\\[(.*)\\]\\s*$`, "m").exec(front)?.[1];
  if (inline !== undefined) return inline.split(",").map((item) => item.trim()).filter(Boolean);
  const block = new RegExp(`^${key}:\\s*\\n((?:\\s+- .*\\n?)+)`, "m").exec(front)?.[1] ?? "";
  return block.split("\n").map((line) => line.replace(/^\s+- /, "").trim()).filter(Boolean);
}

/** The skills under `root`: one folder per skill, each with a SKILL.md and its frontmatter. */
export function readSkills(root = path.join(import.meta.dirname, "skills")): Skill[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((folder) => {
      const text = readFileSync(path.join(root, folder, "SKILL.md"), "utf8");
      const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
      const field = (key: string) => new RegExp(`^${key}:\\s*(.+)$`, "m").exec(front)?.[1]?.trim() ?? "";
      const skill = { folder, name: field("name"), description: field("description"), version: field("version"), triggers: parseList(front, "triggers"), tools: parseList(front, "allowed-tools") };
      const problems = [];
      if (skill.name !== folder) problems.push(`name "${skill.name}" differs from the folder`);
      if (skill.description === "") problems.push("no description");
      if (skill.version === "") problems.push("no version");
      return { ...skill, problems };
    });
}

/** The exit code of a run: 0 when every skill is well formed, 1 when any has a problem (the hub contract). */
export const exitCodeFor = (skills: readonly { readonly problems: readonly string[] }[]): number => (skills.every((skill) => skill.problems.length === 0) ? 0 : 1);

if (process.argv[1] === import.meta.filename) {
  const skills = readSkills();
  console.log(`${skills.length} skills in the pack`);
  for (const skill of skills) {
    const extra = [skill.triggers.length > 0 ? `triggers: ${skill.triggers.join(", ")}` : "", skill.tools.length > 0 ? `tools: ${skill.tools.join(", ")}` : ""].filter(Boolean).join("; ");
    console.log(`- ${skill.name} v${skill.version}: ${skill.description}${extra ? ` (${extra})` : ""}`);
    for (const problem of skill.problems) console.log(`  problem: ${problem}`);
  }
  process.exitCode = exitCodeFor(skills);
}
