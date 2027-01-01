import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { render as renderToTest } from "ink-testing-library";
import type { ReactElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cliVersion } from "../../cli-version.js";

const seen = vi.hoisted(() => ({
  screen: undefined as unknown,
  atLoad: undefined as string | undefined,
  frame: () => "" as string,
}));
vi.mock("ink", async (original) => ({
  ...(await original<typeof import("ink")>()),
  render: (screen: unknown) => {
    seen.screen = screen;
    return { waitUntilExit: () => new Promise(() => {}), unmount: () => {}, clear: () => {} };
  },
}));
// The chat's code never arrives: what stands on the screen is there without it.
vi.mock("./load-app.js", async (original) => ({
  ...(await original<typeof import("./load-app.js")>()),
  loadChatApp: () => {
    seen.atLoad ??= seen.frame();
    return new Promise(() => {});
  },
}));

const { tryRunFastChatTui } = await import("./fast-boot.js");
const { forgetStar } = await import("./components/StartStar.js");
const { setTuiColourDepth, tuiColourDepth } = await import("./theme.js");

const STAR = /[▖▗▘▙▚▛▜▝▞▟▀▄▌▐█\u{1fb00}-\u{1fb3b}]/u;
const depth = tuiColourDepth();
const isTTY = process.stdout.isTTY;
let home = "";
beforeEach(() => {
  forgetStar();
  setTuiColourDepth("truecolor");
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  home = mkdtempSync(path.join(os.tmpdir(), "omega-fb-star-"));
  mkdirSync(path.join(home, ".omega"));
});
afterEach(() => {
  setTuiColourDepth(depth);
  Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true });
  rmSync(home, { recursive: true, force: true });
});

it.each(["end", "bottom"])(
  "stands beside the words with the second picture, while the chat's code still loads, and the message box does not move (%s)",
  async (messageBox) => {
    writeFileSync(
      path.join(home, ".omega", "tui-preferences.json"),
      JSON.stringify({ startedVersion: cliVersion(), messageBox }),
    );
    const env = {
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      PATH: process.env["PATH"],
      TERM: "xterm-kitty",
      COLORTERM: "truecolor",
      LANG: "en_US.UTF-8",
      OMEGA_NO_UPDATE_CHECK: "1",
      OMEGA_TELEMETRY: "0",
      // The star that moves is born when the chat is there: until then this screen has a quiet sky.
      OMEGA_REDUCED_MOTION: "1",
    };
    void tryRunFastChatTui(["--workspace", home], {
      env,
      stdinIsTty: true,
      markOwnsProcess: () => {},
      startUpdateNotice: () => {},
    });
    await vi.waitFor(() => expect(seen.screen).toBeDefined());
    const ui = renderToTest(seen.screen as ReactElement);
    seen.frame = () => ui.lastFrame() ?? "";
    const rows = (frame: string | undefined): readonly string[] => (frame ?? "").split("\n");
    const box = (frame: string | undefined): number =>
      rows(frame)
        .map((row) => row.includes("Ask anything"))
        .lastIndexOf(true);
    expect(ui.frames[0]).toContain("Ask anything");
    expect(ui.frames[0]).not.toMatch(STAR);
    await vi.waitFor(
      () => expect(rows(ui.lastFrame()).filter((row) => STAR.test(row)).length).toBeGreaterThan(8),
      { timeout: 5_000 },
    );
    expect(box(ui.lastFrame())).toBe(box(ui.frames[0]));
    // Loading holds everything up: it begins when the star is out.
    await vi.waitFor(() => expect(seen.atLoad).toMatch(STAR), { timeout: 5_000 });
    ui.unmount();
  },
);
