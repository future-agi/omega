import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHAT_RESTART_ENV,
  restartedChat,
  restartValue,
  writeRestartNote,
} from "../chat/restart-note.js";

const READY = "Omega 1.9.2 is ready. Restart to use it: /restart";
vi.mock("../chat/update-watch.js", () => ({
  createUpdateWatch: () => ({ poll: () => READY, ready: () => "1.9.2" }),
  restartedLine: () => "You are now on Omega 1.9.2",
}));
const maybeShowUpdateNotice = vi.hoisted(() => vi.fn());
vi.mock("../update/update-command.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../update/update-command.js")>()),
  maybeShowUpdateNotice,
}));
const { lineModeUpdates, maybeShowChatUpdateNotice, openChatUpdateWatch, takeLaunchLine } =
  await import("./update-notice.js");

const streams = [process.stdin, process.stdout] as const;
const before = streams.map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-update-notice-"));
  for (const stream of streams)
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  streams.forEach((stream, index) => {
    const was = before[index];
    if (was === undefined) delete (stream as { isTTY?: boolean }).isTTY;
    else Object.defineProperty(stream, "isTTY", was);
  });
});

async function lines(oneShot: boolean): Promise<string> {
  let out = "";
  const say = lineModeUpdates(
    {
      env: { OMEGA_HOME: home },
      stdout: {
        write: (text: string) => {
          out += text;
          return true;
        },
      },
      ...(oneShot ? { oneShot: true } : {}),
    },
    home,
  );
  await say();
  return out;
}

describe("a chat that /restart started", () => {
  it("says so, and starts no second background updater beside the one of its launch", async () => {
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: home };
    await maybeShowChatUpdateNotice([], { env });
    expect(maybeShowUpdateNotice).toHaveBeenCalledTimes(1);
    const name = writeRestartNote(env, { sessionId: "s", fromVersion: "1.9.1" });
    env[CHAT_RESTART_ENV] = restartValue(name, undefined);
    await maybeShowChatUpdateNotice([], { env });
    restartedChat({ [CHAT_RESTART_ENV]: "" }); // the next chat is no restarted one
    expect(maybeShowUpdateNotice).toHaveBeenCalledTimes(1);
    expect(takeLaunchLine()).toContain("You are now on Omega 1.9.2");
  });
});

describe("the update line of a chat in a real terminal", () => {
  it("is said before a prompt, and never at the end of a one-shot run", async () => {
    expect(await lines(false)).toContain(READY);
    expect(await lines(true)).toBe("");
  });

  it.each([{ CI: "true" }, { GITHUB_ACTIONS: "true" }, { OMEGA_NO_UPDATE_CHECK: "1" }])(
    "is not looked for with %o",
    async (extra) => {
      expect(await openChatUpdateWatch(home, { OMEGA_HOME: home })).toBeDefined();
      expect(await openChatUpdateWatch(home, { OMEGA_HOME: home, ...extra })).toBeUndefined();
    },
  );
});
