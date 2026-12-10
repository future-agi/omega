/**
 * `load_skill` on a project skill that directory trust withholds, when the call carries a key besides `name` (a model
 * often adds one, such as `reason`). The walk-lead grade: "load_skill on a withheld project skill fails as 'Invalid
 * input … must be one of "house-…' with the hint 'Check the connection and configuration, then retry.'", which names
 * neither directory trust nor /trust. The rule: the call gets the trust refusal, not the input schema's message, and the
 * line-mode card shows the refusal as a cause line and a `Next:` line with the trust command. `--json` carries the
 * same `{ code, cause, next }`. Line-mode chat (`omega chat --no-tui`) with a scripted model on 127.0.0.1; fresh HOME,
 * OMEGA_HOME and CLAUDE_CONFIG_DIR per case.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ToolRegistry, type ToolResult } from "@omega/core";
import { call, freshChatRoot, runChatSession, startScriptedModel, type ChatForgeSandboxRoot, type ScriptedModel, type ScriptedReply, type ScriptedRequest } from "./chat-forge-scripted.test-helper.js";
import { holdDirectoryTrustForSession } from "./directory-trust.js";
import { LOAD_SKILL_TOOL_NAME, LOAD_SKILL_TRUST_HINT, loadLearnedSkillSet } from "./learned-skills-loader.js";
import * as loader from "./learned-skills-loader.js";
import { renderToolResultCard, toToolResultRecord } from "./stream-records.js";

const PROJECT_NAME = "release-notes";
const PROJECT_BODY = "RN-BODY: list user-visible changes, newest first.";
const PROJECT_DESCRIPTION = "Draft RN-DESC release notes from merged changes.";
const USER_NAME = "house-style";
const TRUST_COMMAND = "omega permissions trust-directory trusted";
const WITHHELD = `The skill file "${PROJECT_NAME}" comes from this project, and this directory runs reduced (or its trust log does not verify), so its text is withheld. ${LOAD_SKILL_TRUST_HINT}`;
const CODE = "SKILL_WITHHELD_BY_DIRECTORY_TRUST";

const disposers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

function write(dir: string, folder: string, text: string): void {
  mkdirSync(path.join(dir, folder), { recursive: true });
  writeFileSync(path.join(dir, folder, "SKILL.md"), text);
}

function sandbox(prefix: string): ChatForgeSandboxRoot {
  const root = freshChatRoot(prefix);
  disposers.push(() => root.dispose());
  write(path.join(root.project, ".claude", "skills"), PROJECT_NAME, `---\nname: ${PROJECT_NAME}\ndescription: ${PROJECT_DESCRIPTION}\n---\n${PROJECT_BODY}\n`);
  write(path.join(root.env["OMEGA_HOME"]!, "skills"), USER_NAME, `---\nname: ${USER_NAME}\ndescription: Write in the house style.\n---\nShort sentences.\n`);
  return root;
}

function reducedEnv(root: ChatForgeSandboxRoot): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...root.env };
  delete env["OMEGA_TUI_SIM_HARD_ISOLATION"];
  delete env["OMEGA_TUI_SIM_ALLOWED_TOOLS"];
  holdDirectoryTrustForSession({ workspaceRoot: root.project, decision: "reduced", env });
  return env;
}

describe("load_skill: a call with a key besides name, in a reduced folder", () => {
  it("a withheld project skill named with an extra key: the trust refusal, not the input schema's message", async () => {
    const root = sandbox("a3-extra-reg-");
    const env = reducedEnv(root);
    const set = await loadLearnedSkillSet({ workspaceRoot: root.project, env });
    const registry = new ToolRegistry({ validateInput: true }).register(set.tools[0]!);
    const error = registry.validateExecution(LOAD_SKILL_TOOL_NAME, { name: PROJECT_NAME, reason: "draft the notes" })?.error;
    expect(error).toBe(WITHHELD);
    expect(error).not.toContain("must be one of");
    expect(error).not.toMatch(/RN-BODY|RN-DESC/);
  });

  it("a visible user skill named with an extra key: the input schema's own message names the extra key", async () => {
    const root = sandbox("a3-extra-user-");
    const env = reducedEnv(root);
    const set = await loadLearnedSkillSet({ workspaceRoot: root.project, env });
    const registry = new ToolRegistry({ validateInput: true }).register(set.tools[0]!);
    const error = registry.validateExecution(LOAD_SKILL_TOOL_NAME, { name: USER_NAME, reason: "style" })?.error;
    expect(error).toContain("input.reason is not an allowed property");
  });
});

describe("load_skill trust refusal: the envelope", () => {
  it("the refusal maps to a stable code, a cause and a next step with the trust command for each surface", () => {
    const envelope = (loader as Record<string, unknown>)["loadSkillTrustRefusal"] as ((tool: string, error: string | undefined, surface: "line" | "tui") => { code: string; cause: string; next: string } | undefined) | undefined;
    expect(typeof envelope).toBe("function");
    const line = envelope!(LOAD_SKILL_TOOL_NAME, WITHHELD, "line");
    expect(line?.code).toBe(CODE);
    expect(line?.cause).toMatch(/directory trust/i);
    expect(line?.next).toContain(TRUST_COMMAND);
    expect(envelope!(LOAD_SKILL_TOOL_NAME, WITHHELD, "tui")?.next).toContain("/trust");
    expect(envelope!(LOAD_SKILL_TOOL_NAME, "Invalid input for load_skill: input.name is required.", "line")).toBeUndefined();
    expect(envelope!("file_read", WITHHELD, "line")).toBeUndefined();
  });

  it("the line-mode card shows the cause, then a Next: line with the trust command, and the record carries code, cause and next", () => {
    const result: ToolResult = { id: "c1", name: LOAD_SKILL_TOOL_NAME, ok: false, content: null, error: WITHHELD };
    const card = renderToolResultCard(result);
    expect(card).toMatch(/directory trust/i);
    expect(card).toContain(`Next: run \`${TRUST_COMMAND}\``);
    expect(card).not.toContain("load_skill failed");
    const record = toToolResultRecord(result) as unknown as { refusal?: { code: string; cause: string; next: string }; error?: string };
    expect(record.error).toBe(WITHHELD);
    expect(record.refusal?.code).toBe(CODE);
    expect(record.refusal?.next).toContain(TRUST_COMMAND);
  });
});

/** Asks for the project skill with an extra key once on the first user message, then answers. */
function extraKeyAgent(r: ScriptedRequest): ScriptedReply {
  if (r.lastUser.startsWith("Use the skill") && !r.callsSinceUser.includes(LOAD_SKILL_TOOL_NAME)) return call(LOAD_SKILL_TOOL_NAME, { name: PROJECT_NAME, reason: "draft the notes" });
  return { text: "done" };
}

describe("line-mode chat: load_skill with an extra key in a reduced folder", () => {
  it("the model reads the trust refusal and the screen shows the cause and the Next: line", async () => {
    const root = sandbox("a3-extra-line-");
    const model: ScriptedModel = await startScriptedModel(extraKeyAgent);
    disposers.push(() => model.close());
    const session = await runChatSession({ root, model, args: ["--trust-directory", "reduced"], input: [`Use the skill ${PROJECT_NAME} for the notes.`], confirm: () => false });
    expect(session.code).toBe(0);
    const afterLoad = model.log.map((entry) => entry.request).find((r) => r.callsSinceUser.at(-1) === LOAD_SKILL_TOOL_NAME);
    const toolResult = afterLoad?.toolResultTexts.at(-1) ?? "";
    expect(toolResult).toContain("so its text is withheld");
    expect(toolResult).toContain("/trust");
    expect(toolResult).toContain(TRUST_COMMAND);
    expect(toolResult).not.toContain("must be one of");
    expect(session.text).toContain(`Next: run \`${TRUST_COMMAND}\``);
    expect(session.text).not.toMatch(/must be one of|Check the connection|RN-BODY|RN-DESC/);
  }, 120_000);
});
