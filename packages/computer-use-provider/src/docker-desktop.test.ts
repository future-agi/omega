import { describe, expect, it } from "vitest";

import type { CommandOptions, CommandResult, CommandRunner } from "./command-runner.js";
import { DockerDesktop, dockerRunArguments } from "./docker-desktop.js";
import { COMPUTER_WRITE_FILE_SCRIPT, writeFileArguments } from "./file-transfer.js";
import { OPEN_APP_SCRIPT } from "./app-start.js";
import { writtenTag } from "./test-desktop.test-support.js";

/** A 2x1 PNG: signature, then an IHDR chunk whose width and height the record reads. */
const TINY_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2, 0, 0, 0, 1, 8, 2, 0, 0, 0
]);

function fakeRunner(reply: (argv: readonly string[], options: CommandOptions) => Partial<CommandResult> = () => ({})) {
  const calls: { argv: readonly string[]; input?: string }[] = [];
  const runner: CommandRunner = async (argv, options) => {
    calls.push({ argv, ...(options.input !== undefined ? { input: Buffer.from(options.input).toString("utf8") } : {}) });
    return { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false, ...reply(argv, options) };
  };
  return { runner, calls };
}

describe("dockerRunArguments", () => {
  it("starts the desktop with no network, no capabilities, a read-only root and a non-root user", () => {
    const argv = dockerRunArguments({ name: "omega-cu-test", image: "omega-computer-use:local", screen: { width: 1024, height: 768 } });
    expect(argv.slice(0, 4)).toEqual(["run", "--detach", "--pull", "never"]);
    expect(argv).toEqual(expect.arrayContaining([
      "--name", "omega-cu-test", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--read-only", "--user", "1000:1000", "--memory", "768m", "--cpus", "1", "--pids-limit", "256",
      "--label", "omega.sandbox=1", "--label", "omega.computer-use=1", "--env", "SCREEN_GEOMETRY=1024x768x24"
    ]));
    expect(argv.at(-1)).toBe("omega-computer-use:local");
    expect(argv.join(" ")).not.toContain("--publish");
  });

  it("refuses a screen size the display cannot hold", () => {
    expect(() => dockerRunArguments({ name: "n", image: "i", screen: { width: 100, height: 768 } })).toThrow("width must be from 320 to 3840");
  });
});

