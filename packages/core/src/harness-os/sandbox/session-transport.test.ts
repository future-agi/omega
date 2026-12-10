/**
 * openSessionLoopbackTransport against real sockets: a host loopback server, and (with a live Docker
 * daemon) the `docker exec` relay into a real container whose loopback echo server it reaches.
 */
import { execFile, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:net";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openSessionLoopbackTransport } from "./session-transport.js";

const execFileP = promisify(execFile);
const dockerLive = process.env.OMEGA_SANDBOX_DOCKER_LIVE === "1";
const IMAGE = process.env.OMEGA_TEST_PYTHON_IMAGE ?? "python:3.12-slim";

function readAll(stream: NodeJS.ReadableStream, until: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    stream.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      if (text.length >= until) resolve(text);
    });
    stream.once("error", reject);
    stream.once("close", () => resolve(text));
  });
}

describe("loopback transport (host)", () => {
  let server: Server;
  let port: number;
  beforeAll(async () => {
    server = createServer((socket) => socket.on("data", (chunk) => socket.write(Buffer.concat([Buffer.from("echo:"), chunk]))));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it("carries bytes both ways over a real socket", async () => {
    const stream = await openSessionLoopbackTransport({ port });
    stream.write("ping");
    expect(await readAll(stream, "echo:ping".length)).toBe("echo:ping");
    stream.destroy();
  });

  it.each([0, -1, 65536, 1.5, Number.NaN])("refuses the invalid port %s before connecting", async (bad) => {
    await expect(openSessionLoopbackTransport({ port: bad })).rejects.toMatchObject({ code: "invalid_command" });
  });

  it("refuses an already-aborted signal and reports an unreachable resource without leaking the OS error", async () => {
    const aborted = AbortSignal.abort(new Error("stop now"));
    await expect(openSessionLoopbackTransport({ port, signal: aborted })).rejects.toThrow("stop now");
    const free = createServer();
    await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", resolve));
    const closedPort = (free.address() as AddressInfo).port;
    await new Promise<void>((resolve) => free.close(() => resolve()));
    await expect(openSessionLoopbackTransport({ port: closedPort })).rejects.toThrow("Session resource is not reachable.");
  });
});

describe("machine relay validation", () => {
  it("accepts only a full 64-hex Docker ID, never a name", async () => {
    for (const instanceId of ["my-container", "abc123", "G".repeat(64), "a".repeat(63)]) {
      await expect(openSessionLoopbackTransport({ port: 8080, machine: { instanceId, dockerBinary: "docker" } })).rejects.toMatchObject({
        code: "invalid_workspace"
      });
    }
  });

  it("reports an unrunnable docker binary as an unreachable machine resource", async () => {
    await expect(
      openSessionLoopbackTransport({ port: 8080, machine: { instanceId: "a".repeat(64), dockerBinary: "/nonexistent/docker-binary" } })
    ).rejects.toThrow("Session machine resource is not reachable.");
  });
});

describe.skipIf(!dockerLive)("machine relay through a real container", () => {
  let id = "";
  const name = `omega-el-l04-relay-${process.pid}`;
  const ECHO = "import socket;s=socket.socket();s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1);s.bind(('127.0.0.1',7777));s.listen(1)\nwhile True:\n c,_=s.accept()\n while True:\n  d=c.recv(4096)\n  if not d:break\n  c.sendall(b'in-container:'+d)\n c.close()";
  beforeAll(async () => {
    await execFileP("docker", ["run", "-d", "--rm", "--name", name, "--network", "none", IMAGE, "python3", "-u", "-c", ECHO]);
    id = (await execFileP("docker", ["inspect", "--format", "{{.Id}}", name])).stdout.trim();
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }, 120_000);
  afterAll(() => {
    spawnSync("docker", ["rm", "-f", name]);
  });

  it("completes the ready handshake and relays bytes to the container's loopback", async () => {
    const stream = await openSessionLoopbackTransport({ port: 7777, machine: { instanceId: id, dockerBinary: "docker" } });
    stream.write("hello");
    expect(await readAll(stream, "in-container:hello".length)).toBe("in-container:hello");
    stream.destroy();
  }, 60_000);

  it("fails when the container has nothing listening on the port, without surfacing relay stderr", async () => {
    await expect(openSessionLoopbackTransport({ port: 7778, machine: { instanceId: id, dockerBinary: "docker" } })).rejects.toThrow(
      "Session machine resource is not reachable."
    );
  }, 60_000);

  it("rejects when aborted before the handshake", async () => {
    const controller = new AbortController();
    const pending = openSessionLoopbackTransport({ port: 7777, machine: { instanceId: id, dockerBinary: "docker" }, signal: controller.signal });
    controller.abort(new Error("cancel relay"));
    await expect(pending).rejects.toThrow("cancel relay");
  }, 60_000);

  it("closes the stream when the relay process ends", async () => {
    const stream = await openSessionLoopbackTransport({ port: 7777, machine: { instanceId: id, dockerBinary: "docker" } });
    const closed = new Promise<void>((resolve) => stream.once("close", () => resolve()));
    stream.resume(); // a duplex only closes once its readable side is drained
    stream.end();
    await closed;
    expect(stream.destroyed).toBe(true);
  }, 60_000);
});
