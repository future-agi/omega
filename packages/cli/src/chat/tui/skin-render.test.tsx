/**
 * Rendered-output proofs for skins (T2) + the mono/NO_COLOR path (T3). Ink emits ANSI only when the terminal
 * reports color, so we force 24-bit color for the render, then read the raw SGR codes out of the frame. Truecolor
 * hex renders as `ESC[38;2;R;G;Bm`; the plain theme writes no colour code at all (dim and bold only) — which is
 * exactly how we prove the mono theme carries no hex to leak. FORCE_COLOR is set only for these tests and restored after, and the file uses
 * dynamic imports so Ink initializes its color level AFTER the env is in place.
 */
import { describe, it, expect, afterEach } from "vitest";

const RGB_TRUECOLOR = "38;2;"; // the prefix of a 24-bit foreground SGR code

describe("skin + color rendered output (T2/T3)", () => {
  const prevForceColor = process.env.FORCE_COLOR;
  afterEach(() => {
    if (prevForceColor === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = prevForceColor;
  });

  it("a skin changes ACTUAL rendered colors: neon's colour for the person's mark appears only under the skin (T2)", async () => {
    process.env.FORCE_COLOR = "3";
    const { render } = await import("ink-testing-library");
    const React = await import("react");
    const { MessageLine } = await import("./components/MessageLine.js");
    const { defaultTuiTheme } = await import("./theme.js");
    const { applySkin, resolveSkin } = await import("./skin.js");

    const neon = resolveSkin("neon")!;
    const neonMark = `${RGB_TRUECOLOR}250;255;0`; // #faff00
    const message = { id: "u1", role: "user" as const, text: "hello" };

    const base = render(React.createElement(MessageLine, { theme: defaultTuiTheme, message })).lastFrame() ?? "";
    const skinned = render(React.createElement(MessageLine, { theme: applySkin(defaultTuiTheme, neon), message })).lastFrame() ?? "";

    expect(base).not.toEqual(skinned); // the render genuinely differs, not just a label
    expect(skinned).toContain(neonMark);
    expect(base).not.toContain(neonMark);
    // The un-skinned brand is the terminal's own foreground (X02): no colour code to carry a hue.
    expect(defaultTuiTheme.brand).toBe("");
  }, 20_000);

  it("the mono/NO_COLOR theme strips hex — no truecolor codes in the rendered output (T3)", async () => {
    process.env.FORCE_COLOR = "3";
    const { render } = await import("ink-testing-library");
    const React = await import("react");
    const { MessageLine } = await import("./components/MessageLine.js");
    const { defaultTuiTheme, plainTuiTheme } = await import("./theme.js");
    const message = { id: "run-closed-1", role: "system" as const, text: "✓ 12s" };

    const colored = render(React.createElement(MessageLine, { theme: defaultTuiTheme, message })).lastFrame() ?? "";
    const mono = render(React.createElement(MessageLine, { theme: plainTuiTheme, message })).lastFrame() ?? "";

    expect(colored).toContain(RGB_TRUECOLOR);   // the forge theme's hex → 24-bit codes
    expect(mono).not.toContain(RGB_TRUECOLOR);  // the plain theme carries no colour at all (X13)
  });
});
