import { describe, expect, it } from "vitest";
import { createWorkflowModeSlashCommands, type WorkflowModeSlashContext } from "../workflow-mode-surface.js";
import { slashSilentReceiptFor } from "./slash-result-channel.js";
import { formatSlashCommandSilentReceipt } from "./slash-failure-copy.js";

async function invoke(line: string) {
  const output: string[] = [];
  const context: WorkflowModeSlashContext = { pendingTurnInput: undefined };
  const commands = createWorkflowModeSlashCommands({ io: { stdout: { write: value => {
    output.push(typeof value === "string" ? value : Buffer.from(value).toString("utf8"));
    return true;
  } } }, json: false });
  const command = commands.find(command => command.name === line.split(/\s/)[0])!;
  await command.run(line, context);
  return { output: output.join(""), context, command };
}

describe("model workflow slash receipts", () => {
  it.each(["/code create a file named coded.txt", "/ask inspect the module", "/architect design a parser"])(
    "recognizes the actual prepared turn from %s without claiming its outcome", async line => {
      const result = await invoke(line);
      expect(result.output).toBe("");
      expect(result.context.pendingTurnInput).toContain(line.slice(line.indexOf(" ") + 1));
      const receipt = slashSilentReceiptFor(line, result.command.resultChannel, formatSlashCommandSilentReceipt, result.context.pendingTurnInput);
      expect(receipt).toContain("this conversation");
      for (const claim of ["TUI-COMMAND-002", "produced no output", "finished", "succeeded"]) expect(receipt).not.toContain(claim);
    });

  it.each(["/code", "/code create a file --json"])("keeps the explicit refusal or preview from %s", async line => {
    const result = await invoke(line);
    expect(result.context.pendingTurnInput).toBeUndefined();
    expect(result.output.length).toBeGreaterThan(0);
  });

  it("does not hide an actually silent command or a missing prepared task", () => {
    for (const pending of [undefined, "", "   "]) {
      expect(slashSilentReceiptFor("/status", undefined, formatSlashCommandSilentReceipt, pending)).toContain("TUI-COMMAND-002");
    }
  });
});
