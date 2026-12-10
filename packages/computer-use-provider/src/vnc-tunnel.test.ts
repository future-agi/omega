import { describe, expect, it } from "vitest";

import type { CommandResult } from "./command-runner.js";
import { openVncViewer, VNC_TRACKING_ARGUMENTS } from "./vnc-tunnel.js";

function host(trackingArguments?: readonly string[]) {
  const commands: (readonly string[])[] = [];
  const result: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
  const stored: CommandResult = { ...result, stdout: new TextEncoder().encode("/tmp/omega-vnc.Zz9\n") };
  return {
    commands,
    host: { docker: "docker", container: "c", exec: async (argv: readonly string[]) => { commands.push(argv); return argv.includes("omega-vnc-passwd") ? stored : result; }, ...(trackingArguments !== undefined ? { trackingArguments } : {}) }
  };
}

const started = (commands: readonly (readonly string[])[]) => commands.find((argv) => argv.includes("x11vnc"));

describe("the x11vnc change-tracking arguments", () => {
  it("track changes with XDamage by default", async () => {
    expect(VNC_TRACKING_ARGUMENTS).toEqual([]);
    const { commands, host: vnc } = host();
    const endpoint = await openVncViewer(vnc);
    await endpoint.close();
    expect(started(commands)).not.toContain("-noxdamage");
  });

  it("accept -noxdamage, -wait <n> and -defer <n>", async () => {
    const { commands, host: vnc } = host(["-noxdamage", "-wait", "10", "-defer", "10"]);
    const endpoint = await openVncViewer(vnc);
    await endpoint.close();
    expect(started(commands)).toEqual(expect.arrayContaining(["-noxdamage", "-wait", "10", "-defer", "10"]));
  });

  it.each([
    [["-rfbauth", "/etc/shadow"]],
    [["-passwdfile", "x"]],
    [["-wait", "10; id"]],
    [["-wait"]],
    [["-defer", "-1"]],
    [["-localhost", "-listen", "0.0.0.0"]],
    [["-gui"]],
    [["-wait", "99999999"]]
  ])("refuse %j before running anything", async (args) => {
    const { commands, host: vnc } = host(args);
    await expect(openVncViewer(vnc)).rejects.toThrow(/not allowed|must be/);
    expect(commands).toHaveLength(0);
  });
});
