/** A broken plugin registry in `/mcp`, and the start line on project skills that a folder without trust holds back. */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { freshChatRoot, type ChatForgeSandboxRoot } from "./chat-forge-scripted.test-helper.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { learnedSkillRows, loadLearnedSkillSet, skillsNotUsed, withheldSkillsNotice } from "./learned-skills-loader.js";
import { formatMcpInventory } from "./status-formatters.js";

let root: ChatForgeSandboxRoot | undefined;
afterEach(() => {
  root?.dispose();
  root = undefined;
});

const inventory = (mcpNotes: readonly string[]) =>
  formatMcpInventory({
    json: false,
    workspaceRoot: "/tmp/ws",
    tools: [],
    mcpToolNames: new Set<string>(),
    mcpServers: [],
    mcpNotes,
  });

/** The start line of a project with these skill folders. */
async function noticeFor(names: readonly string[], trusted = false): Promise<string> {
  root = freshChatRoot("skills-start-");
  const env = { ...process.env, ...root.env };
  for (const name of names) {
    const folder = path.join(root.project, ".claude", "skills", name);
    mkdirSync(folder, { recursive: true });
    const text = `---\nname: ${name}\ndescription: SECRET-DESCRIPTION\n---\nBody.\n`;
    writeFileSync(path.join(folder, "SKILL.md"), text);
  }
  if (trusted)
    recordDirectoryTrustDecision({
      workspaceRoot: root.project,
      decision: "trusted",
      sessionId: "test",
      env,
    });
  return withheldSkillsNotice(await loadLearnedSkillSet({ workspaceRoot: root.project, env }));
}

describe("/mcp with no server", () => {
  it("says why a plugin brought none", () => {
    const note = "plugin registry: unreadable, not started: it is not valid JSON";
    expect(inventory([note])).toContain(`\n  ${note}\n  No MCP servers configured.`);
  });

  it("prints what it always did when there is nothing to say", () => {
    expect(inventory([]).startsWith("\n  No MCP servers configured. Add one:\n")).toBe(true);
  });
});

describe("the same for a person in the full-screen chat", () => {
  const says = (...names: string[]) =>
    skillsNotUsed({
      withheldFiles: names.map((name) => ({ name, kind: "skill file", reason: "r", source: "s" })),
    });
  it("says in plain words what is left alone, why, and what changes it", () => {
    expect(says()).toBeUndefined();
    expect(says("deploy-check")).toBe(
      "Omega does not use the skill of this folder (deploy-check), because you have not said that you trust it. /trust asks again.",
    );
    expect(says("a1", "a2", "a3", "a4", "a5", "a6")).toContain("the 6 skills of this folder (a1, a2, a3, a4, a5 and 1 more), because");
  });
});

describe("`/skills` in the full-screen chat", () => {
  const rowsWith = async (options: { off?: boolean; skill?: boolean }): Promise<readonly string[]> => {
    if (options.skill === true) await noticeFor(["deploy-check"]);
    else root = freshChatRoot("skills-list-");
    const { project: workspaceRoot, env } = root!;
    const set = await loadLearnedSkillSet({
      workspaceRoot,
      env: { ...process.env, ...env },
      ...(options.off === true ? { off: true } : {}),
    });
    return learnedSkillRows(set, true);
  };

  it("names a skill of a folder that is not trusted, and why, once", async () => {
    expect(await rowsWith({ skill: true })).toEqual([
      "Not used, because you have not said that you trust this folder. /trust asks again:",
      expect.stringMatching(/^ {2}• deploy-check {2}\(.*SKILL\.md\)$/u),
    ]);
  });

  it("always says why nothing is loaded, also where there is no such skill", async () => {
    expect(await rowsWith({})).toEqual([
      expect.stringMatching(/^◇ Stored skills: none loaded; this directory runs reduced/u),
    ]);
    root?.dispose();
    expect(await rowsWith({ off: true, skill: true })).toEqual([
      "◇ Stored skills: none loaded; --no-learned-skills is set, so no stored skill or runbook is loaded.",
    ]);
  });
});

describe("the start line on skills of a folder that is not trusted", () => {
  it("names them, and shows no description", async () => {
    expect(await noticeFor(["deploy-check"])).toBe(
      "omega chat: 1 skill of this project is not loaded, because this directory is not trusted: deploy-check. /skills lists them.\n",
    );
  });

  it("names five and counts the rest", async () => {
    const notice = await noticeFor(["a1", "a2", "a3", "a4", "a5", "a6", "a7"]);
    expect(notice).toContain("7 skills of this project are not loaded");
    expect(notice).toContain(": a1, a2, a3, a4, a5 and 2 more. ");
  });

  it("is empty in a trusted folder and in one without skills", async () => {
    expect(await noticeFor(["deploy-check"], true)).toBe("");
    root?.dispose();
    expect(await noticeFor([])).toBe("");
  });
});
