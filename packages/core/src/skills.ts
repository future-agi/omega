import type { MemoryRecord, SkillManifest, SkillName } from "./types.js";

export class SkillRegistry {
  private readonly skills = new Map<SkillName, SkillManifest>();

  register(skill: SkillManifest): this {
    if (this.skills.has(skill.name)) {
      throw new Error(`Skill already registered: ${skill.name}`);
    }
    this.skills.set(skill.name, skill);
    return this;
  }

  /** Replaces a registered skill (an upgrade); a name that is not registered is an error, so a typo cannot add a skill. */
  replace(skill: SkillManifest): this {
    if (!this.skills.has(skill.name)) {
      throw new Error(`Skill is not registered: ${skill.name}`);
    }
    this.skills.set(skill.name, skill);
    return this;
  }

  get(name: SkillName): SkillManifest | undefined {
    return this.skills.get(name);
  }

  list(names?: readonly SkillName[]): SkillManifest[] {
    if (names === undefined) { // absent = every skill; [] = none, as with an agent's `tools`
      return Array.from(this.skills.values());
    }
    return names.map((name) => {
      const skill = this.skills.get(name);
      if (!skill) {
        throw new Error(`Unknown skill requested by agent spec: ${name}`);
      }
      return skill;
    });
  }

  instructions(names?: readonly SkillName[]): string {
    return this.list(names)
      .map((skill) => skill.instructions)
      .filter((value): value is string => Boolean(value))
      .join("\n\n");
  }

  memorySeeds(names?: readonly SkillName[]): Array<Pick<MemoryRecord, "scope" | "content" | "tags" | "importance" | "metadata">> {
    return this.list(names).flatMap((skill) => skill.memorySeeds ?? []);
  }
}

export function defineSkill(skill: SkillManifest): SkillManifest {
  return skill;
}
