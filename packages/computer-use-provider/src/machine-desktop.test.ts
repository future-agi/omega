import { describe, expect, it } from "vitest";
import type { MachineDriver, MachineHandle, SandboxProvider, SandboxWorkspace } from "@omega/core";

import { lookupArguments } from "./app-start.js";
import { DEFAULT_COMPUTER_USE_APPS } from "./desktop.js";
import { SandboxComputerDesktop } from "./sandbox-desktop.js";
import { createMachineDesktop } from "./machine-desktop.js";

/** Stand-ins for the machine driver, the provider over it and the desktop, recording the order of what the helper does. */
function standIns(options: { readyAfter?: number; startFails?: boolean; probeStdout?: string } = {}) {
  const events: string[] = [];
  const execs: Array<{ command: string; args: readonly string[]; env?: Readonly<Record<string, string>> }> = [];
  let probes = 0;
  const driver: MachineDriver = {
    kind: "stand-in", isolationClass: "container",
    async provision(request) { events.push("provision"); return { machineId: request.machineId, providerRef: "ref-1", running: true } satisfies MachineHandle; },
    async probe() { return { running: true, exists: true }; },
    async terminate() { events.push("terminate"); }
  };
  const workspace = { workspaceId: "w-1", rootDir: "/workspaces/w-1" } as unknown as SandboxWorkspace;
  const provider = {
    kind: "machine-exec",
    async createWorkspace() { events.push("createWorkspace"); return workspace; },
    async exec(_workspace: unknown, input: { command: string; args?: readonly string[]; env?: Readonly<Record<string, string>> }) {
      probes += 1; events.push("probe"); execs.push({ command: input.command, args: input.args ?? [], ...(input.env === undefined ? {} : { env: input.env }) });
      const ready = probes > (options.readyAfter ?? 0);
      return { exitCode: ready ? 0 : 1, stdout: ready ? options.probeStdout ?? "" : "", stderr: "", timedOut: false, truncated: false };
    },
    async collectArtifacts() { return []; },
    async destroyWorkspace() { events.push("destroyWorkspace"); }
  } as unknown as SandboxProvider;
  const desktop = {
    async start() { events.push("start"); if (options.startFails) throw new Error("display did not start"); },
    async stop() { events.push("stop"); },
    async screenshot() { return new Uint8Array([1]); }
  };
  return { events, execs, driver, provider, desktop };
}

