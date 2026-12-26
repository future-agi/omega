import { afterEach, expect, it } from "vitest";
import { installCrashHook } from "./crash-hook.js";

const before = process.listeners("uncaughtExceptionMonitor");
const own = () =>
  process.listeners("uncaughtExceptionMonitor").filter((each) => !before.includes(each));
afterEach(() => {
  for (const listener of own()) process.removeListener("uncaughtExceptionMonitor", listener);
});

it("reports the error that ended the process, not the ones that follow while it closes", () => {
  const sent: unknown[] = [];
  const client = {
    captureCrash: (_event: string, error: unknown) => sent.push(error),
    flushDetached: async () => true,
  };
  installCrashHook({
    start: "command",
    version: "0.0.0",
    subcommand: "chat",
    surface: "cli",
    sender: () => ({ getTelemetryClient: () => client }),
  } as unknown as Parameters<typeof installCrashHook>[0]);
  const [first, second] = [new Error("first"), new Error("second")];
  for (const error of [first, second]) {
    for (const listener of own()) listener(error, "uncaughtException");
  }
  expect(sent).toEqual([first]);
});
