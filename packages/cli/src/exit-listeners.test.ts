import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { chatCommand } from "./chat-command.js";
import { prepareChatTuiLaunch } from "./chat/tui/entry.js";
import { makeRoomForExitListeners } from "./exit-listeners.js";

const before = process.getMaxListeners();
const added: (() => void)[] = [];
afterEach(() => {
  for (const one of added.splice(0)) process.removeListener("exit", one);
  process.setMaxListeners(before);
});

/** What Node says when `count` more things wait for the end of the program. */
async function warnings(count: number): Promise<readonly string[]> {
  const told: string[] = [];
  const hear = (warning: Error): void => void told.push(warning.name);
  process.on("warning", hear);
  for (let i = 0; i < count; i += 1) {
    const one = (): void => undefined;
    added.push(one);
    process.once("exit", one);
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.removeListener("warning", hear);
  return told;
}

it("a chat with much to clear away at its end gets no warning on its screen, a leak still does", async () => {
  process.setMaxListeners(10);
  makeRoomForExitListeners();
  expect(await warnings(20)).toEqual([]);
  expect(await warnings(60)).toEqual(["MaxListenersExceededWarning"]);
});

it("never makes the room smaller", () => {
  for (const most of [0, 200]) {
    process.setMaxListeners(most);
    makeRoomForExitListeners();
    expect(process.getMaxListeners()).toBe(most);
  }
});

it("a chat has it however it is started: by the command, or by the plain start of the full screen", async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-room-"));
  const env = { HOME: workspace, OMEGA_HOME: path.join(workspace, ".omega"), CI: "true" };
  const silent = { write: () => true };
  try {
    process.setMaxListeners(10);
    await chatCommand(["--help"], { workspace, env, stdout: silent, stderr: silent });
    expect(process.getMaxListeners()).toBeGreaterThan(20);
    process.setMaxListeners(10);
    const launch = await prepareChatTuiLaunch(
      ["--demo", "--workspace", workspace],
      { env, workspace },
      { skipOsc11Probe: true },
    );
    launch.disposeRejectionHandler();
    expect(process.getMaxListeners()).toBeGreaterThan(20);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
