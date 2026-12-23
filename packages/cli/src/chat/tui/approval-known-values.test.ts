import { describe, expect, it } from "vitest";
import { registerHeldSecretValues } from "../../connect/known-secret-values.js";
import { drawnApprovalSource } from "../approval-visible-text.js";
import { compactUnifiedDiff } from "../approval-edit-preview.js";
import { safeTuiHandlers } from "./error-safety.js";
import type { TuiApprovalRequest, TuiEventHandlers } from "./types.js";

// Made-up values: one no shape rule knows, one with a known prefix.
const plain = ["Fixture7", "Card9Without", "3Prefix5"].join("");
const shaped = ["sk", "proj", "Fixture81Card92Prefix73Here"].join("-");
registerHeldSecretValues([plain, shaped]);

const point = (code: number): string => String.fromCodePoint(code);
const between: ReadonlyArray<readonly [string, string]> = [
  ["nothing", ""],
  ["U+200B", point(0x200b)],
  ["U+200D", point(0x200d)],
  ["U+202E", point(0x202e)],
  ["U+2028", point(0x2028)],
  ["U+00AD", point(0xad)],
  ["U+E0041", point(0xe0041)],
  ["U+FEFF", point(0xfeff)],
  ["U+00A0", point(0xa0)],
  ["a tab", "\t"],
  ["a carriage return", "\r"],
  ["a colour code", `${point(27)}[31m`],
];
const shownBy = (request: Partial<TuiApprovalRequest>): TuiApprovalRequest => {
  const seen: TuiApprovalRequest[] = [];
  const handlers = safeTuiHandlers({
    onApproval: (shown: TuiApprovalRequest) => {
      seen.push(shown);
    },
  } as unknown as TuiEventHandlers);
  handlers.onApproval({ id: "1", command: "", risk: "low", ...request } as TuiApprovalRequest);
  return seen[0]!;
};

describe("a saved value on an approval card is hidden", () => {
  for (const [kind, value] of [
    ["without a known shape", plain],
    ["with a known shape", shaped],
  ] as const) {
    it.each(between)(`${kind}, with %s inside`, (_name, hidden) => {
      const text = `curl -H x:${value.slice(0, 10)}${hidden}${value.slice(10)} http://h`;
      const card = shownBy({ command: text, detail: text });
      const relayed = shownBy({ command: drawnApprovalSource(text) }).command; // drawn by a workspace server first
      for (const shown of [card.command, card.detail!, relayed]) {
        expect(shown).toContain("curl -H x:");
        expect(shown).toContain("[redacted]");
        expect(shown).toContain("http://h");
        expect(shown).not.toContain(value.slice(0, 10));
        expect(shown).not.toContain(value.slice(10));
      }
      expect(card.maskedSpanCount).toBeGreaterThan(0);
    });
  }

  it("a changed line in an edit preview, with a tab inside the value", () => {
    const diff = compactUnifiedDiff(
      `@@ -1 +1 @@\n-a\n+x ${plain.slice(0, 10)}\t${plain.slice(10)} y\n`,
    );
    expect(diff).toContain("+x [redacted] y");
  });

  it("and text without one keeps its hidden characters, written out as codes", () => {
    const text = `echo a${point(0x200b)}b${point(0x202e)}c`;
    expect(drawnApprovalSource(text)).toBe("echo a\\u200bb\\u202ec");
    expect(shownBy({ command: text }).command).toBe(`echo a${point(0x200b)}b\\u202ec`);
  });
});
