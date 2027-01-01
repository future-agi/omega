/**
 * Rendered truecolor proof for Markdown headings, fenced unified diffs, and DiffLines word highlights / tinted gutters.
 * Sets FORCE_COLOR=3 before dynamically importing Ink/React so Chalk emits 24-bit ANSI sequences reliably in headless CI.
 */
import { afterEach, describe, expect, it } from "vitest";

const COLD_IMPORT_BUDGET_MS = 90_000;

describe("Markdown and DiffLines truecolor craft", () => {
  const prevForceColor = process.env.FORCE_COLOR;
  afterEach(() => {
    if (prevForceColor === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = prevForceColor;
  });

  it(
    "renders heading luminance hierarchy, fenced diff word highlights, and green/red tinted gutters",
    async () => {
      process.env.FORCE_COLOR = "3";
      const { render } = await import("ink-testing-library");
      const React = await import("react");
      const { Markdown } = await import("./Markdown.js");
      const { DiffLines } = await import("./DiffView.js");
      const { defaultTuiTheme } = await import("../theme.js");
      const theme = { ...defaultTuiTheme, ground: "#111217", text: "#d2d5de" };

      // 1. Headings: # -> the accent (#a4b4ff), ## -> bright (#f6f7fb), ### -> text (#d2d5de), #### -> muted (#a3a8b8)
      const headings = render(
        React.createElement(Markdown, {
          theme,
          columns: 60,
          text: "# Title\n\n## Part\n\n### Detail\n\n#### Footnote",
        }),
      );
      const headingFrame = headings.lastFrame() ?? "";
      expect(headingFrame).toContain("38;2;164;180;255");
      expect(headingFrame).toContain("38;2;246;247;251");
      expect(headingFrame).toContain("38;2;210;213;222");
      expect(headingFrame).toContain("38;2;163;168;184");
      headings.unmount();

      // 2. Fenced unified diff: word-level addedWords (#224232) / removedWords (#582d38) + green/red gutters
      const fencedDiff = render(
        React.createElement(Markdown, {
          theme,
          columns: 60,
          text: [
            "```diff",
            "--- a/src/port.ts",
            "+++ b/src/port.ts",
            "@@ -1,2 +1,2 @@",
            "-const port = 3000;",
            "+const port = 8080;",
            " export { port };",
            "```",
          ].join("\n"),
        }),
      );
      const fencedFrame = fencedDiff.lastFrame() ?? "";
      expect(fencedFrame).toContain("48;2;34;66;50"); // addedWords #224232
      expect(fencedFrame).toContain("48;2;88;45;56"); // removedWords #582d38
      expect(fencedFrame).toContain("48;2;24;41;32"); // added row #182920
      expect(fencedFrame).toContain("48;2;50;31;35"); // removed row #321f23
      expect(fencedFrame).toContain("38;2;143;201;163"); // green gutter/sign #8fc9a3
      expect(fencedFrame).toContain("38;2;231;154;156"); // red gutter/sign #e79a9c
      fencedDiff.unmount();

      // 3. DiffLines (/diff & inline changes): word-level changed spans + green/red tinted line numbers
      const diffView = render(
        React.createElement(DiffLines, {
          theme,
          width: 60,
          file: "src/port.ts",
          rows: [
            { kind: "del", numbers: " 1", text: "-const port = 3000;" },
            { kind: "add", numbers: " 1", text: "+const port = 8080;" },
            { kind: "context", numbers: " 2", text: " export { port };" },
          ],
        }),
      );
      const diffFrame = diffView.lastFrame() ?? "";
      expect(diffFrame).toContain("48;2;34;66;50");
      expect(diffFrame).toContain("48;2;88;45;56");
      expect(diffFrame).toContain("38;2;143;201;163");
      expect(diffFrame).toContain("38;2;231;154;156");
      diffView.unmount();

      // 4. EndRow: embedded OSC-8 clickable filenames paint in omega blue (#b8c5e2 = 184;197;226) with intact OSC-8 hyperlink
      const { EndRow } = await import("./EndRow.js");
      const end = render(
        React.createElement(EndRow, {
          theme,
          text: "✓ Changed police.js in 4s",
          draw: (words: string) =>
            words.replace(
              "police.js",
              "\u001b]8;;file:///tmp/police.js\u0007police.js\u001b]8;;\u0007",
            ),
        }),
      );
      const endFrame = end.lastFrame() ?? "";
      expect(endFrame).toContain("38;2;184;197;226");
      expect(endFrame).toContain("\u001b]8;;file:///tmp/police.js\u0007police.js\u001b]8;;\u0007");
      end.unmount();

      // 5. LiveRow star: flows from ice (#b4e1ff = 180;225;255) while active, rests still in accent (#a4b4ff = 164;180;255) once quiet
      const { LiveRow } = await import("./surface/LiveRow.js");
      const activeRow = render(
        React.createElement(LiveRow, {
          theme,
          columns: 100,
          words: "Reading files",
          motion: "full",
          isQuiet: false,
        }),
      );
      expect(activeRow.lastFrame() ?? "").toContain("38;2;180;225;255");
      activeRow.unmount();

      const quietRow = render(
        React.createElement(LiveRow, {
          theme,
          columns: 100,
          words: "Waiting for model",
          motion: "full",
          isQuiet: true,
        }),
      );
      const quietFrame = quietRow.lastFrame() ?? "";
      expect(quietFrame).toContain("✦");
      expect(quietFrame).toContain("38;2;164;180;255");
      expect(quietFrame).not.toContain("38;2;180;225;255");
      quietRow.unmount();
    },
    COLD_IMPORT_BUDGET_MS,
  );
});
