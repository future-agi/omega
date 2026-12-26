import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { render as renderToTest } from "ink-testing-library";
import type { ReactElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cliVersion } from "../../cli-version.js";

const seen = vi.hoisted(() => ({ screen: undefined as unknown }));
vi.mock("ink", async (original) => ({
  ...(await original<typeof import("ink")>()),
  render: (screen: unknown) => {
    seen.screen = screen;
    return { waitUntilExit: () => new Promise(() => {}), unmount: () => {}, clear: () => {} };
  },
}));
vi.mock("./load-app.js", async (original) => ({
  ...(await original<typeof import("./load-app.js")>()),
  loadChatApp: () => new Promise(() => {}),
}));

const { tryRunFastChatTui } = await import("./fast-boot.js");
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
let home = "";
beforeEach(() => {
  seen.screen = undefined;
  home = mkdtempSync(path.join(os.tmpdir(), "omega-fb-long-"));
  mkdirSync(path.join(home, ".omega"));
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  rmSync(home, { recursive: true, force: true });
});

async function firstScreen(on: NodeJS.Platform) {
  const env = {
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    PATH: process.env["PATH"],
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_TELEMETRY: "0",
  };
  Object.defineProperty(process, "platform", { ...platform, value: on });
  void tryRunFastChatTui(["--workspace", home], {
    env,
    stdinIsTty: true,
    markOwnsProcess: () => {},
    startUpdateNotice: () => {},
  });
  await vi.waitFor(() => expect(seen.screen).toBeDefined());
  Object.defineProperty(process, "platform", platform);
  return renderToTest(seen.screen as ReactElement);
}

it("says with the first picture that Windows checks the new files, and counts the seconds", async () => {
  const ui = await firstScreen("win32");
  expect(ui.frames[0]).toContain("First start: Windows checks the new files, up to 30 s");
  await vi.waitFor(() => expect(ui.lastFrame()).toMatch(/new files, [12] s of up to 30/u), {
    timeout: 5_000,
  });
  ui.unmount();
});

it("says it at the first start of a version only, and nowhere else but on Windows", async () => {
  const elsewhere = await firstScreen("linux");
  expect(elsewhere.frames[0]).toContain("reading your settings");
  elsewhere.unmount();
  seen.screen = undefined;
  writeFileSync(
    path.join(home, ".omega", "tui-preferences.json"),
    JSON.stringify({ startedVersion: cliVersion() }),
  );
  const again = await firstScreen("win32");
  expect(again.frames[0]).toContain("reading your settings");
  again.unmount();
});

it("says after three seconds that it is still loading, on any computer", async () => {
  const ui = await firstScreen("linux");
  await vi.waitFor(() => expect(ui.lastFrame()).toMatch(/still loading, [345] s/u), {
    timeout: 8_000,
  });
  ui.unmount();
}, 15_000);
