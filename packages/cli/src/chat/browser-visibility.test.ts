import { browserEngineDescription } from "./browser-driver-status.js";
import { describe, expect, it } from "vitest";
import { browserVisibilityNote, interactiveBrowserVisible } from "./browser-visibility.js";

/**
 * DEFECT C regression. The owner was asked to "take over" a browser that had no window: the interactive
 * chat path called `discoverPlatformAgentTools({})`, so `browserHeadless` was undefined, the provider
 * default (`headless ?? true`) applied, and Playwright launched `chrome-headless-shell`. Benchmarks must
 * stay headless — they always take the other branch and a campaign must never pop a window.
 */

const MAC_TTY = {
  isTty: true,
  json: false,
  benchmarkIsolated: false,
  env: {} as Record<string, string | undefined>,
  platform: "darwin",
};

describe("interactiveBrowserVisible", () => {
  it("interactive chat on a desktop gets a VISIBLE browser", () => {
    expect(interactiveBrowserVisible(MAC_TTY)).toBe(true);
  });

  it("a benchmark run stays headless even though its PTY makes isTty true", () => {
    // drive.py opens a real pty, so isTty alone would have sent a campaign headful.
    expect(interactiveBrowserVisible({ ...MAC_TTY, benchmarkIsolated: true })).toBe(false);
  });

  it("--json and non-TTY surfaces stay headless (nobody is watching a window)", () => {
    expect(interactiveBrowserVisible({ ...MAC_TTY, json: true })).toBe(false);
    expect(interactiveBrowserVisible({ ...MAC_TTY, isTty: false })).toBe(false);
  });

  it("OMEGA_BROWSER_HEADLESS is an absolute kill switch", () => {
    expect(interactiveBrowserVisible({ ...MAC_TTY, env: { OMEGA_BROWSER_HEADLESS: "1" } })).toBe(false);
    expect(interactiveBrowserVisible({
      ...MAC_TTY,
      env: { OMEGA_BROWSER_HEADLESS: "1", OMEGA_BROWSER_HEADFUL: "1" },
    })).toBe(false);
  });

  it("SSH and CI have a TTY but no screen", () => {
    expect(interactiveBrowserVisible({ ...MAC_TTY, env: { SSH_CONNECTION: "1.2.3.4 22 5.6.7.8 22" } })).toBe(false);
    expect(interactiveBrowserVisible({ ...MAC_TTY, env: { SSH_TTY: "/dev/ttys001" } })).toBe(false);
    expect(interactiveBrowserVisible({ ...MAC_TTY, env: { CI: "true" } })).toBe(false);
  });

  it("linux needs a display server; a forced flag overrides the probe", () => {
    expect(interactiveBrowserVisible({ ...MAC_TTY, platform: "linux", env: {} })).toBe(false);
    expect(interactiveBrowserVisible({ ...MAC_TTY, platform: "linux", env: { DISPLAY: ":0" } })).toBe(true);
    expect(interactiveBrowserVisible({ ...MAC_TTY, platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" } })).toBe(true);
    expect(interactiveBrowserVisible({ ...MAC_TTY, platform: "linux", env: { OMEGA_BROWSER_HEADFUL: "1" } })).toBe(true);
  });

  it("names the outcome so the operator can see which way it went", () => {
    expect(browserVisibilityNote(true)).toContain("take over");
    expect(browserVisibilityNote(false)).toContain("headless");
  });
});

/**
 * GATE-CT-008 — `/help browser` promised "headless Chromium" while `/browser` reported "visible
 * Chromium (Playwright)" in the same session. Visibility is decided at launch from the TTY, CI,
 * DISPLAY and the OMEGA_BROWSER_* switches, so a constant could only ever be right half the time.
 */
describe("how the engine is described", () => {
  it("says which mode it is, when the caller knows", () => {
    expect(browserEngineDescription(true)).toContain("visible Chromium");
    expect(browserEngineDescription(false)).toContain("headless Chromium");
    expect(browserEngineDescription(true)).not.toContain("headless");
    expect(browserEngineDescription(false)).not.toContain("visible");
  });

  it("claims NEITHER mode when the caller cannot know, and points at the one that can", () => {
    const unknown = browserEngineDescription(undefined);
    expect(unknown).toContain("Chromium");
    expect(unknown).toContain("decided at launch");
    expect(unknown).toContain("/browser");
    // The whole point: no constant asserting a mode this caller has not resolved.
    expect(unknown).not.toMatch(/^headless|^visible/u);
  });

  it("agrees with the note the runtime prints for the same resolution", () => {
    for (const visible of [true, false]) {
      const mode = visible ? "visible" : "headless";
      expect(browserEngineDescription(visible)).toContain(mode);
      expect(browserVisibilityNote(visible)).toContain(mode);
    }
  });
});