describe("DockerDesktop", () => {
  it("waits for the ready file, then drives input through docker exec", async () => {
    let probes = 0;
    const { runner, calls } = fakeRunner((argv) => {
      if (argv.includes("test")) {
        probes += 1;
        return { code: probes < 3 ? 1 : 0 };
      }
      return {};
    });
    const desktop = new DockerDesktop({ name: "omega-cu-test", runner, readyPollMs: 1 });
    await desktop.start();
    expect(desktop.isRunning()).toBe(true);
    expect(probes).toBe(3);
    await desktop.perform({ type: "click", x: 10, y: 20, button: "left", clicks: 1 });
    await desktop.perform({ type: "type", text: "hi" });
    expect(calls.at(-2)?.argv).toEqual(["docker", "exec", "omega-cu-test", "/usr/bin/xdotool", "mousemove", "--sync", "10", "20", "click", "--repeat", "1", "--delay", "80", "1"]);
    expect(calls.at(-1)?.argv).toEqual(["docker", "exec", "omega-cu-test", "/usr/bin/xdotool", "type", "--delay", "12", "--", "hi"]);
  });

  it("starts an allow-listed app with its own arguments and refuses any other", async () => {
    const { runner, calls } = fakeRunner();
    const desktop = new DockerDesktop({ name: "d", runner, readyPollMs: 1, apps: { editor: ["xedit", "/home/omega/notes.txt"] } });
    await desktop.start();
    await desktop.perform({ type: "open_app", app: "editor" });
    expect(calls.at(-1)?.argv).toEqual(["docker", "exec", "d", "sh", "-c", OPEN_APP_SCRIPT, "omega-open-app", "3000", "/usr/bin/xdotool", "xedit", "/home/omega/notes.txt"]);
    await expect(desktop.perform({ type: "open_app", app: "terminal" })).rejects.toThrow("'terminal' is not an allowed app; allowed: editor");
    expect(desktop.apps).toEqual(["editor"]);
  });

  it("returns the screenshot PNG and refuses output that is not one", async () => {
    let png = TINY_PNG;
    const { runner } = fakeRunner((argv) => (argv.includes("scrot") ? { stdout: png } : {}));
    const desktop = new DockerDesktop({ name: "d", runner, readyPollMs: 1 });
    await desktop.start();
    expect(await desktop.screenshot()).toEqual(TINY_PNG);
    png = new TextEncoder().encode("not a png at all, just text");
    await expect(desktop.screenshot()).rejects.toThrow("the screenshot was not a PNG");
  });

  it("reads and writes files by absolute path; a write is a fixed script with the path, count and digest as arguments and the content on stdin", async () => {
    const { runner, calls } = fakeRunner((argv) => (argv.includes("cat") ? { stdout: new TextEncoder().encode("saved text") } : argv.includes("--interactive") ? { stderr: writtenTag(new TextEncoder().encode("buy milk")) } : {}));
    const desktop = new DockerDesktop({ name: "d", runner, readyPollMs: 1 });
    await desktop.start();
    expect(await desktop.readFile("/home/omega/note.txt")).toBe("saved text");
    await desktop.writeFile("/home/omega/todo.txt", "buy milk");
    expect(calls.at(-1)).toEqual({
      argv: ["docker", "exec", "--interactive", "d", "sh", "-c", COMPUTER_WRITE_FILE_SCRIPT, "sh", ...writeFileArguments("/home/omega/todo.txt", new TextEncoder().encode("buy milk"))],
      input: "buy milk"
    });
    await expect(desktop.readFile("relative.txt")).rejects.toThrow("desktop paths must be absolute");
    await expect(desktop.readFile("/home/omega/../../etc/passwd")).rejects.toThrow("no '..' segment");
  });

  it("explains a missing image without removing a container it did not create (a3-desktop-01)", async () => {
    const { runner, calls } = fakeRunner((argv) =>
      argv[1] === "run" ? { code: 125, stderr: "Unable to find image 'omega-computer-use:local' locally" } : {}
    );
    const desktop = new DockerDesktop({ name: "d", runner, readyPollMs: 1 });
    await expect(desktop.start()).rejects.toThrow("Build it first: sh docker/computer-use/build.sh omega-computer-use:local");
    expect(calls.filter((call) => call.argv[1] === "rm")).toHaveLength(0);
    expect(desktop.isRunning()).toBe(false);
  });

  it("keeps the first desktop and its files when a second start conflicts on its name (a3-desktop-01)", async () => {
    const containerId = "a".repeat(64);
    let exists = false;
    let saved = "";
    const { runner, calls } = fakeRunner((argv, options) => {
      if (argv[1] === "run") {
        if (exists) return { code: 125, stderr: `Conflict. The container name \"/shared-desktop\" is already in use by container \"${containerId}\".` };
        exists = true;
        return { stdout: new TextEncoder().encode(`${containerId}\n`) };
      }
      if (argv[1] === "rm") {
        exists = false;
        saved = "";
        return {};
      }
      if (!exists) return { code: 1, stderr: "No such container: shared-desktop" };
      if (options.input !== undefined) { saved = new TextDecoder().decode(options.input); return { stderr: writtenTag(options.input) }; }
      if (argv.includes("cat")) return { stdout: new TextEncoder().encode(saved) };
      return {};
    });
    const first = new DockerDesktop({ name: "shared-desktop", runner });
    const second = new DockerDesktop({ name: "shared-desktop", runner });
    await first.start();
    await first.writeFile("/home/omega/note.txt", "keep my work");
    await expect(second.start()).rejects.toThrow("already in use");
    await second.stop();
    expect(calls.filter((call) => call.argv[1] === "rm")).toHaveLength(0);
    expect(second.isRunning()).toBe(false);
    expect(first.isRunning()).toBe(true);
    expect(await first.readFile("/home/omega/note.txt")).toBe("keep my work");
    await first.stop();
    expect(exists).toBe(false);
  });

  it.each(["shared-desktop\n", "a".repeat(12), "unexpected output"])("does not treat failed run output %j as an owned container ID (a3-desktop-01)", async (stdout) => {
    const { runner, calls } = fakeRunner((argv) => argv[1] === "run"
      ? { code: 125, stdout: new TextEncoder().encode(stdout), stderr: "could not create container" }
      : {});
    const desktop = new DockerDesktop({ name: "shared-desktop", runner });
    await expect(desktop.start()).rejects.toThrow("could not create container");
    expect(calls.filter((call) => call.argv[1] === "rm")).toHaveLength(0);
  });

  it("cleans up a failed run only by the full container ID it returned (a3-desktop-01)", async () => {
    const containerId = "b".repeat(64);
    const { runner, calls } = fakeRunner((argv) => argv[1] === "run"
      ? { code: 125, stdout: new TextEncoder().encode(`${containerId}\n`), stderr: "could not start container" }
      : {});
    const desktop = new DockerDesktop({ name: "shared-desktop", runner });
    await expect(desktop.start()).rejects.toThrow("could not start container");
    expect(calls.filter((call) => call.argv[1] === "rm").map((call) => call.argv)).toEqual([
      ["docker", "rm", "--force", containerId]
    ]);
    expect(desktop.isRunning()).toBe(false);
  });

  it("fails start with the container log and cleans up only the created ID when the desktop exits before ready (a3-desktop-01)", async () => {
    const containerId = "c".repeat(64);
    const { runner, calls } = fakeRunner((argv) => {
      if (argv[1] === "run") return { stdout: new TextEncoder().encode(`${containerId}\n`) };
      if (argv.includes("test")) return { code: 1, stderr: "Error response from daemon: container is not running" };
      if (argv[1] === "logs") return { stdout: new TextEncoder().encode("omega-desktop: the display did not start") };
      return {};
    });
    const desktop = new DockerDesktop({ name: "d", runner, readyPollMs: 1 });
    await expect(desktop.start()).rejects.toThrow("omega-desktop: the display did not start");
    expect(calls.filter((call) => call.argv[1] === "rm").map((call) => call.argv)).toEqual([
      ["docker", "rm", "--force", containerId]
    ]);
  });

  it.each(["exit", "timeout", "throw"])("reports unconfirmed removal and allows stop to retry after %s (a3-desktop-02)", async (mode) => {
    let failRemoval = true;
    const { runner, calls } = fakeRunner((argv) => {
      if (argv[1] === "rm" && failRemoval) {
        if (mode === "throw") throw new Error("Docker daemon unavailable");
        return mode === "timeout" ? { timedOut: true } : { code: 1, stderr: "Docker daemon unavailable" };
      }
      return {};
    });
    const desktop = new DockerDesktop({ name: "d", runner });
    await desktop.start();
    await expect(desktop.stop()).rejects.toThrow();
    expect(desktop.isRunning()).toBe(true);
    // r7 (lens-5595 P2-1): never reuse the container the failed Stop meant to remove.
    await expect(desktop.start()).rejects.toThrow(/removal is unconfirmed; call stop\(\)/);
    expect(calls.filter((call) => call.argv[1] === "run")).toHaveLength(1);
    failRemoval = false;
    await desktop.stop();
    expect(desktop.isRunning()).toBe(false);
    await desktop.stop();
    expect(calls.filter((call) => call.argv[1] === "rm").map((call) => call.argv)).toEqual([
      ["docker", "rm", "--force", "d"],
      ["docker", "rm", "--force", "d"]
    ]);
    await expect(desktop.screenshot()).rejects.toThrow("the desktop is not running");
  });

  it("stops idempotently and refuses work once stopped", async () => {
    const { runner, calls } = fakeRunner();
    const desktop = new DockerDesktop({ name: "d", runner, readyPollMs: 1 });
    await desktop.start();
    await desktop.stop();
    await desktop.stop();
    expect(calls.filter((call) => call.argv[1] === "rm")).toHaveLength(1);
    await expect(desktop.screenshot()).rejects.toThrow("the desktop is not running");
  });
});

