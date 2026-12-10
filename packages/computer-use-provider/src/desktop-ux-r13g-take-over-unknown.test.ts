import { spawn } from "node:child_process";
import { request } from "node:http";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CommandResult, CommandRunner } from "./command-runner.js";
import type { ComputerViewerEndpoint } from "./desktop.js";
import { DockerDesktop } from "./docker-desktop.js";
import { XDOTOOL_PATH } from "./input-session.js";
import { guardInputWhilePersonInControl } from "./machine-desktop.js";
import * as sandbox from "./sandbox-desktop.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { openBrowserViewer, type BrowserViewer, type ViewerControl } from "./viewer-bridge.js";
import { get, readPage, webSocket } from "./viewer.test-support.js";
import type { VncViewerHost } from "./vnc-tunnel.js";
import { PersonControl } from "./xdotool-input.js";

/**
 * Take over does not hand over a desktop whose input state is unknown. A desktop blocks its input for good once an input command ended
 * without confirmed termination (its exec was lost) or failed after it may have pressed something: a key or button may be down. Given an
 * `inputUnknown` predicate, the promise Take over returns rejects while it is true, so the page's Take over gets a refusal, the bridge goes
 * back to the agent and the page shows its failed-Take-over hint. The Docker desktop and the machine desktop's PersonControl (given the
 * sandbox desktop's flag) pass their own.
 *
 * `openVncViewer` is replaced, keeping the module's other exports, so the test reaches the Docker desktop's `onControl` without a browser or a container.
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
type ControlOptions = ConstructorParameters<typeof PersonControl>[0];

const desktops: { stop(): Promise<void> }[] = [];
const viewers: BrowserViewer[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const viewer of viewers.splice(0)) await viewer.close();
  for (const desktop of desktops.splice(0)) await desktop.stop().catch(() => undefined);
});

describe("PersonControl given inputUnknown", () => {
  it("rejects Take over while the input state is unknown, and a repeated report the same way", async () => {
    const control = new PersonControl({ inputUnknown: () => true } as ControlOptions);
    await expect(control.onControl("you")).rejects.toThrow();
    await expect(control.onControl("you")).rejects.toThrow();
    // The refusal of input still holds while the person is in control; Hand back admits it again.
    expect(control.personInControl).toBe(true);
    expect(control.onControl("agent")).toBeUndefined();
    expect(control.personInControl).toBe(false);
  });

  it("resolves Take over while the input state is known", async () => {
    const control = new PersonControl({ inputUnknown: () => false } as ControlOptions);
    await expect(control.onControl("you")).resolves.toBeUndefined();
  });

  it("reads the predicate once the input Take over stopped has settled, so input that turned unknown as it stopped counts", async () => {
    let unknown = false;
    const control = new PersonControl({ inputUnknown: () => unknown } as ControlOptions);
    const running = control.run(undefined, (signal) => new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => { setTimeout(() => { unknown = true; reject(signal.reason); }, 5); }, { once: true });
    }));
    const taking = control.onControl("you");
    await expect(running).rejects.toMatchObject({ reason: "person_in_control" });
    await expect(taking).rejects.toThrow();
  });
});

describe("a desktop whose input command ended without confirmed termination", () => {
  it("refuses Take over on the Docker desktop", async () => {
    const runner: CommandRunner = async (argv) => {
      const ok: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
      const at = argv.indexOf(XDOTOOL_PATH);
      if (argv[1] === "exec" && at >= 0 && argv[at + 1] === "key") throw new Error("lost docker exec acknowledgement");
      return ok;
    };
    const desktop = new DockerDesktop({ name: "omega-cu-unknown", runner, readyPollMs: 1 });
    desktops.push(desktop);
    await desktop.start();
    captured.hosts.length = 0;
    await desktop.openViewer();
    const host = captured.hosts[0] as ControlHost;
    await expect(desktop.perform({ type: "key", keys: "Return" })).rejects.toThrow();
    const taking = host.onControl?.("you");
    expect(taking).toBeInstanceOf(Promise);
    await expect(taking).rejects.toThrow();
  });

  it("refuses Take over on a sandbox desktop guarded by a PersonControl given its flag", async () => {
    const exec: SandboxExec = async (command, args) => {
      if (command === "xdotool" && args[0] === "getdisplaygeometry") return { exitCode: 0, stdout: new TextEncoder().encode("1280 800\n"), stderr: "" };
      if (command === "xdotool" && args[0] === "key") throw new Error("lost sandbox acknowledgement");
      return { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
    };
    const viewer = async (): Promise<ComputerViewerEndpoint> => ({ protocol: "vnc", host: "127.0.0.1", port: 5900, password: "Abcd2345", url: "http://127.0.0.1:1/v/t", close: async () => undefined });
    const desktop = new SandboxComputerDesktop({ exec, viewer });
    desktops.push(desktop);
    const unknownOf = (sandbox as unknown as { inputUnknownOf?: (desktop: SandboxComputerDesktop) => () => boolean }).inputUnknownOf;
    expect(typeof unknownOf, "sandbox-desktop exports inputUnknownOf").toBe("function");
    const control = new PersonControl({ releases: sandbox.inputReleasesOf(desktop), inputUnknown: unknownOf!(desktop) } as ControlOptions);
    guardInputWhilePersonInControl(desktop, control);
    await desktop.start();
    expect(unknownOf!(desktop)()).toBe(false);
    await expect(desktop.perform({ type: "key", keys: "Return" })).rejects.toThrow();
    expect(unknownOf!(desktop)()).toBe(true);
    await expect(control.onControl("you")).rejects.toThrow();
  });
});

describe("the page's Take over through the bridge while the input state is unknown", () => {
  it("gets a 409 answer, and the bridge goes back to the agent", async () => {
    const control = new PersonControl({ inputUnknown: () => true } as ControlOptions);
    const calls: ViewerControl[] = [];
    const viewer = await openBrowserViewer({
      password: "Abcd2345",
      spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }),
      onControl: (who) => { calls.push(who); return control.onControl(who); }
    });
    viewers.push(viewer);
    const body = (await get(viewer.url)).body;
    const secret = /<meta name="omega-control" content="([^"]+)">/u.exec(body)?.[1];
    expect(secret).toBeDefined();
    const { status, socket } = await webSocket(viewer.port, { origin: `http://127.0.0.1:${viewer.port}`, protocol: `omega.${readPage(body).session}` });
    sockets.push(socket);
    socket.on("error", () => undefined);
    expect(status).toBe(101);
    const answer = await new Promise<number>((resolve, reject) => {
      const outgoing = request({
        host: "127.0.0.1", port: viewer.port, method: "POST", path: "/control", agent: false,
        headers: { host: `127.0.0.1:${viewer.port}`, origin: `http://127.0.0.1:${viewer.port}`, "x-omega-control": secret!, "content-length": "3" }
      }, (incoming) => { incoming.resume(); incoming.on("end", () => resolve(incoming.statusCode ?? 0)); });
      outgoing.on("error", reject);
      outgoing.end("you");
    });
    // The desktop can't be handed over at all while its input is unknown, so the refusal has its own status.
    expect(answer).toBe(409);
    expect(calls).toEqual(["you", "agent"]);
    expect(control.personInControl).toBe(false);
  });
});
