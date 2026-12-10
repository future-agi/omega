// The answered card's echo of a sent answer (review of the first round): a credential-shaped value is masked, a cut
// keeps whole characters, and a long unbroken answer wraps inside a 390 px column.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { StudioInterrupt, StudioInterruptResolution } from "@omega/studio-protocol/client";
import { decidedWords } from "./DecisionCard.js";

const interrupt = { kind: "tool", label: "refund", input: { ask: "Refund 40 USD?" }, tool: { toolName: "refund" } } as unknown as StudioInterrupt;
const answered = (answer: unknown): StudioInterruptResolution =>
  ({ decision: "answer", actor: "local", resolvedAt: "2026-11-24T14:02:00.000Z", answer, reason: null, receiptId: "r1" }) as unknown as StudioInterruptResolution;

describe("the answered card's echo, round 2", () => {
  it("ECHO-MASKS-CREDENTIALS masks credential shapes in the echoed answer", () => {
    const words = decidedWords(interrupt, answered("use sk-live-abcdef1234567890 and Bearer eyJhbGciOiJIUzI1NiJ9.abc"));
    expect(words).not.toContain("sk-live-abcdef1234567890");
    expect(words).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(words).toContain("[redacted]");
    expect(decidedWords(interrupt, answered({ key: "AKIAABCDEFGHIJKLMNOP" }))).not.toContain("AKIAABCDEFGHIJKLMNOP");
  });

  it("ECHO-CUT-WHOLE-CHARACTERS cuts by whole characters, leaving no half of one", () => {
    const words = decidedWords(interrupt, answered(`${"a".repeat(78)}😀tail`));
    expect(words).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    expect(words).toMatch(/…”$/);
  });

  it("ECHO-WRAPS-AT-390 lets the decided line's words wrap anywhere", () => {
    const css = readFileSync(new URL("./interrupts.css", import.meta.url), "utf8").replace(/\s+/g, " ");
    expect(css).toMatch(/\.decided-line > span \{[^}]*min-width: 0;[^}]*overflow-wrap: anywhere;[^}]*\}/);
  });
});