describe("the desktop's network is its own options', never Object.prototype's (PPOLL-GRANTS-c re-check HIGH-1; lead ruling 309 (8) #55-#57)", () => {
  const MODES = ["value", "JSON merge", "accessor"] as const;
  /** `run` with `field` on Object.prototype as a data property (a JSON merge writes it enumerable) or an accessor; always removed after. */
  async function withInherited<T>(field: string, value: unknown, mode: (typeof MODES)[number], run: () => Promise<T> | T): Promise<T> {
    const proto = Object.prototype as Record<string, unknown>;
    expect(Object.hasOwn(proto, field)).toBe(false);
    Object.defineProperty(proto, field, mode === "accessor"
      ? { get: () => value, set: () => undefined, configurable: true }
      : { value, writable: true, enumerable: mode === "JSON merge", configurable: true });
    try {
      return await run();
    } finally {
      delete proto[field];
    }
  }
  const networkOf = (argv: readonly string[] | undefined): string | undefined => argv?.[argv.indexOf("--network") + 1];

  it.each(MODES)("[docker-desktop.ts dockerRunArguments, DockerDesktop.boot] Object.prototype.network = host (%s): a desktop whose options name no network starts with --network none; one that names its own starts with it", async (mode) => {
    const run = async () => {
      const bare = networkOf(dockerRunArguments({ name: "c", image: "omega-computer-use:local", screen: { width: 1280, height: 800 } }));
      const booted = async (network?: string) => {
        const { runner, calls } = fakeRunner();
        const desktop = new DockerDesktop({ name: "omega-cu-network", runner, readyPollMs: 1, ...(network !== undefined ? { network } : {}) });
        await desktop.start();
        await desktop.stop();
        return networkOf(calls.find((call) => call.argv[1] === "run")?.argv);
      };
      return { bare, boot: await booted(), ownBridge: await booted("bridge") };
    };
    expect(await run(), "control, clean prototype").toEqual({ bare: "none", boot: "none", ownBridge: "bridge" });
    expect(await withInherited("network", "host", mode, run)).toEqual({ bare: "none", boot: "none", ownBridge: "bridge" });
  });
});
