import type { AgentSpec, ToolResult } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { InstructionFileEvents } from "./instruction-file-events.js";
import { chatAgent } from "./agent-runtime.js";
import { refreshInstructionSpec, restoreInstructionSpec, trackMemberInstructionFiles } from "./instruction-prompt-refresh.js";

const custom: AgentSpec = {
  id: "promoted", name: "Restored", model: "fixture", toolConcurrency: 1,
  tools: ["file_read"], memory: { enabled: true, scopes: ["session"], writeAssistantMessages: false },
  instructions: "Keep prefix.\n\nBASE\n\nKeep promoted suffix.",
};
const render = (project?: string) => ["Default", project].filter(Boolean).join("\n\n");

it("replaces only the previous instruction block in an active RSI spec", () => {
  const next = refreshInstructionSpec(custom, "BASE", "BASE\nRULE", render);
  expect(next).toEqual({ ...custom, instructions: "Keep prefix.\n\nBASE\nRULE\n\nKeep promoted suffix." });
  expect(refreshInstructionSpec(next, "BASE", "BASE\nRULE", render)).toBe(next);
  expect(refreshInstructionSpec(next, "BASE\nRULE", undefined, render)).toEqual({
    ...custom, instructions: "Keep prefix.\n\nKeep promoted suffix.",
  });
});

it("a custom prompt that replaced the original and holds no copy of the earlier block gets the default prompt for the next state", () => {
  const spec = { ...custom, instructions: "My custom prompt." };
  expect(refreshInstructionSpec(spec, "BASE", "BASE\nRULE", render)).toEqual({
    ...spec, instructions: "Default\n\nBASE\nRULE",
  });
});

const oldProject = [
  "Project instructions below are loaded from Omega chat setup and local repo instruction files.",
  "Follow them when they are compatible with higher-priority system/developer instructions and safety policy.",
  "", "## AGENTS.md", "Source: AGENTS.md", "stale directory text",
].join("\n");

it.each([undefined, oldProject.replace("stale directory text", "new trusted text")])(
  "restores a legacy saved prompt using only the current project layer", (current) => {
    const renderChat = (text?: string) => chatAgent("fixture", [], text).spec.instructions;
    const saved = { ...custom, instructions: "Promoted policy.\n\n" + renderChat(oldProject) };
    expect(restoreInstructionSpec(saved, current, renderChat)).toEqual({
      ...custom, instructions: "Promoted policy.\n\n" + renderChat(current),
    });
  },
);

it("preserves promoted suffixes by keeping the project layer out of new RSI snapshots", () => {
  const clean = refreshInstructionSpec(custom, "BASE", undefined, render);
  const saved = { ...clean, instructions: clean.instructions + "\n\nAdditional RSI edit." };
  expect(restoreInstructionSpec(saved, undefined, render)).toBe(saved);
  expect(restoreInstructionSpec(saved, "CURRENT", render).instructions).toBe(
    "Keep prefix.\n\nKeep promoted suffix.\n\nAdditional RSI edit.\n\nCURRENT",
  );
});

it("attributes delegated file completions to the initiating session and preserves the member hook", async () => {
  const tracker = new InstructionFileEvents();
  let session = "initial";
  const tools = {};
  const call = { id: "1", name: "file_read", arguments: { path: "src/x.ts" } };
  const result: ToolResult = { id: call.id, name: call.name, ok: true, content: { path: "src/x.ts" } };
  const context = { turn: 1, call };
  const downstream = vi.fn();
  const settled = vi.fn();
  const rewritten = { ...result, ok: false, content: "redacted" };
  const wrapped = trackMemberInstructionFiles({ tools, async run(agent, input, options) {
    session = "other";
    await options?.onToolExecutionSettled?.(result, context);
    await options?.onToolResult?.(rewritten, context);
    return { id: "member", agentId: agent.id, sessionId: input.sessionId!, content: "", traceId: "trace",
      messages: [], toolResults: [result], learningItems: [], memoriesWritten: [] };
  } }, () => session, tracker);
  expect(wrapped.tools).toBe(tools);
  await wrapped.run(custom, { input: "read x", sessionId: "member-scope" }, { onToolResult: downstream, onToolExecutionSettled: settled });
  expect(settled).toHaveBeenCalledWith(result, context);
  expect(downstream).toHaveBeenCalledWith(rewritten, context);
  expect(await tracker.beginTurn("other")).toBe(false);
  expect(await tracker.beginTurn("initial")).toBe(true);
  expect(tracker.touchedPaths).toEqual(["src/x.ts"]);
});

