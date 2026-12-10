import { describe, expect, it } from "vitest";
import { CAPTURE_OFF, LIMIT_CAPTURE, contentLines, decisionContentOf, hasWithheld } from "./receipt-content.js";

const mask = "reviewer note withheld";
const respond = (response: string, responseWithheld?: boolean) => ({
  action: "interrupt.resolve" as const,
  detail: { decision: "respond", response, ...(responseWithheld === undefined ? {} : { responseWithheld }) }
});

describe("Run Record instruction disclosure", () => {
  it("does not report capture off for a literal local instruction equal to the mask", () => {
    const receipt = respond(mask, false);
    expect.soft(decisionContentOf(receipt).instruction).toEqual({ recorded: true, value: mask });
    const lines = contentLines([receipt], true);
    expect.soft(lines).not.toContain(CAPTURE_OFF);
    expect.soft(hasWithheld([receipt])).toBe(false);
    expect(lines).toContain(LIMIT_CAPTURE);
  });

  it("honors an explicit withheld marker without interpreting the display text", () => {
    const receipt = respond("Text omitted", true);
    expect(decisionContentOf(receipt).instruction).toEqual({ recorded: false });
    expect(hasWithheld([receipt])).toBe(true);
    expect(contentLines([receipt])).toEqual([]);
  });

  it.each([mask, "[redacted]"])("recognizes %s as a mask on legacy receipts without a marker", (response) => {
    expect(hasWithheld([respond(response)])).toBe(true);
    expect(contentLines([respond(response)])).toEqual([]);
  });
});
