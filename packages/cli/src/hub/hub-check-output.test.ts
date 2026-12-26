// `omega hub check`: what a red test or run printed stands in the finding as it was printed, line by line, and holds
// nothing that a terminal obeys. The runner is injected, so nothing is started.
import { afterEach, describe, expect, it, vi } from "vitest";

const printed = vi.hoisted(() => ({ test: { code: 0, output: "" }, run: { code: 0, output: "" } }));

vi.mock("./hub-runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./hub-runner.js")>();
  return {
    ...actual,
    spawnCapture: async (args: readonly string[]) => {
      const { code, output } = args.includes("--test") ? printed.test : printed.run;
      return { code, signal: null, timedOut: false, chunks: [], output };
    },
  };
});

import { hubCommand } from "./hub-command.js";
import { captureIo, makeEntry, tempHub } from "./hub-test-support.js";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

async function check(...options: string[]) {
  const hub = tempHub();
  cleanups.push(hub.cleanup);
  makeEntry(hub.hubDir, "red", "skill");
  const { io, text } = captureIo({ env: { OMEGA_HUB_DIR: hub.hubDir } });
  expect(await hubCommand(["check", "red", ...options], io)).toBe(1);
  return text();
}
const TAP = [
  "TAP version 13",
  "not ok 1 - the answer names a city",
  "  ---",
  "  error: |-",
  "    \u001b[31mExpected\u001b[39m values to be strictly equal:",
  "    \u202eParis",
  "  code: 'ERR_ASSERTION'",
  "  ...",
];
const SHOWN = [
  "not ok 1 - the answer names a city",
  "  ---",
  "  error: |-",
  "    Expected values to be strictly equal:",
];

describe("omega hub check, the output of a red entry", () => {
  it("stands on lines of its own in the terminal and in --json", async () => {
    printed.test = { code: 1, output: TAP.join("\n") };
    printed.run = { code: 0, output: "" };
    const text = await check();
    expect(text).toContain(`the keyless test failed:\n${SHOWN.join("\n")}\n`);
    const [entry] = JSON.parse(await check("--json")).entries;
    const red = entry.findings.find((found: { rule: string }) => found.rule === "R14");
    expect(red.message).toContain(`the keyless test failed:\n${SHOWN.join("\n")}\n`);
    for (const said of [text, red.message]) expect(said).not.toMatch(/\\u000a|\u001b|\u202e/);
  });

  it("holds for a keyless run that ends badly too", async () => {
    printed.test = { code: 0, output: "" };
    printed.run = { code: 3, output: "one\n\u001b[2Jtwo\n" };
    expect(await check()).toContain("exited with code 3:\none\ntwo\n");
  });
});
