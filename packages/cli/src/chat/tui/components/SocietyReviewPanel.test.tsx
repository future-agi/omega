import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { SocietyReview, SocietyReviewOutcome, SocietyReviewVerdict } from "@omega/core";
import { defaultTuiTheme } from "../theme.js";
import { SocietyReviewPanel } from "./SocietyReviewPanel.js";

const entry = (id: string, verdict: SocietyReviewVerdict): SocietyReview["entries"][number] => ({
  id,
  memberId: `member-${id}`,
  verdict,
  decision: "pending",
  rollup: `about ${id}`,
  changes: [{ path: `${id}.txt`, change: "added" }],
});
const REVIEW: SocietyReview = {
  runId: "run-1",
  createdAt: "2026-12-31T00:00:00.000Z",
  applied: [],
  entries: [
    entry("f", "failed"),
    entry("u", "unverified"),
    entry("v1", "verified"),
    entry("v2", "verified"),
  ],
};
const outcome = (accept: readonly string[], reject: readonly string[]): SocietyReviewOutcome => ({
  review: {
    ...REVIEW,
    entries: REVIEW.entries.map((item) =>
      accept.includes(item.id)
        ? { ...item, decision: "accepted" as const }
        : reject.includes(item.id)
          ? { ...item, decision: "rejected" as const }
          : item,
    ),
  },
  applied: accept.map((id) => `${id}.txt`),
  waiting: [],
  withheld: [],
  notApplied: [],
  kept: true,
});

function open(
  decide = vi.fn(async (accept: readonly string[], reject: readonly string[]) =>
    outcome(accept, reject),
  ),
) {
  const onClose = vi.fn();
  const screen = render(
    <SocietyReviewPanel
      theme={defaultTuiTheme}
      review={REVIEW}
      decide={decide}
      onClose={onClose}
    />,
  );
  const press = async (keys: string): Promise<void> => {
    screen.stdin.write(keys);
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  return { decide, onClose, press, frame: () => screen.lastFrame() ?? "" };
}

describe("the review queue in the terminal", () => {
  it("lists failed, unverified and verified in that order, with the selected result's files", async () => {
    const { frame, press } = open();
    const order = ["· f ·", "· u ·", "· v1 ·", "· v2 ·"].map((id) => frame().indexOf(id));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(frame()).toContain("added f.txt");
    await press("j");
    expect(frame()).toContain("added u.txt");
  });

  it("writes nothing until Enter, then sends every mark at once", async () => {
    const { decide, press, frame } = open();
    await press("r");
    await press("j");
    await press("a");
    expect(decide).not.toHaveBeenCalled();
    expect(frame()).toContain("2 marked");
    await press("\r");
    expect(decide).toHaveBeenCalledExactlyOnceWith(["u"], ["f"]);
    expect(frame()).toContain("Applied 1 file");
    await press("k");
    await press("a");
    expect(frame()).toContain("f is already rejected");
  });

  it("marks verified results alone with A, and not one that is marked for rejection", async () => {
    const { decide, press } = open();
    await press("j");
    await press("j");
    await press("r");
    await press("A");
    await press("\r");
    expect(decide).toHaveBeenCalledExactlyOnceWith(["v2"], ["v1"]);
  });

  it("closes without a decision, and says when one was refused", async () => {
    const { decide, onClose, press, frame } = open(
      vi.fn(async () => Promise.reject(new Error("the staged copy changed"))),
    );
    await press("\r");
    expect(frame()).toContain("mark a result first");
    await press("a");
    await press("\r");
    expect(decide).toHaveBeenCalledOnce();
    expect(frame()).toContain("the decision did not go through: the staged copy changed");
    await press("q");
    expect(onClose).toHaveBeenCalledOnce();
  });
});
