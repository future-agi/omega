import { afterEach, describe, expect, it, vi } from "vitest";

import type { CommandResult, CommandRunner } from "./command-runner.js";
import { DockerDesktop } from "./docker-desktop.js";
import { XDOTOOL_PATH, type InputSessionHandlers, type InputSessionProcess, type InputSessionSpawner } from "./input-session.js";

/**
 * A move or click to the point the pointer is already at, on the Docker desktop. `xdotool mousemove --sync X Y` waits for the pointer
 * to move, so to the current point it waits out xdotool's own sync timeout (about 15 s). The desktop tells the input which point the
 * pointer is at, and the move to that point goes without `--sync`; a move elsewhere keeps it. The input session answers no stdout, so
 * the pointer is read by a `docker exec` only when the desktop does not know where it is: the point is unknown at each start, so the
 * first pointer action reads it once; each confirmed pointer command leaves it at that command's last point; a failed pointer command and
 * a viewer's open or close make it unknown again; and while a viewer is open the person may move it, so it is read before each pointer
 * action. A failed read keeps `--sync` and blocks nothing.
 *
 * `openVncViewer` is replaced, keeping the module's other exports, so a viewer opens without a container.
 */
vi.mock("./vnc-tunnel.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./vnc-tunnel.js")>();
  return {
    ...actual,
    openVncViewer: vi.fn(async () => ({ protocol: "vnc" as const, host: "127.0.0.1", port: 5900, password: "Abcd2345", url: "http://127.0.0.1:1/v/token", close: async () => undefined }))
  };
});

interface Fake {
  /** Where the fake display's pointer is; a `mousemove` puts it at the move's point. */
  pointer: { x: number; y: number };
  /** Every xdotool input command sent by `docker exec`, in order (pointer reads excluded). */
  readonly inputs: string[][];
  /** How many times the pointer was read by `docker exec`. */
  reads: number;
  /** When set, a pointer read exits with this code. */
  readFails?: number;
  /** When set, the next `mousemove` command exits 1 without moving the pointer. */
  failMove?: boolean;
  /** When set, the next `mousemove` command answers only once this promise resolves (it moves the pointer then). */
  holdMove?: Promise<void>;
}

/** Moves the fake pointer as each `mousemove` in an xdotool command chain would. */
function follow(fake: Fake, args: readonly string[]): void {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] !== "mousemove") continue;
    const at = args[i + 1] === "--sync" ? i + 2 : i + 1;
    fake.pointer = { x: Number(args[at]), y: Number(args[at + 1]) };
  }
}

function fakeDocker(): { runner: CommandRunner; fake: Fake } {
  const fake: Fake = { pointer: { x: 640, y: 400 }, inputs: [], reads: 0 };
  const runner: CommandRunner = async (argv) => {
    const ok: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
    const at = argv.indexOf(XDOTOOL_PATH);
    if (argv[1] !== "exec" || at < 0) return ok;
    const args = argv.slice(at + 1);
    if (args[0] === "getmouselocation") {
      fake.reads += 1;
      if (fake.readFails !== undefined) return { ...ok, code: fake.readFails, stderr: "XGetInputFocus failed" };
      return { ...ok, stdout: new TextEncoder().encode(`X=${fake.pointer.x}\nY=${fake.pointer.y}\nSCREEN=0\nWINDOW=1\n`) };
    }
    if (args[0] === "getactivewindow" || args[0] === "search") return ok;
    fake.inputs.push([...args]);
    if (args[0] === "mousemove" && fake.holdMove !== undefined) {
      const held = fake.holdMove;
      fake.holdMove = undefined;
      await held;
    }
    if (args[0] === "mousemove" && fake.failMove === true) {
      fake.failMove = false;
      return { ...ok, code: 1, stderr: "XGetInputFocus failed" };
    }
    follow(fake, args);
    return ok;
  };
  return { runner, fake };
}

