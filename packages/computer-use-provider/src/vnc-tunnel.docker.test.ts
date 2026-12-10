import { randomBytes } from "node:crypto";
import { connect, type Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { spawnCommandRunner } from "./command-runner.js";
import { DockerDesktop } from "./docker-desktop.js";
import { computerUseImageExists } from "./image.js";
import { openVncViewer, vncPassword } from "./vnc-tunnel.js";
import { vncAuthenticate } from "./vnc-des-test-helper.js";

/**
 * The take-over viewer against a REAL desktop container: x11vnc starts inside it, the host gets a
 * loopback port, and the RFB handshake read through `docker exec ... socat` comes from the VNC server
 * in the container. Same gate as desktop.docker.test.ts (OMEGA_COMPUTER_USE_DOCKER_LIVE=1 and the
 * omega-computer-use:local image).
 */
const ENABLED = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1";
const LIVE = ENABLED && (await computerUseImageExists());
const PREFIX = process.env.OMEGA_COMPUTER_USE_CONTAINER_PREFIX ?? "omega-computer-use-test";

/** Reads from a socket until `until` bytes arrive or it closes. */
function readBytes(socket: Socket, until: number, timeoutMs = 20_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const timer = setTimeout(() => reject(new Error(`timed out after ${total} bytes`)), timeoutMs);
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= until) {
        clearTimeout(timer);
        resolve(Buffer.concat(chunks));
      }
    });
    socket.once("close", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    socket.once("error", reject);
  });
}

const refused = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(true));
  });

describe("vncPassword", () => {
  it("is 8 characters drawn from an alphabet without look-alikes, and differs between calls", () => {
    const passwords = new Set(Array.from({ length: 50 }, () => vncPassword()));
    for (const password of passwords) expect(password).toMatch(/^[A-HJ-NP-Za-km-z2-9]{8}$/);
    expect(passwords.size).toBeGreaterThan(40);
  });
});

describe("openVncViewer without a desktop", () => {
  it("fails with a clear error and opens no listener when the VNC server never comes up", async () => {
    const commands: string[][] = [];
    const host = {
      docker: "docker",
      container: "nobody",
      async exec(argv: readonly string[]) {
        commands.push([...argv]);
        if (argv.includes("omega-vnc-passwd")) return { code: 0, stdout: new TextEncoder().encode("/tmp/omega-vnc.Zz9\n"), stderr: "", timedOut: false };
        return { code: argv[0] === "sh" ? 1 : 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
      }
    };
    await expect(openVncViewer(host)).rejects.toThrow("the VNC server in the desktop did not start");
    const x11vnc = commands.find((argv) => argv.includes("x11vnc"))!;
    expect(x11vnc).toEqual(expect.arrayContaining(["x11vnc", "-localhost", "-rfbport", "5900", "-forever", "-shared"]));
    expect(x11vnc).not.toContain("-passwd");
  });
});

describe.skipIf(!LIVE)("openVncViewer against a real desktop container", () => {
  const desktop = new DockerDesktop({ name: `${PREFIX}-vnc-${randomBytes(3).toString("hex")}` });
  beforeAll(async () => {
    await desktop.start();
  }, 120_000);
  afterAll(async () => {
    await desktop.stop();
  }, 60_000);

  it("serves the RFB handshake from the container's x11vnc through the tunnel, to several viewers, then cleans up", async () => {
    const endpoint = await desktop.openViewer();
    expect(endpoint).toMatchObject({ protocol: "vnc", host: "127.0.0.1" });
    expect(endpoint.password).toMatch(/^[A-Za-z0-9]{8}$/);
    expect(endpoint.port).toBeGreaterThan(1023);

    const first = connect({ host: "127.0.0.1", port: endpoint.port });
    const banner = (await readBytes(first, 12)).toString("latin1");
    expect(banner).toMatch(/^RFB 003\.\d{3}\n$/);
    const second = connect({ host: "127.0.0.1", port: endpoint.port });
    expect((await readBytes(second, 12)).toString("latin1")).toMatch(/^RFB 003\.\d{3}\n$/);

    const vncRunning = await spawnCommandRunner(["docker", "exec", desktop.name, "sh", "-c", "pidof x11vnc"], { timeoutMs: 20_000 });
    expect(vncRunning.code).toBe(0);

    await endpoint.close();
    await endpoint.close(); // idempotent
    expect(await refused(endpoint.port)).toBe(true);
    first.destroy();
    second.destroy();
    const gone = await spawnCommandRunner(["docker", "exec", desktop.name, "sh", "-c", "pidof x11vnc"], { timeoutMs: 20_000 });
    expect(gone.code).not.toBe(0);
  }, 120_000);

  it("opens a fresh viewer with a new password after the previous one was closed", async () => {
    const one = await desktop.openViewer();
    await one.close();
    const two = await desktop.openViewer();
    try {
      expect(two.password).not.toBe(one.password);
      const socket = connect({ host: "127.0.0.1", port: two.port });
      expect((await readBytes(socket, 12)).toString("latin1")).toMatch(/^RFB 003/);
      socket.destroy();
    } finally {
      await two.close();
    }
  }, 120_000);

  it("keeps the password out of every command line in the container, authenticates with it, and leaves no file behind", async () => {
    const listing = async (script: string) => Buffer.from((await spawnCommandRunner(["docker", "exec", desktop.name, "sh", "-c", script], { timeoutMs: 20_000 })).stdout).toString("utf8");
    const endpoint = await desktop.openViewer();
    expect(await listing("for f in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < $f 2>/dev/null; echo; done")).not.toContain(endpoint.password);
    expect((await vncAuthenticate(endpoint.port, endpoint.password)).ok).toBe(true);
    expect((await vncAuthenticate(endpoint.port, "wrongpw1")).ok).toBe(false);
    await endpoint.close();
    expect(await refused(endpoint.port)).toBe(true);
    expect((await listing("pidof x11vnc; ls -d /tmp/omega-vnc.* 2>/dev/null; true")).trim()).toBe("");
  }, 120_000);
});
