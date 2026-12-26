import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// Ink writes colour only when chalk finds a colour terminal, and chalk reads FORCE_COLOR once, at import.
const savedForceColor = vi.hoisted(() => {
  const saved = process.env.FORCE_COLOR;
  process.env.FORCE_COLOR = "3";
  return saved;
});

import { buildTrustCeremony } from "../directory-trust.js";
import { ApprovalOverlay } from "./components/ApprovalOverlay.js";
import { MessageLine } from "./components/MessageLine.js";
import { TrustPrompt } from "./components/TrustPrompt.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { contrastRatio } from "./readable-palette.js";
import { readInEveryWindow, resolveTuiTheme, setAutoThemeBackground, textOnCard } from "./theme.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => {
  cleanup();
  setAutoThemeBackground(undefined);
});
afterAll(() => {
  if (savedForceColor === undefined) delete process.env.FORCE_COLOR;
  else process.env.FORCE_COLOR = savedForceColor;
});

const BLACK = "#000000";
const DARK_GREY = "#282c34";
const WHITE = "#ffffff";
const hex = (code: string): string =>
  `#${code
    .split(";")
    .slice(2)
    .map((part) => Number(part).toString(16).padStart(2, "0"))
    .join("")}`;

/** The colours in force where `needle` starts: `undefined` is the terminal's own. */
function drawnAt(frame: string, needle: string): { readonly ink?: string; readonly fill?: string } {
  const at = frame.indexOf(needle);
  expect(at, `"${needle}" is on the screen`).toBeGreaterThanOrEqual(0);
  const before = frame.slice(0, at);
  const last = (set: RegExp, reset: RegExp): string | undefined => {
    const found = [...before.matchAll(set)].at(-1);
    const cleared = [...before.matchAll(reset)].at(-1);
    return found === undefined || (cleared !== undefined && cleared.index > found.index)
      ? undefined
      : hex(found[1]!);
  };
  const ink = last(/\x1b\[(38;2;\d+;\d+;\d+)m/gu, /\x1b\[39m/gu);
  const fill = last(/\x1b\[(48;2;\d+;\d+;\d+)m/gu, /\x1b\[49m/gu);
  return { ...(ink !== undefined ? { ink } : {}), ...(fill !== undefined ? { fill } : {}) };
}

/** The contrast of `needle` in a window with this background, whose own text is black or white. */
const contrastIn = (window: string, frame: string, needle: string): number => {
  const { ink, fill } = drawnAt(frame, needle);
  return contrastRatio(ink ?? (window === WHITE ? BLACK : "#cccccc"), fill ?? window);
};

const COMMAND = "rm -r build && npm run build";
const card = (theme = resolveTuiTheme("auto")) =>
  render(
    <ApprovalOverlay
      theme={theme}
      request={{ id: "a1", command: COMMAND, risk: "high", factor: "destructive shell" }}
      onDecide={() => {}}
      columns={100}
    />,
  ).lastFrame() ?? "";
const sent = () =>
  render(
    <MessageLine
      theme={resolveTuiTheme("auto")}
      message={{ id: "u1", role: "user", text: "clean the build" }}
      columns={100}
    />,
  ).lastFrame() ?? "";
const summary = () =>
  render(
    <MessageLine
      theme={resolveTuiTheme("auto")}
      message={{ id: "run-closed-1", role: "system", text: "✓ Ran rm -r build · 5 lines" }}
      columns={100}
    />,
  ).lastFrame() ?? "";
const notice = () =>
  render(<MessageLine theme={resolveTuiTheme("auto")} message={{ id: "n1", role: "system", text: "⚠ An independent check could not confirm this" }} columns={100} />).lastFrame() ?? "";

describe("a terminal that says nothing, after an earlier start in a window of the other brightness", () => {
  it.each([
    ["dark", WHITE],
    ["light", BLACK],
    ["light", DARK_GREY],
    ["dark", BLACK],
    ["dark", DARK_GREY],
    ["light", WHITE],
  ] as const)(
    "remembered %s, now %s: the command, the sent message, what a command did and what Omega says can be read",
    (remembered, window) => {
      setAutoThemeBackground(remembered, undefined, true);
      expect(contrastIn(window, card(), COMMAND), "the command").toBeGreaterThanOrEqual(7);
      expect(
        contrastIn(window, sent(), "clean the build"),
        "the sent message",
      ).toBeGreaterThanOrEqual(7);
      expect(
        contrastIn(window, summary(), "Ran rm -r build"),
        "what the command did",
      ).toBeGreaterThanOrEqual(7);
      expect(
        contrastIn(window, notice(), "⚠ An independent check"),
        "what Omega says between the messages",
      ).toBeGreaterThanOrEqual(7);
    },
  );

  it("keeps the colours of the theme: palette, frames, marks and warnings are the ones for the remembered background", () => {
    setAutoThemeBackground("dark");
    const known = resolveTuiTheme("auto");
    const before = card();
    setAutoThemeBackground("dark", undefined, true);
    expect(resolveTuiTheme("auto")).toBe(known);
    const after = card();
    for (const word of ["wants to run", "esc"])
      expect(drawnAt(after, word)).toEqual(drawnAt(before, word));
  });

  it("the folder on the card that asks about it can be read as well", () => {
    setAutoThemeBackground("dark", undefined, true);
    const ceremony = buildTrustCeremony({ workspaceRoot: "/work/shop", homeDir: "/home/dev" });
    const frame =
      render(
        <TrustPrompt
          theme={resolveTuiTheme("auto")}
          ceremony={ceremony}
          columns={100}
          rows={40}
          onDecide={() => {}}
        />,
      ).lastFrame() ?? "";
    expect(contrastIn(WHITE, frame, "/work/shop")).toBeGreaterThanOrEqual(7);
  });
});

describe("where the background is known", () => {
  it.each(["dark", "light"] as const)("%s: nothing changes", (background) => {
    setAutoThemeBackground(background);
    const theme = resolveTuiTheme("auto");
    expect(readInEveryWindow(theme.muted)).toBe(theme.muted);
    expect(textOnCard(theme)).toBe(theme.text);
    expect(drawnAt(card(), COMMAND).ink).toBeUndefined();
  });

  it("a theme somebody chose, in a terminal that never said anything: the command reads on the theme's own card", () => {
    setAutoThemeBackground(undefined);
    for (const name of ["dark", "light", "nebula"]) {
      const { ink, fill } = drawnAt(card(resolveTuiTheme(name)), COMMAND);
      expect(contrastRatio(ink!, fill!), name).toBeGreaterThanOrEqual(7);
    }
    expect(drawnAt(card(), COMMAND)).toEqual({}); // the default theme has no fill there, and the terminal's own colour
  });
});
