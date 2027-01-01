import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { defaultTuiTheme } from "../theme.js";
import {
  createTuiTurnQueue,
  formatPendingInputSummary,
  queuePreviewItemsOf,
} from "../turn-queue.js";
import { isBusySafeSlashCommand, resolveBusyInputAction } from "../busy-input-policy.js";
import {
  QUEUED_ITEM_PREFIX,
  QueuedMessages,
  STEER_SECTION_HEADER,
  buildQueuedMessagesPreview,
} from "./QueuedMessages.js";

describe("QueuedMessages (3-row rolling Queue vs Steer preview strip)", () => {
  it("returns null / undefined when there are no steers or queued follow-ups", () => {
    expect(buildQueuedMessagesPreview({ steers: [], queued: [] })).toBeUndefined();
    const frame =
      render(<QueuedMessages theme={defaultTuiTheme} steers={[]} queued={[]} />).lastFrame() ?? "";
    expect(frame).toBe("");
  });

  it("separates Steers (after next tool call · Esc to send now) from Queued follow-ups (  ↳ , ↑ edit last)", () => {
    const frame =
      render(
        <QueuedMessages
          theme={defaultTuiTheme}
          columns={100}
          steers={[{ id: 1, text: "focus only on src/auth.ts" }]}
          queued={[
            { id: 10, text: "run pnpm test after the refactor" },
            { id: 11, text: "summarize the diff for the PR" },
          ]}
        />,
      ).lastFrame() ?? "";

    expect(frame).toContain(STEER_SECTION_HEADER);
    expect(frame).toContain("focus only on src/auth.ts");
    expect(frame).toContain("Queued follow-ups (2) · ↑ edit last");
    expect(frame).toContain(`${QUEUED_ITEM_PREFIX}run pnpm test after the refactor`);
    expect(frame).toContain(`${QUEUED_ITEM_PREFIX}summarize the diff for the PR`);
  });

  it("caps each section to 3 rolling rows with overflow counts and marks rejected steers / held items", () => {
    const preview = buildQueuedMessagesPreview({
      columns: 90,
      steers: [
        { id: 1, text: "steer one" },
        { id: 2, text: "steer two" },
        { id: 3, text: "steer three", rejected: true, reason: "shell active" },
        { id: 4, text: "steer four" },
      ],
      queued: [
        { id: 1, text: "first queued", isHeld: true },
        { id: 2, text: "second queued" },
        { id: 3, text: "third queued" },
        { id: 4, text: "fourth queued" },
        { id: 5, text: "fifth queued" },
      ],
    });
    expect(preview).toBeDefined();
    const steerSection = preview!.sections.find((s) => s.kind === "steers")!;
    const queueSection = preview!.sections.find((s) => s.kind === "queued")!;
    expect(steerSection.overflowCount).toBe(1);
    expect(
      steerSection.rows.some(
        (r) => r.tone === "rejected" && r.text.includes("rejected: shell active"),
      ),
    ).toBe(true);
    expect(steerSection.rows.at(-1)?.text).toContain("+1 earlier steer");
    expect(queueSection.overflowCount).toBe(2);
    expect(queueSection.header).toContain("1 held");
    expect(queueSection.rows[0]?.tone).toBe("held");
    expect(queueSection.rows.at(-1)?.text).toContain("+2 more queued");
  });

  it("projects directly from TuiTurnQueue and formats pending summary cleanly", () => {
    const queue = createTuiTurnQueue();
    queue.add("first follow-up");
    queue.add("second follow-up");
    const items = queuePreviewItemsOf(queue);
    expect(items).toEqual([
      { id: 1, text: "first follow-up", isHeld: false },
      { id: 2, text: "second follow-up", isHeld: false },
    ]);
    expect(formatPendingInputSummary({ steers: 1, queued: 2, held: 1 })).toBe(
      "1 steer · 2 queued (1 held)",
    );
    expect(formatPendingInputSummary({ steers: 0, queued: 0 })).toBeUndefined();
  });

  it("classifies busy actions and read-only mid-turn slash commands cleanly", () => {
    expect(resolveBusyInputAction({ busy: true, modelTurnSteerable: true, redirect: true })).toBe(
      "redirect",
    );
    expect(resolveBusyInputAction({ busy: true, modelTurnSteerable: true })).toBe("steer");
    expect(resolveBusyInputAction({ busy: true, modelTurnSteerable: false })).toBe("queue");
    expect(resolveBusyInputAction({ busy: false, modelTurnSteerable: false })).toBe("send");

    expect(isBusySafeSlashCommand("/status")).toBe(true);
    expect(isBusySafeSlashCommand("/diff")).toBe(true);
    expect(isBusySafeSlashCommand("/btw what does flag -z do?")).toBe(true);
    expect(isBusySafeSlashCommand("/compact --dry-run")).toBe(true);
    expect(isBusySafeSlashCommand("/rewind --dry-run")).toBe(true);
    expect(isBusySafeSlashCommand("/compact")).toBe(false);
    expect(isBusySafeSlashCommand("/fork new-branch")).toBe(false);
    expect(isBusySafeSlashCommand("/rewind 2")).toBe(false);
  });
});
