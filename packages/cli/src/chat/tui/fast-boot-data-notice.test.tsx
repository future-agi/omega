import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

const seen = vi.hoisted(() => ({ order: [] as string[] }));
vi.mock("ink", async (original) => ({
  ...(await original<typeof import("ink")>()),
  render: () => {
    seen.order.push("first picture");
    return { waitUntilExit: async () => {}, unmount: () => {}, clear: () => {} };
  },
}));
vi.mock("../../telemetry/config.js", async (original) => {
  seen.order.push("settings of usage data");
  return await original<typeof import("../../telemetry/config.js")>();
});
vi.mock("@omega/core", async (original) => {
  seen.order.push("@omega/core");
  return await original<typeof import("@omega/core")>();
});

const { tryRunFastChatTui } = await import("./fast-boot.js");

it("draws the first picture before anything about usage data is loaded, in a home that has not been told: the chat itself says it", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "omega-fb-data-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(path.join(home, ".omega"));
  const env = {
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    PATH: process.env["PATH"],
    TERM: "xterm-256color",
    OMEGA_POSTHOG_KEY: "test-fixture-public-project-key",
    OMEGA_POSTHOG_HOST: "http://127.0.0.1:9",
  };
  expect(
    await tryRunFastChatTui(["--workspace", home], {
      env,
      stdinIsTty: true,
      markOwnsProcess: () => {},
      startUpdateNotice: () => {},
    }),
  ).toBe(true);
  expect(seen.order[0]).toBe("first picture");
});
