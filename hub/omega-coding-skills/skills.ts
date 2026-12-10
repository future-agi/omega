// Reads the skill folders this entry ships (the repository's skills/ folder, which `omega hub add`
// copies). The runner names that folder in OMEGA_HUB_FILES; nothing here runs a model.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export interface Skill {
  readonly folder: string;
  readonly name: string;
  readonly description: string;
  readonly license: string;
  readonly files: number;
}

/** The folder the skills are in: OMEGA_HUB_FILES, which `omega hub run` and `omega hub check` set. */
export function skillsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.OMEGA_HUB_FILES;
  if (!root) throw new Error("OMEGA_HUB_FILES is not set: run this entry with `omega hub run omega-coding-skills`.");
  return root;
}

function countFiles(dir: string): number {
  return readdirSync(dir, { withFileTypes: true }).reduce((total, entry) => total + (entry.isDirectory() ? countFiles(path.join(dir, entry.name)) : 1), 0);
}

/** Every skill: one folder with a SKILL.md whose frontmatter has a name, a description and a license. */
export function readSkills(root = skillsRoot()): Skill[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((folder) => {
      const text = readFileSync(path.join(root, folder, "SKILL.md"), "utf8");
      const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
      const field = (key: string) => new RegExp(`^${key}:\\s*(.+)$`, "m").exec(front)?.[1]?.trim() ?? "";
      return { folder, name: field("name"), description: field("description"), license: field("license"), files: countFiles(path.join(root, folder)) };
    });
}

/** The first sentence of a description, for a one-line listing. */
export function firstSentence(text: string): string {
  const match = /^(.+?[.])(?:\s|$)/.exec(text);
  return match?.[1] ?? text;
}
