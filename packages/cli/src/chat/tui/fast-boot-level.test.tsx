import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { render as renderToTest } from "ink-testing-library";
import type { ReactElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { keepLevel, keptLevelAtOnce } from "../kept-level.js";
import { trustFolderAsItIs } from "../trusted-folder.test-helper.js";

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
let home = "";
let env: NodeJS.ProcessEnv;
const shop = () => ({ workspaceRoot: path.join(home, "shop"), env });
beforeEach(async () => {
  seen.screen = undefined;
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-fb-level-")));
  for (const folder of [".omega", "shop"]) mkdirSync(path.join(home, folder));
  env = {
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    PATH: process.env["PATH"],
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_TELEMETRY: "0",
  };
  trustFolderAsItIs(shop());
  await new Promise((resolve) => setTimeout(resolve, 5));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

async function firstPicture(): Promise<string> {
  void tryRunFastChatTui(["--workspace", shop().workspaceRoot], {
    env,
    stdinIsTty: true,
    markOwnsProcess: () => {},
    startUpdateNotice: () => {},
  });
  await vi.waitFor(() => expect(seen.screen).toBeDefined());
  const ui = renderToTest(seen.screen as ReactElement);
  const [first = ""] = ui.frames;
  ui.unmount();
  return first;
}

it("shows the level of the last chat in the first picture", async () => {
  keepLevel(shop(), "auto-edit", undefined);
  const picture = await firstPicture();
  expect(picture).toContain("accept edits");
  expect(picture).not.toContain("reading your settings");
});

it("shows none that a newer setting has replaced, nor one without a choice", async () => {
  expect(await firstPicture()).not.toContain("accept edits");
  seen.screen = undefined;
  keepLevel(shop(), "auto-edit", undefined);
  writeFileSync(
    path.join(home, ".omega", "config.json"),
    JSON.stringify({ permissionMode: "plan" }),
  );
  expect(await firstPicture()).not.toContain("accept edits");
});

it("a flag, a profile and company rules come before it", () => {
  keepLevel(shop(), "auto-edit", undefined);
  const at = (args: readonly string[], hasCompanyRules = false) =>
    keptLevelAtOnce(shop(), { args, inSettings: undefined, hasCompanyRules });
  expect(at([])).toBe("auto-edit");
  expect(at(["--continue"])).toBe("auto-edit");
  for (const args of [
    ["--mode", "plan"],
    ["--mode=plan"],
    ["--yolo"],
    ["--full-access"],
    ["--dangerously-allow-all-tools"],
    ["--permission-profile", "careful"],
  ])
    expect(at(args), args[0]).toBeUndefined();
  expect(at([], true)).toBeUndefined();
});
