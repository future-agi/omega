import { describe, expect, it } from "vitest";

const loadPalette = () => import("./command-palette.js");
const loadCoverage = () => import("./slash-command-execution-coverage.js");

describe("palette metadata for lane continue and saved workflow approval", () => {
  it("the palette lists /continue-task and /workflow-approve with usage and category", async () => {
    const { CHAT_COMMAND_PALETTE, commandPaletteRecords } = await loadPalette();
    const names = CHAT_COMMAND_PALETTE.map(([name]) => name);
    expect(names).toEqual(expect.arrayContaining(["/continue-task", "/workflow-approve"]));
    const records = commandPaletteRecords([], { includeHidden: true });
    const continueTask = records.find((record) => record.name === "/continue-task");
    const approve = records.find((record) => record.name === "/workflow-approve");
    expect(continueTask).toMatchObject({
      usage: "/continue-task <id> <message> [--json]",
      category: "team",
      turnEffect: "model-workflow",
      acceptsArgs: true,
    });
    expect(approve).toMatchObject({
      usage: "/workflow-approve <task-id> [--reject] [--reason <why>] [--approval <id>] [--json]",
      category: "team",
      turnEffect: "model-workflow",
      acceptsArgs: true,
    });
  }, 60000);

  it("the execution coverage declares receipt scenarios for /continue-task and /workflow-approve", async () => {
    const { commandPaletteRecords } = await loadPalette();
    const { buildSlashCommandExecutionCoverage } = await loadCoverage();
    const coverage = buildSlashCommandExecutionCoverage(commandPaletteRecords([], { includeHidden: true }));
    expect(coverage.modelBacked.missing).not.toEqual(expect.arrayContaining(["/continue-task"]));
    expect(coverage.modelBacked.missing).not.toEqual(expect.arrayContaining(["/workflow-approve"]));
    expect(coverage.modelBackedScenarios).toEqual(expect.arrayContaining([
      expect.objectContaining({ command: "/continue-task", invocation: "/continue-task bg-1 hello --json", receiptPath: ["continueTask"], protocol: "omega-chat-background-lane/v0" }),
      expect.objectContaining({ command: "/workflow-approve", invocation: "/workflow-approve bg-1 --json", receiptPath: ["workflowApprove"], protocol: "omega-chat-saved-workflow/v1" }),
    ]));
    expect(coverage.invalidArgumentScenarios).toEqual(expect.arrayContaining([
      expect.objectContaining({ command: "/continue-task", invocation: "/continue-task --json", reason: "missing-arguments" }),
      expect.objectContaining({ command: "/continue-task", invocation: "/continue-task bg-1 --json", reason: "missing-arguments" }),
    ]));
  }, 60000);
});
