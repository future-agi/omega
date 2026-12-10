import { describe, expect, it } from "vitest";

import type { CommandResult } from "./command-runner.js";
import { openVncViewer } from "./vnc-tunnel.js";

/** The VNC password reaches x11vnc through a private file written from stdin, never through an argument vector. */
function recordingHost() {
  const calls: { readonly argv: readonly string[]; readonly input: string | undefined }[] = [];
  const host = {
    docker: "docker",
    container: "c",
    async exec(argv: readonly string[], options?: { readonly input?: Uint8Array }): Promise<CommandResult> {
      calls.push({ argv: [...argv], input: options?.input === undefined ? undefined : Buffer.from(options.input).toString("utf8") });
      const stdout = argv.includes("omega-vnc-passwd") ? "/tmp/omega-vnc.Ab12Cd\n" : "";
      return { code: 0, stdout: new TextEncoder().encode(stdout), stderr: "", timedOut: false };
    }
  };
  return { calls, host };
}

describe("the VNC password stays out of every argument vector", () => {
  it("F2P-VNC-NO-ARGV: no argument of any command holds the password", async () => {
    const { calls, host } = recordingHost();
    const endpoint = await openVncViewer(host);
    await endpoint.close();
    for (const call of calls) for (const element of call.argv) expect(element).not.toContain(endpoint.password);
    expect(calls.some((call) => call.argv.includes("-passwd"))).toBe(false);
  });

  it("F2P-VNC-STDIN-FILE: the password goes in on stdin and x11vnc reads it with -passwdfile rm:<file>", async () => {
    const { calls, host } = recordingHost();
    const endpoint = await openVncViewer(host);
    await endpoint.close();
    expect(calls.filter((call) => call.input !== undefined).map((call) => call.input)).toEqual([endpoint.password]);
    const started = calls.find((call) => call.argv.includes("x11vnc"))!.argv;
    expect(started[started.indexOf("-passwdfile") + 1]).toMatch(/^rm:\/tmp\/omega-vnc\.Ab12Cd\/[A-Za-z0-9._-]+$/u);
  });

  it("F2P-VNC-FILE-REMOVED: closing removes the private directory", async () => {
    const { calls, host } = recordingHost();
    const endpoint = await openVncViewer(host);
    const before = calls.length;
    await endpoint.close();
    expect(calls.slice(before).some((call) => call.argv.includes("/tmp/omega-vnc.Ab12Cd"))).toBe(true);
  });
});
