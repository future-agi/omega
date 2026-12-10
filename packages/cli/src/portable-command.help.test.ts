import { describe, expect, it } from "vitest";
import { portableCommand } from "./portable-command.js";

async function helpText(): Promise<string> {
  let out = "";
  await expect(portableCommand(["--help"], { stdout: { write: (chunk: string) => { out += chunk; } } })).resolves.toBe(0);
  return out;
}

describe("omega portable help", () => {
  it("lists every family/equality flag the replay parser accepts", async () => {
    const help = await helpText();
    for (const flag of [
      "--require-cross-family",
      "--allow-single-family",
      "--require-proof-receipt-equality",
      "--skip-proof-receipt-equality"
    ]) {
      expect(help).toContain(flag);
    }
  });

  it("states that the equality receipt needs at least two cases, whatever the family flags say", async () => {
    const help = await helpText();
    expect(help).toMatch(/at least two/i);
    expect(help).toMatch(/--allow-single-family does not/i);
  });
});
