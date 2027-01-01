import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { noAnswerBefore } from "../prompt-ready.test-helper.js";
import { QUESTION_NEW_MS } from "../consent-gesture.js";
import { defaultTuiTheme } from "../theme.js";
import { KEY_ALONE_MS } from "../typing-pause.js";
import type { TuiApprovalRequest } from "../types.js";
import { ApprovalOverlay, approvalPrimaryChoicesSummary } from "./ApprovalOverlay.js";
import {
  ApprovalWaitingBanner,
  approvalWaitingBannerText,
  shouldDeferApprovalForDraft,
} from "./ApprovalWaitingBanner.js";

const { render, cleanup } = createTrackedInkRenderer();
beforeEach(noAnswerBefore);
afterEach(cleanup);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const req: TuiApprovalRequest = {
  id: "req-draft-tell",
  command: "rm -rf dist && pnpm build",
  risk: "high",
  factor: "filesystem write",
};

describe("Draft-safe ApprovalWaitingBanner + Hermes `t` Tell-instead", () => {
  it("keeps Allow once front-and-center in primary choices summary (never hidden)", () => {
    const summary = approvalPrimaryChoicesSummary(["deny", "once", "session", "always"]);
    expect(summary.startsWith("1 Allow once")).toBe(true);
    expect(summary).toContain("2 Allow for session");
    expect(summary).toContain("Esc Deny");
    expect(summary).toContain("t Tell instead");
  });

  it("defers approval interaction to a polite non-stealing banner when hasComposerDraft is true", async () => {
    expect(shouldDeferApprovalForDraft(true)).toBe(true);
    expect(shouldDeferApprovalForDraft(false, "draft")).toBe(false);
    expect(shouldDeferApprovalForDraft(undefined, "unsent draft")).toBe(true);
    expect(shouldDeferApprovalForDraft(undefined, "   ")).toBe(false);

    const bannerCopy = approvalWaitingBannerText(req, 2, 120, { hasComposerDraft: true });
    expect(bannerCopy).toContain("Approval waiting (2 pending)");
    expect(bannerCopy).toContain("stash draft to answer");

    const onDecide = vi.fn();
    const { lastFrame, stdin } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={req}
        pendingCount={2}
        columns={120}
        hasComposerDraft
        onDecide={onDecide}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Approval waiting (2 pending)");
    expect(frame).toContain("Ctrl+S stash draft to answer");

    // Typing y, n, 1, 2, Enter must NEVER hijack keystrokes or trigger onDecide while draft is active!
    await sleep(QUESTION_NEW_MS + 60);
    stdin.write("y");
    stdin.write("n");
    stdin.write("1");
    stdin.write("2");
    stdin.write("\r");
    await sleep(KEY_ALONE_MS + 60);
    expect(onDecide).not.toHaveBeenCalled();

    const directBanner =
      render(
        <ApprovalWaitingBanner
          theme={defaultTuiTheme}
          request={req}
          pendingCount={1}
          columns={120}
          hasComposerDraft
        />,
      ).lastFrame() ?? "";
    expect(directBanner).toContain("Approval waiting (1 pending)");
  });

  it("opens inline Hermes `t` Tell-instead box, denies the tool call, and sends the exact steering reason back", async () => {
    const onDecide = vi.fn();
    const onTellInstead = vi.fn();
    const { lastFrame, stdin } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={req}
        columns={100}
        rows={30}
        onDecide={onDecide}
        onTellInstead={onTellInstead}
      />,
    );

    await sleep(QUESTION_NEW_MS + 100);
    stdin.write("t");
    await sleep(KEY_ALONE_MS + 100);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Tell Omega what to do instead"));
    expect(onDecide).not.toHaveBeenCalled();

    // Esc exits Tell-instead back to approval card cleanly without deciding
    stdin.write("\x1b");
    await vi.waitFor(() =>
      expect(lastFrame() ?? "").not.toContain("Tell Omega what to do instead"),
    );
    expect(onDecide).not.toHaveBeenCalled();

    // Press `t` again, type steering instruction, press Enter -> denies with exact reason
    await sleep(60);
    stdin.write("t");
    await sleep(KEY_ALONE_MS + 100);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Tell Omega what to do instead"));

    stdin.write("Use pnpm build without rm -rf");
    await sleep(40);
    stdin.write("\r");
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledTimes(1));
    expect(onTellInstead).toHaveBeenCalledWith("Use pnpm build without rm -rf");
    expect(onDecide).toHaveBeenCalledWith("deny", undefined, "Use pnpm build without rm -rf");
  });
});
