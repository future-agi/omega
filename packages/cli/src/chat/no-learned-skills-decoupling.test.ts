import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadLearnedSkillSet, LOAD_SKILL_TOOL_NAME } from "./learned-skills-loader.js";
import { unknownChatTuiFlags } from "../chat-command/tui-routing.js";

describe("decouple --no-learned-skills from static SKILL.md folders", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupSkillFixture(): { workspaceRoot: string; omegaHome: string } {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "omega-skill-decouple-"));
    dirs.push(tmp);
    const workspaceRoot = path.join(tmp, "project");
    const omegaHome = path.join(tmp, "omega-home");
    const skillDir = path.join(omegaHome, "skills", "custom-workflow");
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
    mkdirSync(path.join(skillDir, "references"), { recursive: true });
    writeFileSync(path.join(skillDir, "scripts", "helper.py"), "print('ok')\n", "utf8");
    writeFileSync(path.join(skillDir, "references", "guide.md"), "# Guide\n", "utf8");
    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      [
        "---",
        "name: custom-workflow",
        "description: Static curated workflow guide.",
        "---",
        "Follow these steps when handling custom workflow requests.",
      ].join("\n"),
      "utf8",
    );
    return { workspaceRoot, omegaHome };
  }

  it("keeps static SKILL.md folders and load_skill enabled when off (--no-learned-skills) is true, returning skillDir and bundledFiles", async () => {
    const { workspaceRoot, omegaHome } = setupSkillFixture();
    const set = await loadLearnedSkillSet({
      workspaceRoot,
      env: { ...process.env, OMEGA_HOME: omegaHome },
      off: true,
    });

    expect(set.entries.map((entry) => entry.name)).toContain("custom-workflow");
    expect(set.tools.map((tool) => tool.name)).toContain(LOAD_SKILL_TOOL_NAME);
    expect(set.composeInstructions("Base instructions.")).toContain("custom-workflow");

    const loadSkill = set.tools.find((tool) => tool.name === LOAD_SKILL_TOOL_NAME)!;
    const res = await loadSkill.execute({ name: "custom-workflow" }, {} as never) as Record<string, unknown>;
    expect(res["skillDir"]).toBe(path.join(omegaHome, "skills", "custom-workflow"));
    expect(res["bundledFiles"]).toEqual(["references/guide.md", "scripts/helper.py"]);
  });

  it("disables both learned stores and static SKILL.md folders when skillsOff (--no-skills) is true", async () => {
    const { workspaceRoot, omegaHome } = setupSkillFixture();
    const set = await loadLearnedSkillSet({
      workspaceRoot,
      env: { ...process.env, OMEGA_HOME: omegaHome },
      skillsOff: true,
    });

    expect(set.entries).toEqual([]);
    expect(set.tools).toEqual([]);
    expect(set.withheld).toBe("--no-skills is set, so no skill or runbook is loaded");
    expect(unknownChatTuiFlags(["--no-skills"])).toEqual([]);
  });
});
