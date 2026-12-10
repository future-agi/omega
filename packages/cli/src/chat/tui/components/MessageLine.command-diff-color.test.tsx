/**
 * F28 — rendered-color proof that a diff INSIDE shell output is tinted only where it structurally is one.
 * Ink emits ANSI only when the terminal reports color, so FORCE_COLOR is set for these tests (restored after)
 * and Ink/React are imported dynamically so the color level initializes after the env is in place — the
 * same pattern as skin-render.test.tsx.
 *
 * Those dynamic imports load ink, React and MessageLine's whole dependency graph INSIDE the test body, so
 * module loading counts against the test's timeout: 4.2-4.9 s on a quiet host, and 5.6-13 s at load
 * average 31-46, where vitest's 5 s default timed it out in 3 of 3 runs. It carries its own budget.
 */
import { afterEach, describe, expect, it } from "vitest";

/** Cold-loading ink + React + MessageLine's graph is part of this test's work, not a hang. */
const COLD_IMPORT_BUDGET_MS = 60_000;

const rgbOf = (hex: string): string => {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (m === null) throw new Error(`not a hex colour: ${hex}`);
  return `38;2;${[m[1], m[2], m[3]].map((h) => parseInt(String(h), 16)).join(";")}`;
};

const STDOUT = [
  "> calc@1.0.0 test",
  "- all green",
  "--- final diff ---",
  "diff --git a/calc.js b/calc.js",
  "--- a/calc.js",
  "+++ b/calc.js",
  "@@ -1,3 +1,3 @@",
  " function add(a, b) {",
  "-  return a - b;",
  "+  return a + b;",
  " }",
  "+ printed after the diff"
].join("\n");

describe("F28 — shell output tints its embedded diff, and nothing else", () => {
  const prevForceColor = process.env.FORCE_COLOR;
  afterEach(() => {
    if (prevForceColor === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = prevForceColor;
  });

  it("added/removed lines inside the diff carry the add/del colours; the separator and later output do not", async () => {
    process.env.FORCE_COLOR = "3";
    const { render } = await import("ink-testing-library");
    const React = await import("react");
    const { MessageLine } = await import("./MessageLine.js");
    const { defaultTuiTheme: theme } = await import("../theme.js");

    const frame = render(React.createElement(MessageLine, {
      theme,
      columns: 120,
      outputMax: 1000,
      message: { id: "sh", role: "tool", text: "", tool: { name: "shell", state: "ok", detail: "git diff", output: STDOUT } }
    })).lastFrame() ?? "";
    // Only the text INSIDE the card border: the default theme's border colour shares the success hue.
    const lineWith = (text: string): string => {
      const line = frame.split("\n").find((l) => l.includes(text)) ?? "";
      const inner = line.slice(line.indexOf("│") + 1, line.lastIndexOf("│"));
      return inner.replace(/(?:\u001b\[[0-9;]*m)+$/u, "");
    };
    const add = rgbOf(theme.success);
    const del = rgbOf(theme.danger);

    expect(frame).not.toContain("Edited");
    expect(lineWith("+  return a + b;")).toContain(add);
    expect(lineWith("-  return a - b;")).toContain(del);
    for (const plain of ["--- final diff ---", "- all green", "+ printed after the diff", "> calc@1.0.0 test"]) {
      const line = lineWith(plain);
      expect(line, plain).not.toBe("");
      expect(line, plain).not.toContain(add);
      expect(line, plain).not.toContain(del);
    }
  }, COLD_IMPORT_BUDGET_MS);
});
