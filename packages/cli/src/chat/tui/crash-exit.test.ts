import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const report = vi.hoisted(() => ({ client: undefined as (() => unknown) | undefined }));
vi.mock("../../telemetry/index.js", async (original) => {
  const real = await original<typeof import("../../telemetry/index.js")>();
  const getTelemetryClient: typeof real.getTelemetryClient = (options) =>
    report.client === undefined
      ? real.getTelemetryClient(options)
      : (report.client() as ReturnType<typeof real.getTelemetryClient>);
  return { ...real, getTelemetryClient };
});

import { registerTuiExitEpilogue } from "./exit-epilogue.js";
import { prepareChatTuiLaunch } from "./entry.js";

/** What the terminal is left with, and the exit code, when the chat had to close because it could not be drawn. */
const scratch = mkdtempSync(path.join(tmpdir(), "omega-crash-exit-"));
const tty = [process.stdout, process.stdin].map(
  (stream) => [stream, Object.getOwnPropertyDescriptor(stream, "isTTY")] as const,
);
afterEach(() => {
  report.client = undefined;
  vi.restoreAllMocks();
  for (const [stream, was] of tty) {
    if (was === undefined) Reflect.deleteProperty(stream, "isTTY");
    else Object.defineProperty(stream, "isTTY", was);
  }
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const RESUME = "session saved — resume: omega chat --continue (or --session s0)\n";

async function closeAfterCrash(
  args: readonly string[],
  onExit: string,
  client?: () => unknown,
  piped = false,
) {
  const root = mkdtempSync(path.join(scratch, "case-"));
  const workspace = path.join(root, "work");
  mkdirSync(workspace);
  const env = {
    HOME: root,
    OMEGA_HOME: path.join(root, ".omega"),
    CI: "true",
    OMEGA_TELEMETRY: "0",
  };
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  Object.defineProperty(process.stdin, "isTTY", { value: !piped, configurable: true });
  const written: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => written.push(String(chunk)) > 0);
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const launch = await prepareChatTuiLaunch(
    ["--demo", ...args, "--workspace", workspace],
    { env, workspace },
    { skipOsc11Probe: true },
  );
  if (client !== undefined) report.client = client;
  const forget = registerTuiExitEpilogue(launch.appProps.controller, () => onExit);
  launch.exitOnCrash("the screen failed", new Error("the screen failed"), false);
  // React takes the crashed chat down in the same moment: its clean-up stops the chat and withdraws the exit text.
  forget();
  launch.appProps.controller.stop();
  await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 5_000 });
  launch.disposeRejectionHandler();
  return { codes: exit.mock.calls.map(([code]) => code), text: written.join("") };
}

describe("a chat that closes because it cannot be drawn", () => {
  it("ends with code 1 and the command that opens it again", async () => {
    const { codes, text } = await closeAfterCrash([], RESUME);
    expect(codes).toEqual([1]);
    expect(text.split(RESUME)).toHaveLength(2);
  });

  it("full screen: says what happened after the screen, and the card on it, are gone", async () => {
    const { codes, text } = await closeAfterCrash(["--fullscreen"], RESUME);
    expect(codes).toEqual([1]);
    expect(text).toContain("The chat is saved.");
    expect(text.indexOf("run the resume command below")).toBeGreaterThan(-1);
    expect(text.indexOf(RESUME)).toBeGreaterThan(text.indexOf("run the resume command below"));
  });

  it("full screen, nothing saved yet: names the way to start again and claims no saved chat", async () => {
    const { text } = await closeAfterCrash(["--fullscreen"], "");
    expect(text).toContain("start omega again");
    expect(text).not.toContain("saved");
  });

  it.each([
    [
      "cannot be made",
      () => {
        throw new Error("no client");
      },
    ],
    [
      "fails",
      () => ({
        captureCrash: () => {
          throw new Error("no event");
        },
        flushDetached: async () => true,
      }),
    ],
    ["never ends", () => ({ captureCrash: () => {}, flushDetached: () => new Promise(() => {}) })],
  ])("closes the same way when the crash report %s", async (_name, client) => {
    const { codes, text } = await closeAfterCrash([], RESUME, client);
    expect(codes).toEqual([1]);
    expect(text).toContain(RESUME);
  });

  it("leaves the exit code of a chat fed by a pipe as it was", async () => {
    const { codes } = await closeAfterCrash([], "", undefined, true);
    expect(codes).toEqual([0]);
  });
});
