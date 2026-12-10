import { describe, expect, it } from "vitest";
import { SkillRegistry } from "./skills.js";

function registry(): SkillRegistry {
  return new SkillRegistry()
    .register({
      name: "refund-policy",
      version: "1.0.0",
      description: "Refunds.",
      instructions: "Refund within 30 days.",
      memorySeeds: [{ scope: "agent", content: "seed" }]
    })
    .register({ name: "tone", version: "1.0.0", description: "Tone.", instructions: "Be brief." });
}

describe("SkillRegistry.list", () => {
  it("returns every registered skill when no names are given (absent = all, like tools)", () => {
    expect(registry().list().map((skill) => skill.name)).toEqual(["refund-policy", "tone"]);
    expect(registry().instructions(undefined)).toBe("Refund within 30 days.\n\nBe brief.");
  });

  it("returns no skills for an explicit empty list (skills: [] = none, like tools: [])", () => {
    const skills = registry();
    expect(skills.list([])).toEqual([]);
    expect(skills.instructions([])).toBe("");
    expect(skills.memorySeeds([])).toEqual([]);
  });

  it("returns the named skills and refuses an unknown name", () => {
    expect(registry().list(["tone"]).map((skill) => skill.name)).toEqual(["tone"]);
    expect(() => registry().list(["missing"])).toThrow(/Unknown skill/);
  });
});
