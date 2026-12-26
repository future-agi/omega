import React from "react";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { writeApprovalPreview } from "./approval-edit-preview.js";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { keyAlone, ownPromptTime } from "./tui/prompt-ready.test-helper.js";
import { defaultTuiTheme } from "./tui/theme.js";
import type { TuiApprovalRequest } from "./tui/types.js";

/** Long enough for a busy machine; each wait ends as soon as the screen shows what it waits for. */
const WAIT = { timeout: 20_000, interval: 5 } as const;
/** What stands below the change that was opened. This card is read to its end, so no yes stands there before that. */
const NOT_YET = "Nothing has run yet";
/** A yes as a line of its own, marked or not. */
const A_YES = /^ *(?:❯ )?Yes\b/mu;
type View = ReturnType<typeof render>;

const shows = (view: View, text: string): Promise<void> =>
  vi.waitFor(() => expect(view.lastFrame()).toContain(text), WAIT);
/** Which line of the change stands first in the opened text, or 0 while the card is shown. The text begins below the question and an empty row. */
const firstLine = (view: View, card: TuiApprovalRequest): number => {
  const frame = view.lastFrame() ?? "";
  const top = frame.split("\n")[2] ?? "";
  const lines = card.detail!.replace(/^@@ new file · (.*) @@$/mu, "New file, $1").split("\n");
  return frame.includes(NOT_YET) ? lines.findIndex((line) => line !== "" && top.includes(line)) + 1 : 0;
};

/** In the whole change that the first key opened: pages with Space until the last line is on screen, and goes back to the choice. */
async function pageToEnd(view: View, card: TuiApprovalRequest, lastMarker: string): Promise<void> {
  expect(firstLine(view, card)).toBe(1);
  for (let step = 0; step < 40 && !(view.lastFrame() ?? "").includes(lastMarker); step += 1) {
    expect(view.lastFrame()).toMatch(/Show the next (?:\d+ lines|line), \d+ (?:is|are) left/u);
    expect(view.lastFrame()).not.toMatch(A_YES);
    const from = firstLine(view, card);
    view.stdin.write(" ");
    await vi.waitFor(() => expect(firstLine(view, card)).toBeGreaterThan(from), WAIT);
  }
  expect(view.lastFrame()).toContain(lastMarker);
  expect(view.lastFrame()).toMatch(A_YES);
  view.stdin.write("q");
  await vi.waitFor(() => expect(firstLine(view, card)).toBe(0), WAIT);
  vi.advanceTimersByTime(2_000);
}

/** What the row of the yes for the chat says, and with a small first letter the line below the choices. */
const FOR_THE_CHAT = "es, and all edits in this folder in this chat";
/** Gives the yes of this key. That of 2 holds longer, so the key only marks it, and an Enter chooses it once the mark has stood there for a second. */
async function answerWith(view: View, key: "1" | "2", onDecide: () => void): Promise<void> {
  view.stdin.write(key);
  if (key === "1") return;
  await shows(view, `Enter: y${FOR_THE_CHAT}`);
  expect((view.lastFrame() ?? "").split("\n").map((line) => line.trim())).toContain(`❯ Y${FOR_THE_CHAT}`);
  // The mark stands there since the key was pressed, and the key waited 0.7 s to be alone.
  vi.advanceTimersByTime(100);
  view.stdin.write("\r");
  await shows(view, `Not chosen yet. Enter: y${FOR_THE_CHAT}`);
  expect(onDecide).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1_500);
  view.stdin.write("\r");
}

function makeWriteCard(
  lines: number,
  file = `values${lines}.py`,
  current?: string,
): TuiApprovalRequest {
  const body = `${Array.from({ length: lines }, (_, i) => `VALUE_${String(i + 1).padStart(3, "0")} = ${i + 1}`).join("\n")}\n`;
  return {
    id: `req-${file}-${lines}-${current ? "rewrite" : "new"}`,
    command: `write ${file}`,
    risk: "high",
    factor: "file_edit",
    kind: "file_edit",
    detail: writeApprovalPreview(file, current, body, Number.POSITIVE_INFINITY),
    allowedDecisions: ["once", "session", "deny"],
  };
}