describe("a trust change from trusted to reduced through refreshInstructionSpec", () => {
  const renderChat = (text?: string) => chatAgent("fixture", [], text).spec.instructions;
  const heading = [
    "Project instructions below are loaded from Omega chat setup and local repo instruction files.",
    "Follow them when they are compatible with higher-priority system/developer instructions and safety policy.",
    "",
  ];
  const trustedText = [...heading, "## setup.projectInstructions", "USER_SETUP_KEEP", "## AGENTS.md", "Source: AGENTS.md", "WQX-REPO-TEXT-4471 first line", "WQX-REPO-TEXT-4471 second line"].join("\n");
  const reducedText = [...heading, "## setup.projectInstructions", "USER_SETUP_KEEP"].join("\n");
  const expectNoRepoText = (spec: AgentSpec) => {
    for (const part of ["WQX", "REPO-TEXT", "4471", "## AGENTS.md", "Source: AGENTS.md"]) expect(spec.instructions).not.toContain(part);
  };
  // [name, edit]: a block that is not found verbatim fails closed to the default rendering of the next state.
  const edits: readonly (readonly [string, (text: string) => string])[] = [
    ["an edited line inside the block", (text) => text.replace("first line", "first line (promoted)")],
    ["re-wrapped whitespace", (text) => text.replace(/\n## AGENTS\.md\n/, "\n\n## AGENTS.md\n")],
    ["an edited line and text appended after the block", (text) => `${text.replace("second line", "Second line")}\n\nPromoted suffix.`],
    ["an edited heading", (text) => text.replace("Project instructions below are loaded", "Project rules below are loaded")],
  ];

  it.each([reducedText, undefined])("drops the repo text from the default prompt (next: %s)", (next) => {
    const spec = { ...custom, instructions: renderChat(trustedText) };
    const refreshed = refreshInstructionSpec(spec, trustedText, next, renderChat);
    expectNoRepoText(refreshed);
    expect(refreshed.instructions).toBe(renderChat(next));
  });

  it.each(edits)("drops the repo text when the earlier block is not found verbatim: %s", (_name, edit) => {
    const spec = { ...custom, instructions: edit(`Promoted policy.\n\n${renderChat(trustedText)}`) };
    expect(spec.instructions).not.toContain(trustedText);
    for (const next of [reducedText, undefined]) {
      const refreshed = refreshInstructionSpec(spec, trustedText, next, renderChat);
      expectNoRepoText(refreshed);
      expect(refreshed.instructions).toBe(renderChat(next));
    }
  });

  it("drops a stale copy of the repo text that sits beside the verbatim block", () => {
    const stale = trustedText.replace("first line", "stale line");
    const spec = { ...custom, instructions: `Promoted policy.\n\n${stale}\n\n${trustedText}` };
    const refreshed = refreshInstructionSpec(spec, trustedText, reducedText, renderChat);
    expectNoRepoText(refreshed);
    expect(refreshed.instructions).toContain(reducedText);
  });

  it("keeps the trusted refresh of an RSI prompt byte-identical when the block is verbatim", () => {
    const spec = { ...custom, instructions: `Promoted policy.\n\n${reducedText}\n\nPromoted suffix.` };
    expect(refreshInstructionSpec(spec, reducedText, trustedText, renderChat).instructions)
      .toBe(`Promoted policy.\n\n${trustedText}\n\nPromoted suffix.`);
  });
});
