import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatCommandIo } from "../chat/types.js";

vi.mock("../chat/update-watch.js", () => ({
  createUpdateWatch: () => {
    const lines = [(chat?: string) => `a newer Omega, for ${chat}`];
    return { poll: () => lines.shift() };
  },
}));

const streams = [process.stdin, process.stdout].map(
  (stream) => [stream, Object.getOwnPropertyDescriptor(stream, "isTTY")] as const,
);
const terminal = (value: boolean): void => {
  for (const [stream] of streams)
    Object.defineProperty(stream, "isTTY", { value, configurable: true });
};
let home: string;
let notice: typeof import("./update-notice.js");
beforeEach(async () => {
  vi.resetModules();
  notice = await import("./update-notice.js");
  home = mkdtempSync(path.join(os.tmpdir(), "omega-notice-"));
  terminal(true);
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  for (const [stream, was] of streams) {
    if (was === undefined) Reflect.deleteProperty(stream, "isTTY");
    else Object.defineProperty(stream, "isTTY", was);
  }
  vi.restoreAllMocks();
});
const watch = (env: NodeJS.ProcessEnv = {}) =>
  notice.openChatUpdateWatch(home, { OMEGA_HOME: home, ...env });

describe("who is told about updates in an open chat", { timeout: 60_000 }, () => {
  it("a person at a terminal", async () => {
    expect(await watch()).toBeDefined();
  });

  it("nobody in a script or CI, with update checks off, or with telemetry off", async () => {
    expect(await watch({ CI: "true" })).toBeUndefined();
    expect(await watch({ OMEGA_NO_UPDATE_CHECK: "1" })).toBeUndefined();
    terminal(false);
    expect(await watch()).toBeUndefined();
    terminal(true);
    const config = (text: string): void => writeFileSync(path.join(home, "config.json"), text);
    for (const off of ['{"telemetry":false}', '{"features":{"telemetry":false},"telemetry":true}', '{"chat":{"telemetry":false}}']) {
      config(off);
      expect(await watch(), off).toBeUndefined();
      expect(await watch({ OMEGA_AUTO_UPDATE: "1" }), off).toBeDefined(); // the person asks for updates
    }
    config('{"telemetry":false,"autoUpdate":true}');
    expect(await watch()).toBeDefined();
    config('{"features":{"telemetry":true},"telemetry":false}');
    expect(await watch()).toBeDefined();
  });

  /** A chat in line mode: it hands on its own output, which is never the one the launch saw. */
  async function lineMode(launch: ChatCommandIo, args: string[] = [], oneShot = false) {
    // Checked just now, so the launch starts no check.
    writeFileSync(path.join(home, "update-check.json"), JSON.stringify({ lastCheck: Date.now() }));
    const env = { OMEGA_HOME: home };
    await notice.maybeShowChatUpdateNotice(args, { env, ...launch });
    let shown = "";
    const stdout = { write: (text: string) => ((shown += text), true) };
    const say = notice.lineModeUpdates({ env, stdout, oneShot }, home, () => "chat-7");
    await say?.();
    await say?.();
    return shown;
  }

  it("a person in line mode, once, before the prompt", async () => {
    expect(await lineMode({})).toBe("\n  a newer Omega, for chat-7\n");
  });

  it("no one-shot run, no --json, and no chat whose output goes to a program", async () => {
    expect(await lineMode({}, [], true)).toBe("");
    expect(await lineMode({}, ["--json"])).toBe("");
    expect(await lineMode({ stdout: { write: () => true } })).toBe("");
  });
});