describe("Large file write/edit approval (>80 diff lines)", () => {
  it("retains full diff for 79, 80, 90, 200-line new files and 100-line rewrites when unlimited", () => {
    for (const count of [79, 80, 90, 200]) {
      const content = `${Array.from({ length: count }, (_, i) => `VALUE_${String(i + 1).padStart(3, "0")} = ${i + 1}`).join("\n")}\n`;
      const full = writeApprovalPreview(
        `values${count}.py`,
        undefined,
        content,
        Number.POSITIVE_INFINITY,
      );
      expect(full).not.toContain("more diff lines");
      expect(full).toContain(`+VALUE_${String(count).padStart(3, "0")} = ${count}`);
    }

    const oldBody = `${Array.from({ length: 100 }, (_, i) => `OLD_${String(i + 1).padStart(3, "0")} = ${i + 1}`).join("\n")}\n`;
    const newBody = `${Array.from({ length: 100 }, (_, i) => `NEW_${String(i + 1).padStart(3, "0")} = ${i + 1}`).join("\n")}\n`;
    const rewrite = writeApprovalPreview(
      "rewrite100.py",
      oldBody,
      newBody,
      Number.POSITIVE_INFINITY,
    );
    expect(rewrite).not.toContain("more diff lines");
    expect(rewrite).not.toContain("too large to diff");
    expect(rewrite).toContain("-OLD_001 = 1");
    expect(rewrite).toContain("+NEW_100 = 100");
  });

  for (const [cols, rows] of [
    [120, 40],
    [220, 120],
  ] as const) {
    for (const [lines, key, expectedDecision] of [
      [90, "1", "once"],
      [90, "2", "session"],
      [200, "1", "once"],
      [200, "2", "session"],
    ] as const) {
      it(`refuses early approval and unlocks ${expectedDecision} after full paging for ${lines}-line file at ${cols}x${rows}`, async () => {
        ownPromptTime();
        const onDecide = vi.fn();
        const card = makeWriteCard(lines);
        const view = render(
          <ApprovalOverlay
            theme={defaultTuiTheme}
            request={card}
            columns={cols}
            rows={rows}
            onDecide={onDecide}
          />,
        );
        try {
          await keyAlone(); // the card counts its time from the frame on the screen
          vi.advanceTimersByTime(2_000);
          const lastMarker = `VALUE_${String(lines).padStart(3, "0")}`;
          const initiallyVisible = (view.lastFrame() ?? "").includes(lastMarker);
          if (!initiallyVisible) {
            // Early approval must allow nothing while hidden lines remain: no yes stands there, and its key shows the change.
            expect(view.lastFrame()).toMatch(/Show the rest first, \d+ more lines/u);
            expect(view.lastFrame()).not.toMatch(A_YES);
            view.stdin.write(key);
            await shows(view, NOT_YET);
            expect(onDecide).not.toHaveBeenCalled();
            await pageToEnd(view, card, lastMarker);
          }
          await answerWith(view, key, onDecide);
          await vi.waitFor(() => expect(onDecide).toHaveBeenCalled(), WAIT);
          expect(onDecide.mock.calls).toEqual([[expectedDecision]]);
        } finally {
          view.unmount();
          vi.useRealTimers();
        }
      }, 30_000);
    }
  }

  it("pages a 100-line rewrite to its added lines and unlocks approval only after full review", async () => {
    ownPromptTime();
    const onDecide = vi.fn();
    const oldBody = `${Array.from({ length: 100 }, (_, i) => `OLD_${String(i + 1).padStart(3, "0")} = ${i + 1}`).join("\n")}\n`;
    const card = makeWriteCard(100, "rewrite100.py", oldBody);
    const view = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={card}
        columns={120}
        rows={40}
        onDecide={onDecide}
      />,
    );
    try {
      await keyAlone(); // the card counts its time from the frame on the screen
      vi.advanceTimersByTime(2_000);
      view.stdin.write("1");
      await shows(view, NOT_YET);
      expect(onDecide).not.toHaveBeenCalled();

      await pageToEnd(view, card, "VALUE_100");
      view.stdin.write("1");
      await vi.waitFor(() => expect(onDecide).toHaveBeenCalled(), WAIT);
      expect(onDecide).toHaveBeenCalledWith("once");
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  }, 30_000);

  it("skips no page of the full view when keys come faster than it is drawn", async () => {
    ownPromptTime();
    const onDecide = vi.fn();
    const card = makeWriteCard(200);
    const view = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={card}
        columns={120}
        rows={40}
        onDecide={onDecide}
      />,
    );
    /** Every line of the change that was on screen. */
    const seen = new Set<string>();
    const look = () => {
      for (const [line] of (view.lastFrame() ?? "").matchAll(/VALUE_\d{3}/gu)) seen.add(line);
    };
    try {
      await keyAlone(); // the card counts its time from the frame on the screen
      vi.advanceTimersByTime(2_000);
      view.stdin.write("v");
      await vi.waitFor(() => expect(firstLine(view, card)).toBe(1), WAIT);
      look();
      const pages = [firstLine(view, card)];
      while (!seen.has("VALUE_200") && pages.length < 40) {
        view.stdin.write(" ");
        view.stdin.write(" ");
        await vi.waitFor(() => expect(firstLine(view, card)).toBeGreaterThan(pages.at(-1)!), WAIT);
        look();
        pages.push(firstLine(view, card));
      }
      expect(seen.size).toBe(200);
      // Three arrow keys in one go move the mark from "No" to the first choice, and not the page. They answer nothing.
      expect(view.lastFrame()).toContain("❯ No");
      view.stdin.write("\u001b[A");
      view.stdin.write("\u001b[A");
      view.stdin.write("\u001b[A");
      await vi.waitFor(() => expect(view.lastFrame()).toContain("❯ Yes"), WAIT);
      expect(firstLine(view, card)).toBe(pages.at(-1));
      // Three times k in one go still moves three lines.
      view.stdin.write("k");
      view.stdin.write("k");
      view.stdin.write("k");
      await vi.waitFor(() => expect(firstLine(view, card)).toBe(pages.at(-1)! - 3), WAIT);
      expect(onDecide).not.toHaveBeenCalled();
      view.stdin.write("q");
      await vi.waitFor(() => expect(firstLine(view, card)).toBe(0), WAIT);
      view.stdin.write("1");
      await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"), WAIT);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  }, 60_000);
});
