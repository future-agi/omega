import { describe, expect, it } from "vitest";
import type { JsonObject } from "@omega/core";
import { COMPUTER_MAX_TYPE_CHARS, parseComputerAction } from "./actions.js";
import type { CommandOptions, CommandResult, CommandRunner } from "./command-runner.js";
import { ComputerUseController } from "./controller.js";
import { DockerDesktop } from "./docker-desktop.js";
import { createComputerUseTools } from "./tools.js";

const ok: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
const expired: CommandResult = { ...ok, code: null, timedOut: true };
function driver(reply: (argv: readonly string[], options: CommandOptions) => Promise<CommandResult> | CommandResult = () => ok) {
  const calls: { argv: readonly string[]; timeoutMs: number }[] = [];
  const runner: CommandRunner = async (argv, options) => {
    calls.push({ argv, timeoutMs: options.timeoutMs });
    return reply(argv, options);
  };
  return { runner, calls };
}

function typingDuration(argv: readonly string[]): number {
  return Number(argv[argv.indexOf("--delay") + 1]) * argv.at(-1)!.length;
}

describe("DockerDesktop typing deadline", () => {
  it("accommodates the advertised maximum at the emitted character delay plus startup overhead", async () => {
    const { runner, calls } = driver((argv, options) =>
      argv.includes("type") && options.timeoutMs < typingDuration(argv) + 1_000 ? expired : ok);
    const desktop = new DockerDesktop({ runner, name: "typing-deadline" });
    const tool = createComputerUseTools(new ComputerUseController({ desktop })).find(tool => tool.name === "computer_type")!;
    expect((tool.inputSchema.properties as JsonObject).text).toMatchObject({ maxLength: COMPUTER_MAX_TYPE_CHARS });
    const action = parseComputerAction({ type: "type", text: "a".repeat(COMPUTER_MAX_TYPE_CHARS) }, desktop.screen);
    if (action.type !== "type") throw new Error("expected a typing action");
    await desktop.start();
    await expect(desktop.perform(action)).resolves.toBeUndefined();
    const call = calls.find(call => call.argv.includes("type"))!;
    expect(call.argv.at(-1)).toBe(action.text);
    expect(call.timeoutMs).toBeGreaterThanOrEqual(typingDuration(call.argv) + 5_000);
    expect(calls.filter(call => call.argv.includes("type"))).toHaveLength(1);
    expect(calls.some(call => call.argv[1] === "rm")).toBe(false);
  });

  it("keeps short actions at the ordinary default deadline", async () => {
    const { runner, calls } = driver();
    const desktop = new DockerDesktop({ runner });
    await desktop.start();
    await desktop.perform({ type: "type", text: "hi" });
    await desktop.perform({ type: "key", keys: "Return" });
    expect(calls.slice(-2).map(call => call.timeoutMs)).toEqual([20_000, 20_000]);
  });

  it("preserves an explicit deadline, stops the container, and never automatically replays partial typing", async () => {
    const { runner, calls } = driver(argv => argv.includes("type") ? expired : ok);
    const desktop = new DockerDesktop({ runner, name: "typing-deadline", commandTimeoutMs: 1234 });
    await desktop.start();
    await expect(desktop.perform({ type: "type", text: "a".repeat(COMPUTER_MAX_TYPE_CHARS) })).rejects.toThrow(/timed out/);
    expect(calls.find(call => call.argv.includes("type"))?.timeoutMs).toBe(1234);
    expect(calls.at(-1)?.argv).toEqual(["docker", "rm", "--force", "typing-deadline"]);
    expect(desktop.isRunning()).toBe(false);
    await expect(desktop.perform({ type: "key", keys: "Return" })).rejects.toThrow();
    await expect(desktop.start()).rejects.toThrow(/timeout|timed out/i);
    expect(calls.filter(call => call.argv.includes("type"))).toHaveLength(1);
    await desktop.stop(); // Explicit acknowledgement, after confirmed removal, enables a fresh start.
    await desktop.start();
    expect(desktop.isRunning()).toBe(true);
  });

  it("blocks conflicting actions and restart while timeout cleanup is pending", async () => {
    let finish!: (result: CommandResult) => void;
    let entered!: () => void;
    const cleanup = new Promise<CommandResult>(resolve => { finish = resolve; });
    const cleanupStarted = new Promise<void>(resolve => { entered = resolve; });
    const { runner, calls } = driver(argv => {
      if (argv.includes("type")) return expired;
      if (argv[1] === "rm") { entered(); return cleanup; }
      return ok;
    });
    const desktop = new DockerDesktop({ runner });
    await desktop.start();
    const outcome = desktop.perform({ type: "type", text: "note" }).then(() => undefined, error => error);
    // Do not hang the RED case if the implementation never requests container cleanup.
    await Promise.race([cleanupStarted, outcome]);
    expect(calls.some(call => call.argv[1] === "rm")).toBe(true);
    await expect(desktop.start()).rejects.toThrow(/timeout|timed out/i);
    await expect(desktop.screenshot()).rejects.toThrow();
    await expect(desktop.perform({ type: "key", keys: "Return" })).rejects.toThrow();
    finish(ok);
    expect(String(await outcome)).toMatch(/timed out/);
  });

  it.each(["exit", "timeout", "throw"])("stays blocked when cleanup cannot confirm termination (%s)", async mode => {
    let failCleanup = true;
    const { runner, calls } = driver(argv => {
      if (argv.includes("type")) return expired;
      if (argv[1] === "rm" && failCleanup) {
        if (mode === "throw") throw new Error("daemon unavailable");
        return mode === "timeout" ? expired : { ...ok, code: 1 };
      }
      return ok;
    });
    const desktop = new DockerDesktop({ runner });
    await desktop.start();
    await expect(desktop.perform({ type: "type", text: "note" })).rejects.toThrow();
    await expect(desktop.start()).rejects.toThrow(/timeout|timed out/i);
    await expect(desktop.stop()).rejects.toThrow();
    await expect(desktop.perform({ type: "type", text: "note" })).rejects.toThrow();
    expect(calls.filter(call => call.argv.includes("type"))).toHaveLength(1);
    failCleanup = false;
    await desktop.stop();
    await desktop.start();
    expect(desktop.isRunning()).toBe(true);
  });
});
