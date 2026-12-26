import { describe, expect, it } from "vitest";
import type { MachineDriver, MachineHandle, SandboxProvider, SandboxWorkspace } from "@omega/core";

import { createMachineDesktop } from "./machine-desktop.js";
import type { SandboxComputerDesktop } from "./sandbox-desktop.js";
import { isAppLookup } from "./test-desktop.test-support.js";

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** A PNG-looking frame (signature and header, as long as `isPng` wants) that differs by `tag`. */
function frame(tag: number): Uint8Array {
  return Uint8Array.from([...SIGNATURE, ...new Array<number>(16).fill(tag)]);
}

/** The wrapper's reply for a command that printed `bytes`: base64 body, then `#<byte count> <status>`. */
function wrapped(bytes: Uint8Array, status: number): string {
  return `${Buffer.from(bytes).toString("base64")}\n#${bytes.length} ${status}\n`;
}

/** A machine whose display is up and whose screenshots are the given frames, one per capture, recording every command the desktop runs. */
function machine(options: { frames: Uint8Array[]; scrotFails?: boolean }) {
  const commands: string[][] = [];
  const driver: MachineDriver = {
    kind: "stand-in", isolationClass: "container",
    async provision(request) { return { machineId: request.machineId, providerRef: "ref-1", running: true } satisfies MachineHandle; },
    async probe() { return { running: true, exists: true }; },
    async terminate() { /* nothing to remove */ }
  };
  const workspace = { workspaceId: "w-1", rootDir: "/workspaces/w-1" } as unknown as SandboxWorkspace;
  let captured = -1;
  let last = new Uint8Array();
  const provider = {
    kind: "machine-exec",
    async createWorkspace() { return workspace; },
    async exec(_workspace: unknown, input: { command: string; args?: readonly string[] }) {
      const args = input.args ?? [];
      const reply = (stdout: string, exitCode: number, stderr = "") => ({ exitCode, stdout, stderr, timedOut: false, truncated: false });
      // The wait for the display answers with the geometry; every other command arrives in the desktop executor's wrapper.
      if (args[2] === "omega-desktop-wait") return reply("1280 800\n", 0);
      const [, , , , command, ...rest] = args as string[];
      if (isAppLookup(rest)) return reply(wrapped(new Uint8Array(), 0), 0);
      commands.push([command ?? "", ...rest]);
      const text = [command, ...rest].join(" ");
      if (command === "cat" || (command === "sh" && text.includes("scrot") && text.includes("cat"))) {
        if (command === "sh") { // a capture and the read of its file in one command
          if (options.scrotFails) return reply("", 1, "capture failed");
          captured += 1; last = options.frames[captured]!;
          return reply(wrapped(last, 0), 0);
        }
        return reply(wrapped(last, 0), 0);
      }
      if (command === "scrot") {
        if (options.scrotFails) return reply("", 1, "capture failed");
        captured += 1; last = options.frames[captured]!;
        return reply(wrapped(new Uint8Array(), 0), 0);
      }
      return reply(wrapped(new Uint8Array(), 0), 0);
    },
    async collectArtifacts() { return []; },
    async destroyWorkspace() { /* nothing to remove */ }
  } as unknown as SandboxProvider;
  return { commands, driver, provider };
}

const open = (stand: ReturnType<typeof machine>) => createMachineDesktop({ image: "i", user: "1000:1000", driver: stand.driver, createProvider: () => stand.provider, pollMs: 1 });

describe("a machine desktop's screenshot", () => {
  it("runs one machine command: the capture and the read of the file it wrote travel together", async () => {
    const stand = machine({ frames: [frame(1)] });
    const made = await open(stand);
    const picture = await (made.desktop as SandboxComputerDesktop).screenshot();
    expect(Array.from(picture)).toEqual(Array.from(frame(1)));
    expect(stand.commands).toHaveLength(1);
    await made.close();
  });

  it("returns each capture's own frame: a frame read once is not served again", async () => {
    const stand = machine({ frames: [frame(1), frame(2)] });
    const made = await open(stand);
    const desktop = made.desktop as SandboxComputerDesktop;
    expect(Array.from(await desktop.screenshot())).toEqual(Array.from(frame(1)));
    expect(Array.from(await desktop.screenshot())).toEqual(Array.from(frame(2)));
    expect(stand.commands).toHaveLength(2);
    await made.close();
  });

  it("rejects when the capture fails, with nothing read from an earlier frame", async () => {
    const stand = machine({ frames: [], scrotFails: true });
    const made = await open(stand);
    await expect((made.desktop as SandboxComputerDesktop).screenshot()).rejects.toThrow(/scrot.*capture failed/u);
    expect(stand.commands).toHaveLength(1);
    await made.close();
  });
});
