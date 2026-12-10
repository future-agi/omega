/**
 * @module emit/skills-index
 *
 * The agent skills under `skills/<name>/SKILL.md` (docs spec A4.6 item 3, A4-CR3.12),
 * published in both discovery formats agents read today:
 *
 *   .well-known/skills/index.json         {"skills":[{"name","description","files":["SKILL.md",…]}]}
 *                                         (the shape Stripe, LangChain and Mem0 serve), with every
 *                                         file of each skill at .well-known/skills/<name>/<file>.
 *   .well-known/agent-skills/index.json   agentskills.io discovery 0.2.0: {"$schema", "skills":
 *                                         [{"name","type","description","url","digest"}]}. A skill that
 *                                         is only a SKILL.md is `type: "skill-md"`, served at
 *                                         <name>/SKILL.md; one with other files is `type: "archive"`,
 *                                         a deterministic <name>.tar.gz (emit/_tar.mjs). `digest` is the
 *                                         sha256 of the artifact's bytes.
 *   skill.md                              skills/omega-core/SKILL.md with its links made absolute (or
 *                                         relative to the site root), when that skill exists.
 *
 * Both indexes are written even when there are no skills yet (an empty list), so their
 * shape can always be checked. A SKILL.md without YAML frontmatter holding a valid `name`
 * (the directory's name: lowercase letters, digits and single hyphens, at most 64) and a
 * `description` (at most 1,024 characters) fails the build: an agent would reject it.
 * URLs are relative to the index that holds them (resolved per RFC 3986), or absolute under
 * an absolute `--base-url`.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { agentContext } from "./_agent.mjs";
import { assertShape } from "./_shapes.mjs";
import { tarGz } from "./_tar.mjs";
import { twinRenderer } from "./_twin.mjs";
import { siteHref } from "./_urls.mjs";

export const SKILLS_DIR = "skills";
export const CORE_SKILL = "omega-core";
export const DISCOVERY_SCHEMA = "https://schemas.agentskills.io/discovery/0.2.0/schema.json";
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** The `key: value` pairs of a Markdown file's YAML frontmatter (plain, quoted and `>` / `|` block values), or null. */
export function frontmatter(text) {
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  if (lines[0] !== "---") return null;
  const end = lines.indexOf("---", 1);
  if (end < 0) return null;
  const fields = {};
  for (let index = 1; index < end; index += 1) {
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[index]);
    if (!match) continue;
    let value = match[2].trim();
    if (/^[>|][-+]?$/.test(value)) {
      const block = [];
      while (index + 1 < end && (/^\s+\S/.test(lines[index + 1]) || lines[index + 1].trim() === "")) block.push(lines[(index += 1)].trim());
      value = value.startsWith(">") ? block.join(" ").replace(/\s+/g, " ").trim() : block.join("\n").trim();
    } else if (/^"(.*)"$/.test(value)) {
      try {
        value = JSON.parse(value);
      } catch {
        value = value.slice(1, -1);
      }
    } else if (/^'(.*)'$/.test(value)) value = value.slice(1, -1).replace(/''/g, "'");
    fields[match[1]] = value;
  }
  return fields;
}

function filesUnder(root, relative = "") {
  const entries = readdirSync(path.join(root, relative), { withFileTypes: true }).sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return entries.flatMap((entry) => {
    if (entry.name.startsWith(".")) return [];
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return filesUnder(root, child);
    return entry.isFile() ? [child] : [];
  });
}

/** Every skill of the repository: `[{ name, description, directory, files }]`, sorted by name. */
export function repositorySkills(repoRoot) {
  let names = [];
  try {
    names = readdirSync(path.join(repoRoot, SKILLS_DIR), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
  const skills = [];
  for (const name of names) {
    const directory = `${SKILLS_DIR}/${name}`;
    let text;
    try {
      text = readFileSync(path.join(repoRoot, directory, "SKILL.md"), "utf8");
    } catch {
      continue; // not a skill directory
    }
    const fields = frontmatter(text);
    const problem = !fields
      ? "has no YAML frontmatter"
      : fields.name !== name
        ? `names itself ${JSON.stringify(fields.name)}; the name must be the directory's, ${name}`
        : !NAME.test(name) || name.length > 64
          ? "has a name that is not lowercase letters, digits and single hyphens (at most 64)"
          : typeof fields.description !== "string" || fields.description === "" || fields.description.length > 1024
            ? "needs a description of 1 to 1,024 characters"
            : null;
    if (problem) throw new Error(`${directory}/SKILL.md ${problem}`);
    skills.push({ name, description: fields.description, directory, files: filesUnder(path.join(repoRoot, directory)) });
  }
  return skills;
}

const digest = (data) => `sha256:${createHash("sha256").update(data).digest("hex")}`;

export const emitter = {
  name: "skills-index",
  order: 52,
  async emit(site) {
    const { repoRoot, config } = site;
    const context = agentContext(site);
    const skills = repositorySkills(repoRoot);
    const simple = { skills: [] };
    const discovery = { $schema: DISCOVERY_SCHEMA, skills: [] };
    for (const skill of skills) {
      simple.skills.push({ name: skill.name, description: skill.description, files: skill.files });
      const read = (file) => readFileSync(path.join(repoRoot, skill.directory, ...file.split("/")));
      for (const file of skill.files) await site.copyFile(`${skill.directory}/${file}`, `.well-known/skills/${skill.name}/${file}`);
      const archive = skill.files.length > 1;
      const target = archive ? `.well-known/agent-skills/${skill.name}.tar.gz` : `.well-known/agent-skills/${skill.name}/SKILL.md`;
      const data = archive ? tarGz(skill.files.map((file) => ({ path: file, data: read(file) }))) : read("SKILL.md");
      await site.writeFile(target, data);
      discovery.skills.push({
        name: skill.name,
        type: archive ? "archive" : "skill-md",
        description: skill.description,
        url: siteHref(".well-known/agent-skills/index.json", target, config.baseUrl),
        digest: digest(data)
      });
    }
    for (const [file, value] of [
      [".well-known/skills/index.json", simple],
      [".well-known/agent-skills/index.json", discovery]
    ]) {
      assertShape(file, value);
      const text = `${JSON.stringify(value, null, 2)}\n`;
      context.record(file, text);
      await site.writeFile(file, text);
    }

    const core = skills.find((skill) => skill.name === CORE_SKILL);
    if (core) {
      const sourcePath = `${core.directory}/SKILL.md`;
      const page = { slug: "skill", sourcePath, markdown: readFileSync(path.join(repoRoot, sourcePath), "utf8"), headings: [] };
      const text = twinRenderer(site).twin(page, "skill.md");
      context.record("skill.md", text);
      await site.writeFile("skill.md", text);
    }
  }
};
