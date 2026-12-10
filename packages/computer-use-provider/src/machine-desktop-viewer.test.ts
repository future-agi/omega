import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MachineDriver, MachineHandle, SandboxProvider, SandboxWorkspace } from "@omega/core";

import { createMachineDesktop } from "./machine-desktop.js";

/**
 * The desktop of `createMachineDesktop` can be watched and taken over: `openViewer()` starts x11vnc on the machine container's
 * loopback, reaches it through `docker exec` and listens on 127.0.0.1 on the host. A stand-in `docker` program records every
 * command it is given, so no Docker daemon is needed. Every password here is made up by the code under test.
 */
const CONTAINER = "machine-ref-1";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A `docker` that logs its argument vector, answers the display wait, and acts as the VNC server behind `socat - TCP:`. */
function fakeDocker(): { readonly docker: string; readonly commands: () => string[][] } {
  const dir = mkdtempSync(join(tmpdir(), "fake-docker-"));
  dirs.push(dir);
  const log = join(dir, "log");
  const docker = join(dir, "docker");
  writeFileSync(log, "");
  writeFileSync(docker, [
    "#!/bin/sh",
    `printf '%s\\n' "$*" | tr '\\037' ' ' >> ${log}`,
    'case "$*" in',
    '  *omega-desktop-wait*) printf "1280 800\\n"; exit 0 ;;',
    '  *omega-vnc-passwd*) cat >/dev/null; printf "/tmp/omega-vnc.Test01\\n"; exit 0 ;;',
    '  *"socat - TCP:"*) printf "RFB 003.008\\n"; exec cat ;;',
    "esac",
    "exit 0",
    ""
  ].join("\n"));
  chmodSync(docker, 0o755);
  return { docker, commands: () => readFileSync(log, "utf8").split("\n").filter((line) => line.length > 0).map((line) => line.split(" ")) };
}

function stubDriver(providerRef: string): MachineDriver {
  return {
    kind: "stand-in", isolationClass: "container",
    async provision(request) { return { machineId: request.machineId, providerRef, running: true } satisfies MachineHandle; },
    async probe() { return { running: true, exists: true }; },
    async terminate() { /* nothing to remove */ }
  };
}

async function readGreeting(port: number): Promise<{ readonly text: string; readonly socket: Socket }> {
  const socket = connect({ host: "127.0.0.1", port });
  const text = await new Promise<string>((resolve, reject) => {
    socket.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8")));
    socket.once("error", reject);
  });
  return { text, socket };
}

function portIsOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect({ host: "127.0.0.1", port });
    probe.once("connect", () => { probe.destroy(); resolve(true); });
    probe.once("error", () => resolve(false));
  });
}

const open = (docker: string) => createMachineDesktop({ image: "i", user: "1000:1000", driver: stubDriver(CONTAINER), dockerBinary: docker });

describe("a machine desktop's viewer", () => {
  it("opens x11vnc inside the machine container, on its loopback, with a one-time password, and a host listener on 127.0.0.1", async () => {
    const { docker, commands } = fakeDocker();
    const made = await open(docker);
    try {
      expect(typeof made.desktop.openViewer).toBe("function");
      const endpoint = await made.desktop.openViewer!();
      expect(endpoint.protocol).toBe("vnc");
      expect(endpoint.host).toBe("127.0.0.1");
      expect(endpoint.port).toBeGreaterThan(0);
      expect(endpoint.password).toMatch(/^[A-Za-z0-9]{8}$/u);
      const started = commands().find((argv) => argv.includes("x11vnc"));
      expect(started).toBeDefined();
      // One docker exec into the machine's own container, detached; x11vnc listens on the container's loopback only.
      expect(started!.slice(0, 3)).toEqual(["exec", "--detach", CONTAINER]);
      expect(started).toContain("-localhost");
      // The password is written to a private file from stdin: no argument of any command holds it.
      expect(started!.some((element) => element === "-passwd" || element.includes(endpoint.password))).toBe(false);
      expect(started![started!.indexOf("-passwdfile") + 1]).toMatch(/^rm:\/.+\/.+$/u);
      for (const argv of commands()) for (const element of argv) expect(element).not.toContain(endpoint.password);
      await endpoint.close();
    } finally {
      await made.close();
    }
  });

  it("tunnels each connection through docker exec into the machine container and shows the VNC server's greeting", async () => {
    const { docker, commands } = fakeDocker();
    const made = await open(docker);
    try {
      const endpoint = await made.desktop.openViewer!();
      const { text, socket } = await readGreeting(endpoint.port);
      expect(text).toBe("RFB 003.008\n");
      socket.destroy();
      const tunnel = commands().find((argv) => argv.includes("TCP:127.0.0.1:5900") && argv.includes("-"));
      expect(tunnel).toEqual(["exec", "--interactive", CONTAINER, "socat", "-", "TCP:127.0.0.1:5900"]);
      await endpoint.close();
    } finally {
      await made.close();
    }
  });

  it("closes the host listener and stops x11vnc when the endpoint closes, and again without error", async () => {
    const { docker, commands } = fakeDocker();
    const made = await open(docker);
    try {
      const endpoint = await made.desktop.openViewer!();
      expect(await portIsOpen(endpoint.port)).toBe(true);
      await endpoint.close();
      expect(await portIsOpen(endpoint.port)).toBe(false);
      expect(commands().some((argv) => argv[1] === CONTAINER && argv.join(" ").includes("pidof x11vnc"))).toBe(true);
      await endpoint.close();
    } finally {
      await made.close();
    }
  });

  it("closes an open viewer when the machine desktop closes", async () => {
    const { docker, commands } = fakeDocker();
    const made = await open(docker);
    const endpoint = await made.desktop.openViewer!();
    expect(await portIsOpen(endpoint.port)).toBe(true);
    await made.close();
    expect(await portIsOpen(endpoint.port)).toBe(false);
    expect(commands().some((argv) => argv.join(" ").includes("pidof x11vnc"))).toBe(true);
  });

  it("gives each open a new password", async () => {
    const { docker } = fakeDocker();
    const made = await open(docker);
    try {
      const first = await made.desktop.openViewer!();
      await first.close();
      const second = await made.desktop.openViewer!();
      expect(second.password).not.toBe(first.password);
      await second.close();
    } finally {
      await made.close();
    }
  });

  it("has no viewer when the provider is the caller's own, since there is no container to name", async () => {
    const workspace = { workspaceId: "w-1", rootDir: "/workspaces/w-1" } as unknown as SandboxWorkspace;
    const provider = {
      kind: "machine-exec",
      async createWorkspace() { return workspace; },
      async exec() { return { exitCode: 0, stdout: "1280 800\n", stderr: "", timedOut: false, truncated: false }; },
      async collectArtifacts() { return []; },
      async destroyWorkspace() { /* nothing to remove */ }
    } as unknown as SandboxProvider;
    const made = await createMachineDesktop({ image: "i", user: "1000:1000", driver: stubDriver(CONTAINER), createProvider: () => provider });
    try {
      expect(made.desktop.openViewer).toBeUndefined();
    } finally {
      await made.close();
    }
  });
});