describe("createMachineDesktop", () => {
  it("claims a machine, waits for the display, starts the desktop and releases everything on close", async () => {
    const { events, driver, provider, desktop } = standIns({ readyAfter: 2 });
    const made = await createMachineDesktop({ image: "omega-computer-use:local", user: "1000:1000", driver, createProvider: () => provider, createDesktop: () => desktop as never, pollMs: 1 });
    expect(made.desktop).toBe(desktop);
    expect(events.filter((name) => name === "probe")).toHaveLength(3);
    expect(events.indexOf("start")).toBeGreaterThan(events.lastIndexOf("probe"));
    await made.close();
    expect(events.slice(events.indexOf("start") + 1)).toEqual(["stop", "destroyWorkspace", "terminate"]);
    await made.close();
    expect(events.filter((name) => name === "terminate")).toHaveLength(1);
  });

  it("releases the machine when the desktop does not start", async () => {
    const { events, driver, provider, desktop } = standIns({ startFails: true });
    await expect(createMachineDesktop({ image: "i", user: "1000:1000", driver, createProvider: () => provider, createDesktop: () => desktop as never, pollMs: 1 })).rejects.toMatchObject({ reason: "desktop_start_failed", cause: { message: "display did not start" } });
    expect(events.slice(-2)).toEqual(["destroyWorkspace", "terminate"]);
  });

  it("releases the machine when the display never becomes ready", async () => {
    const { events, driver, provider, desktop } = standIns({ readyAfter: 1000 });
    await expect(createMachineDesktop({ image: "i", user: "1000:1000", driver, createProvider: () => provider, createDesktop: () => desktop as never, pollMs: 1, readyAttempts: 3 })).rejects.toThrow(/display/u);
    expect(events).not.toContain("start");
    expect(events.slice(-2)).toEqual(["destroyWorkspace", "terminate"]);
  });

  it.each(["root", "0", "0:0", "0:1000", ""])("refuses user %j before any machine exists", async (user) => {
    const { events, driver, provider, desktop } = standIns();
    await expect(createMachineDesktop({ image: "i", user, driver, createProvider: () => provider, createDesktop: () => desktop as never })).rejects.toThrow(/non-root/u);
    expect(events).toEqual([]);
  });

  it("waits for the display inside the machine: a look that finds nothing is followed by the next look at once, with no host-side sleep", async () => {
    // Each look blocks in the machine for up to pollMs and exits non-zero when the display is still absent, so the
    // host has nothing to wait for between looks. A 400 ms host-side sleep between two looks would show here.
    const { driver, provider, desktop, execs } = standIns({ readyAfter: 1 });
    const started = performance.now();
    const made = await createMachineDesktop({ image: "i", user: "1000:1000", driver, createProvider: () => provider, createDesktop: () => desktop as never, pollMs: 400 });
    expect(performance.now() - started).toBeLessThan(300);
    expect(execs).toHaveLength(2);
    // The wait is one command whose script names the ready file and the bound it waits for, in milliseconds.
    expect(execs[0]!.args.join(" ")).toContain("/tmp/omega-desktop-ready");
    expect(execs[0]!.args).toContain("400");
    await made.close();
  });

  it("hands the desktop the display geometry the wait already read, so starting it runs no second command", async () => {
    const { driver, provider, execs } = standIns({ probeStdout: "1280 800\n" });
    let seen: { exitCode: number; stdout: string } | undefined;
    const made = await createMachineDesktop({
      image: "i", user: "1000:1000", driver, createProvider: () => provider, pollMs: 1,
      createDesktop: (exec) => ({
        async start() {
          // What the desktop's own start asks the machine for first.
          const result = await exec("xdotool", ["getdisplaygeometry"], { env: { DISPLAY: ":99" }, timeoutMs: 20_000 });
          seen = { exitCode: result.exitCode, stdout: new TextDecoder().decode(result.stdout) };
        },
        async stop() { /* nothing to stop */ }
      })
    });
    expect(seen).toEqual({ exitCode: 0, stdout: "1280 800\n" });
    expect(execs).toHaveLength(1);
    await made.close();
  });

  it("answers the first look for the default apps' programs from the same wait, and asks the machine again after it", async () => {
    const found = "#omega-program yes\n#omega-program no\n#omega-program yes\n#omega-program no\n";
    const { driver, provider, execs } = standIns({ probeStdout: `1280 800\n${found}` });
    const made = await createMachineDesktop({ image: "i", user: "1000:1000", driver, createProvider: () => provider, pollMs: 1 });
    expect(execs).toHaveLength(1);
    expect(made.desktop.openableApps).toEqual(["terminal", "calculator"]);
    await made.desktop.perform({ type: "open_app", app: "editor" }).catch(() => undefined);
    expect(execs.length).toBeGreaterThan(1);
    await made.close();
  });

  it("answers that look once: the next one reaches the machine", async () => {
    const { driver, provider, execs } = standIns({ probeStdout: "1280 800\n#omega-program yes\n" });
    const programs = Object.values(DEFAULT_COMPUTER_USE_APPS).map((argv) => argv[0]!);
    const reached: number[] = [];
    const made = await createMachineDesktop({
      image: "i", user: "1000:1000", driver, createProvider: () => provider, pollMs: 1,
      createDesktop: (exec) => ({
        async start() {
          for (let look = 0; look < 2; look += 1) {
            // This stand-in's machine does not answer in the form the executor reads, so the look that reaches it fails.
            await exec("sh", lookupArguments(programs), { env: { DISPLAY: ":99" }, timeoutMs: 20_000 }).catch(() => undefined);
            reached.push(execs.length);
          }
        },
        async stop() { /* nothing to stop */ }
      })
    });
    expect(reached).toEqual([1, 2]);
    await made.close();
  });

  it("looks a caller's own apps up in the machine", async () => {
    const { driver, provider, execs } = standIns({ probeStdout: "1280 800\n#omega-program yes\n#omega-program yes\n#omega-program yes\n#omega-program yes\n" });
    const made = await createMachineDesktop({
      image: "i", user: "1000:1000", driver, createProvider: () => provider, pollMs: 1,
      createDesktop: (exec) => new SandboxComputerDesktop({ exec, apps: { notes: ["gedit"] } })
    });
    expect(execs).toHaveLength(2);
    expect(execs[1]!.args.at(-1)).toBe("gedit");
    await made.close();
  });
});
