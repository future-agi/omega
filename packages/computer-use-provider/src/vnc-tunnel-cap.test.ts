import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import type { CommandResult } from "./command-runner.js";
import { delay } from "./viewer.test-support.js";
import { MAX_OPEN_TUNNELS as NAMED_CAP, PRE_AUTH_IDLE_MS, openVncViewer } from "./vnc-tunnel.js";

/** The raw tunnel listener takes a few connections at once; a further one is refused before any `docker exec` starts. */
/** The cap on open connections. */
const MAX_OPEN_TUNNELS = 4;

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

/** A `docker` that records one line per start and then behaves as `cat`, so each accepted connection is a live tunnel. */
function stubDocker(): { docker: string; spawns: () => number } {
  const directory = mkdtempSync(join(tmpdir(), "omega-docker-stub-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const counter = join(directory, "spawns");
  const docker = join(directory, "docker");
  writeFileSync(docker, `#!/bin/sh\necho x >> '${counter}'\nexec cat\n`);
  chmodSync(docker, 0o755);
  return { docker, spawns: () => (existsSync(counter) ? readFileSync(counter, "utf8").split("\n").filter((line) => line.length > 0).length : 0) };
}

/** A `docker` that ignores its input and whose child takes 500 ms to exit after it is told to stop, so a closed socket's tunnel is still alive for a while. */
function slowExitDocker(): { docker: string; spawns: () => number } {
  const directory = mkdtempSync(join(tmpdir(), "omega-docker-slow-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const counter = join(directory, "spawns");
  const docker = join(directory, "docker");
  writeFileSync(docker, `#!/bin/sh\necho x >> '${counter}'\ntrap 'kill $!; sleep 0.5; exit 0' TERM\nsleep 100 &\nwait $!\n`);
  chmodSync(docker, 0o755);
  return { docker, spawns: () => (existsSync(counter) ? readFileSync(counter, "utf8").split("\n").filter((line) => line.length > 0).length : 0) };
}

/** A `docker` that records each start and each SIGTERM it receives, and then behaves as `cat`. */
function recordingDocker(): { docker: string; spawns: () => number; terms: () => number } {
  const directory = mkdtempSync(join(tmpdir(), "omega-docker-rec-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const counter = join(directory, "spawns");
  const killed = join(directory, "terms");
  const docker = join(directory, "docker");
  writeFileSync(docker, `#!/bin/sh\necho x >> '${counter}'\ntrap 'echo t >> '"'${killed}'"'; kill $!; exit 0' TERM\nsleep 100 &\nwait $!\n`);
  chmodSync(docker, 0o755);
  const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line.length > 0).length : 0);
  return { docker, spawns: () => lines(counter), terms: () => lines(killed) };
}

async function endpointWith(docker: string, extra: { preAuthIdleMs?: number } = {}) {
  const result: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
  const stored: CommandResult = { ...result, stdout: new TextEncoder().encode("/tmp/omega-vnc.Zz9\n") };
  const endpoint = await openVncViewer({ docker, container: "c", ...extra, exec: async (argv: readonly string[]) => (argv.includes("omega-vnc-passwd") ? stored : result) });
  cleanup.push(() => endpoint.close());
  return endpoint;
}

function open(port: number): Promise<{ socket: Socket; closed: () => boolean }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    let closed = false;
    socket.on("close", () => { closed = true; });
    socket.on("error", () => undefined);
    socket.once("connect", () => resolve({ socket, closed: () => closed }));
    socket.once("error", reject);
  });
}

describe("the raw tunnel listener", () => {
  it("names its cap: four open connections", () => {
    expect(NAMED_CAP).toBe(MAX_OPEN_TUNNELS);
  });

  it("starts four tunnels for six simultaneous connections and refuses the other two before any docker exec", async () => {
    const stub = stubDocker();
    const endpoint = await endpointWith(stub.docker);
    const clients = await Promise.all(Array.from({ length: MAX_OPEN_TUNNELS + 2 }, () => open(endpoint.port)));
    cleanup.push(() => { for (const client of clients) client.socket.destroy(); });
    await delay(700);
    expect(stub.spawns()).toBe(MAX_OPEN_TUNNELS);
    expect(clients.filter((client) => client.closed())).toHaveLength(2);
  }, 20_000);

  it("takes a new connection once the open ones are closed", async () => {
    const stub = stubDocker();
    const endpoint = await endpointWith(stub.docker);
    const first = await Promise.all(Array.from({ length: MAX_OPEN_TUNNELS + 2 }, () => open(endpoint.port)));
    await delay(500);
    for (const client of first) client.socket.destroy();
    await delay(500);
    const later = await open(endpoint.port);
    cleanup.push(() => later.socket.destroy());
    await delay(500);
    expect(later.closed()).toBe(false);
    expect(stub.spawns()).toBe(MAX_OPEN_TUNNELS + 1);
  }, 20_000);

  describe("a pre-auth idle timeout", () => {
    it("destroys silent sockets past the timeout, kills their tunnels, and then serves a fifth connection", async () => {
      const stub = recordingDocker();
      const endpoint = await endpointWith(stub.docker, { preAuthIdleMs: 300 });
      const silent = await Promise.all(Array.from({ length: MAX_OPEN_TUNNELS }, () => open(endpoint.port)));
      cleanup.push(() => { for (const client of silent) client.socket.destroy(); });
      await delay(150);
      const early = await open(endpoint.port);
      cleanup.push(() => early.socket.destroy());
      await delay(100);
      expect(early.closed()).toBe(true);
      await delay(1200);
      expect(silent.every((client) => client.closed())).toBe(true);
      expect(stub.terms()).toBe(MAX_OPEN_TUNNELS);
      const fifth = await open(endpoint.port);
      cleanup.push(() => fifth.socket.destroy());
      fifth.socket.write("RFB 003.008\n");
      await delay(400);
      expect(fifth.closed()).toBe(false);
      expect(stub.spawns()).toBe(MAX_OPEN_TUNNELS + 1);
    }, 20_000);

    it("leaves a socket alone once it has sent a byte", async () => {
      const stub = stubDocker();
      const endpoint = await endpointWith(stub.docker, { preAuthIdleMs: 300 });
      const client = await open(endpoint.port);
      cleanup.push(() => client.socket.destroy());
      client.socket.write("RFB 003.008\n");
      await delay(1000);
      expect(client.closed()).toBe(false);
    }, 20_000);

    it("names the default as ten seconds", () => {
      expect(PRE_AUTH_IDLE_MS).toBe(10_000);
    });
  });

  describe("the cap on live children", () => {
    it("refuses a connection while four tunnels are still exiting after their sockets closed, and serves it after they exit", async () => {
      const stub = slowExitDocker();
      const endpoint = await endpointWith(stub.docker);
      const first = await Promise.all(Array.from({ length: MAX_OPEN_TUNNELS }, () => open(endpoint.port)));
      await delay(300);
      expect(stub.spawns()).toBe(MAX_OPEN_TUNNELS);
      for (const client of first) client.socket.destroy();
      await delay(150);
      const during = await open(endpoint.port);
      cleanup.push(() => during.socket.destroy());
      await delay(150);
      expect(during.closed()).toBe(true);
      expect(stub.spawns()).toBe(MAX_OPEN_TUNNELS);
      await delay(1200);
      const after = await open(endpoint.port);
      cleanup.push(() => after.socket.destroy());
      await delay(400);
      expect(after.closed()).toBe(false);
      expect(stub.spawns()).toBe(MAX_OPEN_TUNNELS + 1);
    }, 20_000);
  });
});
