import { createElement } from "react";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { DESIGNER_TUI_THEMES } from "../themes.js";

function plain(frame: string | undefined): string {
  // eslint-disable-next-line no-control-regex
  return (frame ?? "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[║╔╗╚╝═│╭╮╰╯─]/g, " ")
    .replace(/\s+/g, " ");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("unreviewed command card, small terminal", () => {
  it("says why the highlight cannot move to once instead of snapping back to deny silently", async () => {
    const command = `python3 -c "${Array.from({ length: 12 }, (_, i) => `print('line ${i + 1} of a long inline script')`).join("\n")}"`;
    let decided: string | undefined;
    const app = render(
      createElement(ApprovalOverlay, {
        theme: DESIGNER_TUI_THEMES["future-agi"],
        columns: 60,
        rows: 18,
        request: {
          id: "req-unreviewed-move",
          command,
          risk: "high",
          factor: "opaque_or_egress_shape",
          allowedDecisions: ["deny", "once"],
        },
        onDecide: (decision) => {
          decided = decision;
        },
      }),
    );
    try {
      await sleep(750);
      expect(plain(app.lastFrame())).toMatch(/more lines?/);
      app.stdin.write("\u001B[B");
      await sleep(60);
      const after = plain(app.lastFrame());
      expect(decided).toBeUndefined();
      // The card says why at once ("Show the rest first"), and the highlight stays on No.
      expect(after).toMatch(/Show the rest first, \d+ more lines/);
      expect(after).toMatch(/❯ No/);
      expect(after).not.toMatch(/❯ (?:Yes|Once)/i);
    } finally {
      app.unmount();
    }
  });
});
