import { describe, expect, it } from "vitest";
import { createGroundTruthReceipt, parseGroundTruthReceipt } from "./contracts.js";
import type { GroundTruthCommandEvidence } from "./contracts.js";

function receiptWithCommand(command: readonly string[]) {
  return createGroundTruthReceipt({
    subject: { kind: "claim", id: "claim-1" },
    verifier: { id: "ci", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "copy", status: "passed", assertions: ["copied"], command: { command, exitCode: 0 } }]
  } as Parameters<typeof createGroundTruthReceipt>[0]);
}

function storedCommand(command: readonly string[]): readonly string[] | undefined {
  const receipt = parseGroundTruthReceipt(JSON.parse(JSON.stringify(receiptWithCommand(command))));
  return (receipt.checks[0]?.command as GroundTruthCommandEvidence | undefined)?.command;
}

describe("ground-truth command evidence", () => {
  it("records the argv exactly as it ran: repeated arguments are kept", () => {
    expect(storedCommand(["cp", "a", "a"])).toEqual(["cp", "a", "a"]);
  });

  it("keeps order, whitespace and empty arguments", () => {
    expect(storedCommand(["printf", "%s|", " x ", "", "x"])).toEqual(["printf", "%s|", " x ", "", "x"]);
  });

  it("still refuses an empty argv or a blank program", () => {
    expect(() => receiptWithCommand([])).toThrow(/requires command/);
    expect(() => receiptWithCommand(["  ", "a"])).toThrow(/requires command/);
  });
});
