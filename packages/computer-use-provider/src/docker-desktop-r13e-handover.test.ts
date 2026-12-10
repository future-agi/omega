import { afterEach, describe, expect, it, vi } from "vitest";

import type { CommandResult, CommandRunner } from "./command-runner.js";
import type { ComputerViewerEndpoint } from "./desktop.js";
import { DockerDesktop } from "./docker-desktop.js";
import { XDOTOOL_PATH } from "./input-session.js";
import { guardInputWhilePersonInControl } from "./machine-desktop.js";
import * as sandbox from "./sandbox-desktop.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import type { VncViewerHost } from "./vnc-tunnel.js";
import { PersonControl, type InputReleases } from "./xdotool-input.js";

/**
 * Take over does not hand over a desktop with a key that earlier input left pressed. A release that failed twice stays pending in the
 * desktop's input gate; the Docker desktop's Take over, and the machine desktop's (whose PersonControl gets the sandbox desktop's gate
 * releases), retry it once and reject while it stays unconfirmed, so the page keeps the agent state. Once the release goes through, a
 * repeated Take over resolves.
 *
 * `openVncViewer` is replaced, keeping the module's other exports, so the test reaches `onControl` without a browser or a container.
 */
const captured = vi.hoisted(() => ({ hosts: [] as unknown[] }));
vi.mock("./vnc-tunnel.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./vnc-tunnel.js")>();
  return {
    ...actual,
    openVncViewer: vi.fn(async (host: unknown) => {
      captured.hosts.push(host);
      return { protocol: "vnc" as const, host: "127.0.0.1", port: 5900, password: "Abcd2345", url: "http://127.0.0.1:1/v/token", close: async () => undefined };
    })
  };
});

type Who = "you" | "agent";
type ControlHost = VncViewerHost & { readonly onControl?: (who: Who) => Promise<void> | void | undefined };

const desktops: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const desktop of desktops.splice(0)) await desktop.stop().catch(() => undefined);
});

describe("Take over with a release earlier input left pending", () => {
  it("rejects on the Docker desktop while the keyup stays unconfirmed, and resolves once it goes through", async () => {
    let keyupFails = true;
    const runner: CommandRunner = async (argv) => {
      const ok: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
      const at = argv.indexOf(XDOTOOL_PATH);
      if (argv[1] === "exec" && at >= 0 && argv[at + 1] === "keyup" && keyupFails) return { ...ok, code: 1, stderr: "XTest failed" };
      return ok;
    };
    const desktop = new DockerDesktop({ name: "omega-cu-handover", runner, readyPollMs: 1 });
    desktops.push(desktop);
    await desktop.start();
    captured.hosts.length = 0;
    await desktop.openViewer();
    const host = captured.hosts[0] as ControlHost;
    await expect(desktop.perform({ type: "hold_key", key: "shift", duration: 0.01 })).rejects.toThrow(/release is unconfirmed/);

    const taking = host.onControl?.("you");
    expect(taking).toBeInstanceOf(Promise);
    await expect(taking).rejects.toThrow(/not confirmed released/);

    keyupFails = false;
    await expect(host.onControl?.("you")).resolves.toBeUndefined();
  });

  it("rejects on a sandbox desktop guarded by a PersonControl given its gate releases", async () => {
    let keyupFails = true;
    const exec: SandboxExec = async (command, args) => {
      if (command === "xdotool" && args[0] === "getdisplaygeometry") return { exitCode: 0, stdout: new TextEncoder().encode("1280 800\n"), stderr: "" };
      if (command === "xdotool" && args[0] === "keyup" && keyupFails) return { exitCode: 1, stdout: new Uint8Array(), stderr: "XTest failed" };
      return { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
    };
    const viewer = async (): Promise<ComputerViewerEndpoint> => ({ protocol: "vnc", host: "127.0.0.1", port: 5900, password: "Abcd2345", url: "http://127.0.0.1:1/v/t", close: async () => undefined });
    const desktop = new SandboxComputerDesktop({ exec, viewer });
    desktops.push(desktop);
    const releasesOf = (sandbox as unknown as { inputReleasesOf?: (desktop: SandboxComputerDesktop) => InputReleases }).inputReleasesOf;
    expect(typeof releasesOf, "sandbox-desktop exports inputReleasesOf").toBe("function");
    const control = new PersonControl({ releases: releasesOf!(desktop) });
    guardInputWhilePersonInControl(desktop, control);
    await desktop.start();
    await expect(desktop.perform({ type: "hold_key", key: "shift", duration: 0.01 })).rejects.toThrow(/release is unconfirmed/);

    await expect(control.onControl("you")).rejects.toThrow(/not confirmed released/);
    keyupFails = false;
    await expect(control.onControl("you")).resolves.toBeUndefined();
  });
});
