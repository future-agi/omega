import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { parseSandboxEgressAllowlist } from "./sandbox-egress-allowlist.js";
import { SandboxEgressProxy } from "./sandbox-egress-proxy.js";
import { serveMcpHttp } from "./mcp-server-transports.js";
import { createMcpToolServer } from "./mcp-server.js";

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** A server that answers with `bytes` as they stand and then ends, or breaks off. */
async function rawServer(bytes: string, breakOff = false): Promise<number> {
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.once("data", () => {
      socket.write(Buffer.from(bytes, "latin1"));
      setTimeout(() => (breakOff ? socket.resetAndDestroy() : socket.end()), 20);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return (server.address() as AddressInfo).port;
}

function exchange(port: number, bytes: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let text = "";
    socket.setTimeout(5_000, () => {
      socket.destroy();
      reject(new Error(`no end after: ${text}`));
    });
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
    });
    socket.on("error", () => undefined);
    socket.on("close", () => resolve(text));
    socket.write(bytes);
  });
}

describe("one bad answer at the sandbox's proxy", () => {
  it("gives 502 for an answer that cannot be passed on, and goes on", async () => {
    const bad = await rawServer("HTTP/1.1 099 X\r\nContent-Length: 0\r\n\r\n");
    const cut = await rawServer("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nhalf", true);
    const large = await rawServer(
      `HTTP/1.1 200 OK\r\nX-A: ${"a".repeat(300_000)}\r\nContent-Length: 0\r\n\r\n`,
    );
    const announced = await rawServer(
      "HTTP/1.1 200 OK\r\nTrailer: X-A\r\nUpgrade: h2,h2c\r\nConnection: Upgrade, close\r\nContent-Length: 4\r\n\r\nkept",
    );
    const switched = await rawServer(
      "HTTP/1.1 101 S\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\nxx",
    );
    const good = await rawServer(
      "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 4\r\n\r\nfine",
    );
    const proxy = new SandboxEgressProxy(parseSandboxEgressAllowlist(["127.0.0.1/32"]), {
      allowedPorts: [bad, cut, large, announced, switched, good],
    });
    closers.push(async () => await proxy.close());
    const port = await proxy.start();
    const get = (target: number): string =>
      `GET http://127.0.0.1:${target}/x HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`;
    expect(await exchange(port, get(bad))).toMatch(
      /^HTTP\/1\.1 502 Bad Gateway\r\n[\s\S]*cannot be passed on/,
    );
    expect(await exchange(port, get(cut))).toContain("half");
    expect(await exchange(port, get(large))).toMatch(/^HTTP\/1\.1 502 /);
    const head = `HTTP/1.1\r\nHost: 127.0.0.1\r\nTrailer: X-A\r\nContent-Length: 2\r\nConnection: close\r\n\r\nab`;
    expect(await exchange(port, `POST http://127.0.0.1:${announced}/x ${head}`)).toMatch(
      /^HTTP\/1\.1 200 [\s\S]*kept$/,
    );
    expect(await exchange(port, get(switched))).toMatch(/^HTTP\/1\.1 502 /);
    expect(
      await exchange(port, "GET //x HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n"),
    ).toMatch(/^HTTP\/1\.1 400 /);
    expect(await exchange(port, get(good))).toMatch(/^HTTP\/1\.1 200 [\s\S]*fine$/);
  });
});

describe("a tunnel through the sandbox's proxy", () => {
  it("ends when the far side breaks off, with no words of the proxy in its bytes", async () => {
    const far = await rawServer("own bytes", true);
    const proxy = new SandboxEgressProxy(parseSandboxEgressAllowlist(["127.0.0.1/32"]), {
      allowedPorts: [far],
    });
    closers.push(async () => await proxy.close());
    const text = await exchange(
      await proxy.start(),
      `CONNECT 127.0.0.1:${far} HTTP/1.1\r\nHost: a\r\n\r\nhello`,
    );
    expect(text).toMatch(/^HTTP\/1\.1 200 Connection Established\r\n\r\n(?:own bytes)?$/);
  });
});

describe("one bad request at the tool server over HTTP", () => {
  it("answers 400 to an address that cannot be read", async () => {
    const server = await serveMcpHttp(
      createMcpToolServer({ name: "x", version: "1", tools: [] }),
      {},
    );
    closers.push(async () => await server.close());
    const port = Number(new URL(server.url).port);
    expect(await exchange(port, "GET // HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n")).toMatch(
      /^HTTP\/1\.1 400 /,
    );
    expect(
      await exchange(port, "GET /other HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n"),
    ).toMatch(/^HTTP\/1\.1 404 /);
  });
});
