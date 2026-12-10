/**
 * A folder that runs reduced where the only skill is a project SKILL.md folder. The grade: the model got no skill
 * index and no `load_skill`, so it answered "there is no load_skill tool" and did not name directory trust or /trust.
 * The two tests that pin an empty index for this case (skill-files-loader.red.test.ts "(d) reduced with no user skill
 * file" and skill-files-trust.red.test.ts "(a) saved reduced after the index was built") hold the index text as is, so
 * the trust line reaches the model through `load_skill`: while directory trust withholds a project skill and no skill
 * is visible, the set offers `load_skill` with no name to take, its description carries the trust line, and a call
 * gets the same line. That holds for project skill files withheld at load; a set loaded trusted whose project skills a
 * reduced decision hides mid-session drops `load_skill` (live-controller-skill-files-trust.test.ts pins it). No project skill name, description or text reaches the tool list or the index. `omega run`
 * keeps its spec as it was in this case. Fresh HOME, OMEGA_HOME and CLAUDE_CONFIG_DIR per case; no model call.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ToolRegistry, type AgentSpec } from "@omega/core";
import { freshChatRoot, type ChatForgeSandboxRoot } from "./chat-forge-scripted.test-helper.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { LOAD_SKILL_TRUST_HINT, applyLearnedSkillsToRunSpec, loadLearnedSkillSet, type LearnedSkillSet } from "./learned-skills-loader.js";

const PROJECT_FOLDER = "wombat-folder";
const PROJECT_NAME = "wombat-release";
const PROJECT_DESCRIPTION = "Cut a WOMBAT-DESC release from the repository.";
const PROJECT_BODY = "WOMBAT-BODY: tag, build and publish.";

interface Sandbox { readonly root: ChatForgeSandboxRoot; readonly project: string; readonly env: NodeJS.ProcessEnv }

const disposers: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
});

function sandbox(prefix: string): Sandbox {
  const root = freshChatRoot(prefix);
  disposers.push(() => root.dispose());
  const env: NodeJS.ProcessEnv = { ...process.env, ...root.env };
  delete env["OMEGA_TUI_SIM_HARD_ISOLATION"];
  delete env["OMEGA_TUI_SIM_ALLOWED_TOOLS"];
  return { root, project: root.project, env };
}

/** The only skill: a project `.omega/skills/<folder>/SKILL.md`, whose folder name differs from its front-matter name. */
function withProjectSkill(box: Sandbox): void {
  const dir = path.join(box.project, ".omega", "skills", PROJECT_FOLDER);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${PROJECT_NAME}\ndescription: ${PROJECT_DESCRIPTION}\n---\n${PROJECT_BODY}\n`);
}

/** What the model receives from the set: the instructions it composes and each tool's name, description and schema. */
function modelView(set: LearnedSkillSet): string {
  return `${set.composeInstructions("BASE")}\n${JSON.stringify(set.tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })))}`;
}

function expectNoProjectText(text: string): void {
  expect(text).not.toContain(PROJECT_NAME);
  expect(text).not.toContain(PROJECT_FOLDER);
  expect(text).not.toContain("WOMBAT-DESC");
  expect(text).not.toContain("WOMBAT-BODY");
}

async function refusalOf(set: LearnedSkillSet, name: string): Promise<string> {
  try {
    await set.tools[0]!.execute({ name }, {} as never);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error(`load_skill returned text for ${name}`);
}

describe("a reduced folder whose only skill is a project skill file", () => {
  it("reduced at load: load_skill is offered with the trust line, and the model sees no project skill text", async () => {
    const box = sandbox("s6-hint-a-");
    withProjectSkill(box);
    recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "reduced", sessionId: "test", env: box.env });
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.entries).toEqual([]);
    expect(set.tools.map((tool) => tool.name)).toEqual(["load_skill"]);
    expect(set.tools[0]!.description).toContain(LOAD_SKILL_TRUST_HINT);
    expect(set.composeInstructions("BASE")).toBe("BASE");
    expectNoProjectText(modelView(set));
    const refusal = await refusalOf(set, PROJECT_NAME);
    expect(refusal).toContain(LOAD_SKILL_TRUST_HINT);
    expect(refusal).not.toContain("WOMBAT-DESC");
    expect(refusal).not.toContain("WOMBAT-BODY");
    const other = await refusalOf(set, "release");
    expect(other).toContain(LOAD_SKILL_TRUST_HINT);
    expectNoProjectText(other);
  });

  it("saved reduced after a trusted load (guard): load_skill leaves the tool list, as the live controller pins", async () => {
    const box = sandbox("s6-hint-b-");
    withProjectSkill(box);
    recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "trusted", sessionId: "test", env: box.env });
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.composeInstructions("BASE")).toContain(PROJECT_NAME);
    expect(set.tools[0]!.description).not.toContain(LOAD_SKILL_TRUST_HINT);
    recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "reduced", sessionId: "test", env: box.env });
    expect(set.tools).toEqual([]);
    expectNoProjectText(modelView(set));
  });

  it("trusted (guard): the index and load_skill carry the project skill, and no trust line is shown", async () => {
    const box = sandbox("s6-hint-c-");
    withProjectSkill(box);
    recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "trusted", sessionId: "test", env: box.env });
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.composeInstructions("BASE")).toContain(`- ${PROJECT_NAME} (skill file · project .omega/skills): Cut a WOMBAT-DESC release from the repository.`);
    expect(modelView(set)).not.toContain(LOAD_SKILL_TRUST_HINT);
    expect(((await set.tools[0]!.execute({ name: PROJECT_NAME }, {} as never)) as { text: string }).text).toContain(PROJECT_BODY);
    expect(await refusalOf(set, "release")).not.toContain(LOAD_SKILL_TRUST_HINT);
  });

  it("a session tool policy that refuses load_skill: the reduced folder offers no tool", async () => {
    const box = sandbox("s6-hint-e-");
    withProjectSkill(box);
    recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "reduced", sessionId: "test", env: box.env });
    const refusedByCaller = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env, admitTool: () => false });
    expect(refusedByCaller.tools).toEqual([]);
    const isolated = await loadLearnedSkillSet({ workspaceRoot: box.project, env: { ...box.env, OMEGA_TUI_SIM_HARD_ISOLATION: "1", OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["tool_search"]) } });
    expect(isolated.tools).toEqual([]);
    expect(isolated.composeInstructions("BASE")).toBe("BASE");
    const admitted = await loadLearnedSkillSet({ workspaceRoot: box.project, env: { ...box.env, OMEGA_TUI_SIM_HARD_ISOLATION: "1", OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["load_skill"]) } });
    expect(admitted.tools.map((tool) => tool.name)).toEqual(["load_skill"]);
  });

  it("omega run in the reduced folder (guard): the spec and the run's tools are as they were", async () => {
    const box = sandbox("s6-hint-d-");
    withProjectSkill(box);
    recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "reduced", sessionId: "test", env: box.env });
    const agent: AgentSpec = { id: "a", name: "A", instructions: "BASE", model: "echo" };
    const tools = new ToolRegistry();
    const notes: string[] = [];
    expect(await applyLearnedSkillsToRunSpec(agent, tools, { workspaceRoot: box.project, env: box.env, note: (text) => void notes.push(text) })).toBe(agent);
    expect(tools.get("load_skill")).toBeUndefined();
    expect(notes).toEqual([]);
  });
});