/** A stand-in input session that answers every command with exit 0 (and, as the real one, no stdout) and moves the fake pointer. */
function standIn(fake: Fake): { spawner: InputSessionSpawner; ran: string[][] } {
  const ran: string[][] = [];
  const spawner: InputSessionSpawner = (_argv, handlers: InputSessionHandlers) => {
    queueMicrotask(() => handlers.onLine("READY"));
    const process: InputSessionProcess = {
      write(text) {
        const [seq, ...enc] = text.trimEnd().split(" ");
        const args = enc.map((part) => Buffer.from(part.slice(1), "hex").toString("utf8"));
        ran.push(args);
        follow(fake, args);
        queueMicrotask(() => handlers.onLine(`A ${seq} 0 =`));
      },
      kill() { /* nothing runs */ }
    };
    return process;
  };
  return { spawner, ran };
}

const desktops: DockerDesktop[] = [];
afterEach(async () => {
  for (const desktop of desktops.splice(0)) await desktop.stop().catch(() => undefined);
});

async function started(options: { session?: boolean } = {}) {
  const { runner, fake } = fakeDocker();
  const session = options.session === true ? standIn(fake) : undefined;
  const desktop = new DockerDesktop({ name: "omega-cu-same-point", runner, readyPollMs: 1, ...(session === undefined ? {} : { inputSession: session.spawner }) });
  desktops.push(desktop);
  await desktop.start();
  return { desktop, fake, ran: session?.ran ?? [] };
}

const unconfirmed = (desktop: DockerDesktop) => (desktop as unknown as { unconfirmedInput: boolean }).unconfirmedInput;

