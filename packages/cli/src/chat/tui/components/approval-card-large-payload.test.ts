import { beforeEach, describe, expect, it, vi } from "vitest";
import { writeApprovalPreview } from "../../approval-edit-preview.js";
import { planApprovalCard, type ApprovalCardPlanInput } from "./approval-card-layout.js";

// Count the characters the card's layout tokenizes: the cost the wait clock paid on every repaint.
const tokenized = vi.hoisted(() => ({ units: 0 }));
vi.mock("@alcalzone/ansi-tokenize", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alcalzone/ansi-tokenize")>();
  return {
    ...actual,
    tokenize: (text: string, ...rest: unknown[]) => {
      tokenized.units += text.length;
      return (
        actual.tokenize as (text: string, ...rest: unknown[]) => ReturnType<typeof actual.tokenize>
      )(text, ...rest);
    },
  };
});

const words = (count: number): string =>
  Array.from({ length: count }, (_, i) => `w${String(i).padStart(6, "0")}`).join(" ");

function cardInput(detail: string, waitLine: string): ApprovalCardPlanInput {
  return {
    request: { command: "edit big.txt", detail, kind: "file_edit" },
    columns: 120,
    rows: 40,
    headline: {
      full: "⚠ Omega wants to change a file · a file edit",
      short: "Approval required · a file edit",
    },
    metaLines: 0,
    pills: [" esc deny ", " 1 once ", " 2 allow edits this session "],
    gloss: { text: "deny: do not make this change", notice: false },
    footer: {
      full: "↑/↓ or tab select · ⏎ deny · esc deny",
      tight: "↑/↓ select · ⏎ deny · esc deny",
    },
    waitLine,
    viewKey: true,
    previewLines: 12,
  };
}

describe("approval card with a large change", () => {
  beforeEach(() => {
    tokenized.units = 0;
  });

  const cases: readonly [string, string][] = [
    [
      "an edit_file diff with a 150K-character line",
      `@@ -1 +1 @@\n-src content\n+${words(18_750)}`,
    ],
    [
      "a new file of 200K characters",
      writeApprovalPreview("big.txt", undefined, words(25_000), Number.POSITIVE_INFINITY),
    ],
    [
      "a new file of 5,000 short lines",
      writeApprovalPreview(
        "lines.txt",
        undefined,
        Array.from({ length: 5_000 }, (_, i) => `line ${i} ${"abcdefghij".repeat(4)}`).join("\n"),
        Number.POSITIVE_INFINITY,
      ),
    ],
  ];
  for (const [name, detail] of cases) {
    it(`a repaint does not lay ${name} out again`, () => {
      const first = planApprovalCard(cardInput(detail, "waiting 1s"));
      tokenized.units = 0;
      const next = planApprovalCard(cardInput(detail, "waiting 2s"));
      // The wait clock changes every second; the change itself does not, so its layout is reused.
      expect(tokenized.units).toBeLessThan(10_000);
      expect(next.detail).toEqual(first.detail);
      expect(next.hidesChanges).toBe(true);
      expect(next.reviewable).toBe(true);
    });
  }

  it("a new file too large to show opens a card that cannot approve it", () => {
    const detail = writeApprovalPreview(
      "huge.txt",
      undefined,
      "x".repeat(1_100_000),
      Number.POSITIVE_INFINITY,
    );
    const plan = planApprovalCard(cardInput(detail, "waiting 1s"));
    expect(plan.detail.map((row) => row.text)).toEqual([
      "@@ new file · 1 line (too large to show here) @@",
    ]);
    expect(plan.reviewable).toBe(false);
    expect(plan.hidesChanges).toBe(true);
  });
});
