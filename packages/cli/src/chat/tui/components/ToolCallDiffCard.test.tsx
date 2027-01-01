import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { defaultTuiTheme } from "../theme.js";
import { ToolCallDiffCard } from "./ToolCallDiffCard.js";

const DIFF = [
  "diff --git a/fundraise-forensic-analysis.md b/fundraise-forensic-analysis.md",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/fundraise-forensic-analysis.md",
  "@@ -0,0 +1,4 @@",
  "+# Fundraise Forensic Analysis",
  "+Comprehensive forensic audit of investor outreach and diligence across archived Hermes records.",
  "+Verified ARR cohorts against Stripe ledger exports.",
  "+Shipped follow-up appendix.",
].join("\n");

describe("ToolCallDiffCard", () => {
  it("renders crisp +N -M header badge and word-wrapped diff lines without mid-word breaks", () => {
    const { lastFrame, unmount } = render(
      <ToolCallDiffCard
        theme={defaultTuiTheme}
        diff={DIFF}
        columns={82}
        diffSummary={{
          files: [
            { path: "fundraise-forensic-analysis.md", state: "added", added: 207, removed: 0 },
          ],
          totalAdded: 207,
          totalRemoved: 0,
        }}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Added");
    expect(frame).toContain("+207");
    expect(frame).toContain("-0");
    expect(frame).toContain("fundraise-forensic-analysis.md");
    expect(frame).toContain("Hermes");
    expect(frame).not.toMatch(/Herm\n\s+es/u);
    unmount();
  });

  it("supports collapsed-by-default compact 1-line accordion mode", () => {
    const { lastFrame, unmount } = render(
      <ToolCallDiffCard theme={defaultTuiTheme} diff={DIFF} columns={90} collapsed />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("▸");
    expect(frame).toContain("fundraise-forensic-analysis.md");
    expect(frame).toContain("Ctrl+O full diff");
    expect(frame).not.toContain("Stripe ledger exports");
    unmount();
  });

  it("truncates long diffs cleanly with overflow count and expand hint", () => {
    const { lastFrame, unmount } = render(
      <ToolCallDiffCard theme={defaultTuiTheme} diff={DIFF} columns={100} maxLines={2} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("more line");
    expect(frame).toContain("Ctrl+O full diff");
    unmount();
  });
});