describe("the Docker desktop's move to where the pointer already is", () => {
  it("reads the pointer once at the first pointer action and sends the first move to the screen's centre, where this container's pointer is, without --sync", async () => {
    const { desktop, fake } = await started();
    await desktop.perform({ type: "move", x: 640, y: 400 });
    expect(fake.inputs).toEqual([["mousemove", "640", "400"]]);
    expect(fake.reads).toBe(1); // the one boot read: the point is unknown at boot
  });

  it("keeps --sync for a move to another point", async () => {
    const { desktop, fake } = await started();
    await desktop.perform({ type: "move", x: 100, y: 200 });
    expect(fake.inputs).toEqual([["mousemove", "--sync", "100", "200"]]);
  });

  it("sends a second move to the same point and a click at the point the move reached without --sync", async () => {
    const { desktop, fake } = await started();
    await desktop.perform({ type: "move", x: 300, y: 300 });
    await desktop.perform({ type: "move", x: 300, y: 300 });
    await desktop.perform({ type: "click", x: 300, y: 300, button: "left", clicks: 1 });
    await desktop.perform({ type: "scroll", x: 300, y: 300, direction: "down", amount: 1 });
    await desktop.perform({ type: "move", x: 310, y: 300 });
    expect(fake.inputs).toEqual([
      ["mousemove", "--sync", "300", "300"],
      ["mousemove", "300", "300"],
      ["mousemove", "300", "300", "click", "--repeat", "1", "--delay", "80", "1"],
      ["mousemove", "300", "300", "click", "--repeat", "1", "--delay", "40", "5"],
      ["mousemove", "--sync", "310", "300"]
    ]);
  });

  it("knows where a drag left the pointer: a click at its end goes without --sync", async () => {
    const { desktop, fake } = await started();
    await desktop.perform({ type: "drag", from: { x: 10, y: 10 }, to: { x: 50, y: 60 }, button: "left" });
    await desktop.perform({ type: "click", x: 50, y: 60, button: "left", clicks: 1 });
    expect(fake.inputs.at(-1)).toEqual(["mousemove", "50", "60", "click", "--repeat", "1", "--delay", "80", "1"]);
  });

  it("goes through the input session with no docker exec but the one boot read while it knows where the pointer is", async () => {
    const { desktop, fake, ran } = await started({ session: true });
    await desktop.perform({ type: "move", x: 640, y: 400 });
    await desktop.perform({ type: "move", x: 20, y: 30 });
    await desktop.perform({ type: "click", x: 20, y: 30, button: "left", clicks: 1 });
    expect(ran).toEqual([
      ["mousemove", "640", "400"],
      ["mousemove", "--sync", "20", "30"],
      ["mousemove", "20", "30", "click", "--repeat", "1", "--delay", "80", "1"]
    ]);
    expect(fake.reads).toBe(1); // only the one boot read: the point is unknown at boot, then known
    expect(fake.inputs).toEqual([]);
  });

  it("reads the pointer by docker exec before each pointer action while a viewer is open, since the person may have moved it", async () => {
    const { desktop, fake, ran } = await started({ session: true });
    await desktop.perform({ type: "move", x: 100, y: 100 });
    await desktop.openViewer();
    fake.pointer = { x: 70, y: 80 }; // the person moved it in the viewer
    await desktop.perform({ type: "move", x: 70, y: 80 });
    fake.pointer = { x: 90, y: 90 };
    await desktop.perform({ type: "move", x: 70, y: 80 });
    expect(ran).toEqual([
      ["mousemove", "--sync", "100", "100"],
      ["mousemove", "70", "80"],
      ["mousemove", "--sync", "70", "80"]
    ]);
    expect(fake.reads).toBe(3); // the one boot read, then one per pointer action while the viewer is open
  });

  it("reads the pointer again after a viewer closed, since the person may have moved it while it was open", async () => {
    const { desktop, fake } = await started();
    await desktop.perform({ type: "move", x: 100, y: 100 });
    const viewer = await desktop.openViewer();
    fake.pointer = { x: 70, y: 80 };
    await viewer.close();
    await desktop.perform({ type: "move", x: 70, y: 80 });
    expect(fake.inputs.at(-1)).toEqual(["mousemove", "70", "80"]);
  });

  it("reads the pointer after a pointer command failed, since the desktop no longer knows where it is", async () => {
    const { desktop, fake } = await started();
    fake.failMove = true;
    await expect(desktop.perform({ type: "move", x: 100, y: 100 })).rejects.toThrow(/failed \(exit 1\)/);
    fake.pointer = { x: 640, y: 400 };
    await desktop.perform({ type: "move", x: 640, y: 400 });
    expect(fake.inputs.at(-1)).toEqual(["mousemove", "640", "400"]);
    expect(fake.reads).toBe(2); // the one boot read, then one after the failed move
  });

  it("leaves the point unknown when a move in flight as the viewer closes confirms after the close, so the next move there reads it", async () => {
    const { desktop, fake } = await started();
    await desktop.perform({ type: "move", x: 100, y: 100 });
    const viewer = await desktop.openViewer();
    let release: () => void = () => undefined;
    fake.holdMove = new Promise<void>((resolve) => { release = resolve; });
    const moving = desktop.perform({ type: "move", x: 70, y: 80 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const closing = viewer.close();
    release();
    await moving;
    await closing;
    const reads = fake.reads;
    fake.pointer = { x: 10, y: 10 }; // the person moved it before the viewer closed
    await desktop.perform({ type: "move", x: 70, y: 80 });
    expect(fake.reads).toBe(reads + 1);
    expect(fake.inputs.at(-1)).toEqual(["mousemove", "--sync", "70", "80"]);
  });

  it("keeps --sync when the pointer read fails, without blocking input", async () => {
    const { desktop, fake } = await started();
    await desktop.openViewer();
    fake.readFails = 1;
    await desktop.perform({ type: "move", x: 640, y: 400 });
    expect(fake.inputs).toEqual([["mousemove", "--sync", "640", "400"]]);
    expect(unconfirmed(desktop)).toBe(false);
    await desktop.perform({ type: "key", keys: "Return" });
    expect(fake.inputs.at(-1)?.[0]).toBe("key");
    expect(unconfirmed(desktop)).toBe(false);
  });
});
