import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

const seen = vi.hoisted(() => ({ screen: undefined as unknown, isSenderThere: false }));
vi.mock("ink", async (original) => ({
  ...(await original<typeof import("ink")>()),
  render: (screen: unknown) => {
    seen.screen = screen;
    return { waitUntilExit: () => new Promise(() => {}), unmount: () => {}, clear: () => {} };
  },
}));
vi.mock("../../telemetry/index.js", () => {
  seen.isSenderThere = true;
  return {};
});

const { tryRunFastChatTui } = await import("./fast-boot.js");
const { CHAT_APP_PARTS } = await import("./load-app.js");

it("does not load what reports a crash on its own: letters that are typed while the chat loads are shown between its parts", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "omega-fb-sender-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const env = {
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    PATH: process.env["PATH"],
    TERM: "xterm-256color",
  };
  void tryRunFastChatTui(["--workspace", home], {
    env,
    stdinIsTty: true,
    markOwnsProcess: () => {},
    startUpdateNotice: () => {},
  });
  await vi.waitFor(() => expect(seen.screen).toBeDefined());
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(seen.isSenderThere).toBe(false);
});

it("loads it right after the core, so that a crash of the start is reported", () => {
  const files = CHAT_APP_PARTS.map(([file]) => file);
  const core = files.map((file) => file.includes("/app-parts/core")).lastIndexOf(true);
  expect(files.indexOf("telemetry/index.ts")).toBe(core + 1);
});
