/** A broken plugin registry in `/mcp`, and the start line on project skills that a folder without trust holds back. */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { freshChatRoot, type ChatForgeSandboxRoot } from "./chat-forge-scripted.test-helper.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { loadLearnedSkillSet, withheldSkillsNotice } from "./learned-skills-loader.js";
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
