import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKFLOW_COMMANDS } from "./family-inventories/workflow.js";
import { main } from "./index.js";

/**
 * RC walk sh2 G2: `omega workflow approve` picks the run's single pending approval when `--approval` is left out
 * (cli-main.ts workflowApprove: `valueAfter(args, "--approval") ?? inferApprovalId(records, id)`; pause-for-human-approval.md:143),
 * so every usage line shows `--approval` as optional.
 */
describe("omega workflow approve shows --approval as optional", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("the family inventory line", () => {
    const line = WORKFLOW_COMMANDS.lines.find((entry) => entry.usage.startsWith("omega workflow approve "));
    expect(line?.usage).toContain("omega workflow approve <runId> [--approval <approvalId>] [--reject]");
  });

  it("omega workflow --help", async () => {
    let output = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      output += chunk.toString();
      return true;
    });
    const previousExitCode = process.exitCode;
    try {
      await main(["workflow", "--help"]);
    } finally {
      process.exitCode = previousExitCode;
    }
    expect(output).toContain("omega workflow approve <runId> [--approval <approvalId>] [--reject]");
    expect(output).not.toContain("omega workflow approve <runId> --approval <approvalId>");
  });

  it("the usage error with no run id", async () => {
    let errors = "";
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      errors += chunk.toString();
      return true;
    });
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const previousExitCode = process.exitCode;
    let thrown = "";
    try {
      await main(["workflow", "approve"]);
    } catch (error) {
      thrown = error instanceof Error ? error.message : String(error);
    } finally {
      process.exitCode = previousExitCode;
    }
    expect(`${errors}${thrown}`).toContain("Usage: omega workflow approve <runId> [--approval <approvalId>] [--reject]");
  });
});
