import { describe, expect, it, vi } from "vitest";
import { contextCommand } from "./context-command.js";
import {
  CONTEXT_COMMANDS,
  FAMILY_COMMAND_INVENTORIES,
  PERMISSIONS_COMMANDS,
  familySubcommands,
  renderFamilyHelp,
  renderFamilyReference
} from "./family-command-lines.js";
import { main } from "./index.js";
import { permissionsCommand } from "./permissions-command.js";
import { completeReference } from "./complete-reference.test-helper.js";

async function captureStdout(run: () => Promise<unknown>): Promise<string> {
  let output = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    output += chunk.toString();
    return true;
  });
  const originalExitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    await run();
  } finally {
    write.mockRestore();
    process.exitCode = originalExitCode;
  }
  return output;
}

describe("family command inventories", () => {
  it("extracts the subcommand token of every line", () => {
    expect(familySubcommands(CONTEXT_COMMANDS)).toContain("repair-policy-promote");
    expect(familySubcommands(PERMISSIONS_COMMANDS)).toContain("reject");
  });

  it("renders the family help with details and the reference without them", () => {
    expect(renderFamilyHelp(PERMISSIONS_COMMANDS)).toContain("Reject a queued permission request.");
    expect(renderFamilyReference(PERMISSIONS_COMMANDS)).not.toContain("Reject a queued permission request.");
    expect(renderFamilyReference(PERMISSIONS_COMMANDS)).toContain("omega permissions reject");
  });
});

describe("`help --internal` is as complete as the family help (OMEGA-QA-021)", () => {
  it("lists every context subcommand the family help lists", async () => {
    const complete = completeReference();
    const family = await captureStdout(async () => {
      await contextCommand(["--help"], { stdout: { write: (chunk: string) => void process.stdout.write(chunk) } });
    });

    const inFamily = familySubcommands(CONTEXT_COMMANDS);
    expect(inFamily.length).toBeGreaterThanOrEqual(15);
    for (const subcommand of inFamily) {
      expect(family, `context --help must list ${subcommand}`).toContain(`omega context ${subcommand}`);
      expect(complete, `help --internal must list ${subcommand}`).toContain(`omega context ${subcommand}`);
    }
  });

  it("includes `permissions reject`, which the complete reference used to omit entirely", async () => {
    const complete = completeReference();
    expect(complete).toContain("omega permissions reject");
    for (const subcommand of familySubcommands(PERMISSIONS_COMMANDS)) {
      expect(complete, `help --internal must list permissions ${subcommand}`).toContain(`omega permissions ${subcommand}`);
    }
  });

  it("renders the permissions family help from the same inventory", async () => {
    const family = await captureStdout(async () => {
      permissionsCommand(["--help"]);
    });
    for (const subcommand of familySubcommands(PERMISSIONS_COMMANDS)) {
      expect(family).toContain(`omega permissions ${subcommand}`);
    }
  });

  it("every shared inventory appears in the complete reference, line for line", async () => {
    const complete = completeReference();
    for (const inventory of FAMILY_COMMAND_INVENTORIES) {
      for (const line of inventory.lines) {
        expect(complete, `help --internal must carry: ${line.usage}`).toContain(line.usage);
      }
    }
  });
});
