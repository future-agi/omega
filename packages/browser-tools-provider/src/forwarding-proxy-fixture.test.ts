import { createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { expect, it } from "vitest";

import { startForwardingProxy } from "../test/forwarding-proxy.js";

async function exchange(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.setTimeout(5_000, () => socket.destroy(new Error("fixture proxy did not answer")));
    socket.once("error", reject);
    socket.once("connect", () => socket.write(request));
    socket.once("data", (data) => { resolve(data.toString()); socket.destroy(); });
  });
}

it("the attached-browser fixture denies a forbidden loopback port for requests, CONNECT and upgrades, but still forwards other ports", async () => {
  let connections = 0;
  const target = createServer((_request, response) => response.end("fixture"));
  target.on("connection", () => { connections += 1; });
  const port = await new Promise<number>((resolve) => target.listen(0, "127.0.0.1", () => resolve((target.address() as AddressInfo).port)));
  const authority = `127.0.0.1:${port}`;
  const allowed = await startForwardingProxy();
  const denied = await startForwardingProxy({ blockedPorts: [port] });
  const allowedPort = Number(new URL(allowed.url).port);
  const deniedPort = Number(new URL(denied.url).port);
  const get = `GET http://${authority}/ HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`;
  const tunnel = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`;
  const upgrade = `GET http://${authority}/ HTTP/1.1\r\nHost: ${authority}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`;
  try {
    // The endpoint is reachable both directly and through the ordinary loopback proxy.
    expect(await exchange(port, `GET / HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`)).toContain("200 OK");
    expect(await exchange(allowedPort, get)).toContain("200 OK");
    expect(await exchange(allowedPort, tunnel)).toContain("200 Connection Established");
    expect(connections).toBe(3);
    for (const request of [get, tunnel, upgrade]) {
      expect(await exchange(deniedPort, request)).toContain("403 Forbidden");
    }
    expect(connections).toBe(3);
    expect(denied.requests).toEqual([
      `GET http://${authority}/`, `CONNECT ${authority}`, `GET http://${authority}/ (upgrade)`
    ]);
    // A different ephemeral port remains reachable through the same restricted proxy.
    const other = createServer((_request, response) => response.end("other"));
    const otherPort = await new Promise<number>((resolve) => other.listen(0, "127.0.0.1", () => resolve((other.address() as AddressInfo).port)));
    try {
      expect(await exchange(deniedPort, `GET http://127.0.0.1:${otherPort}/ HTTP/1.1\r\nHost: 127.0.0.1:${otherPort}\r\nConnection: close\r\n\r\n`)).toContain("200 OK");
    } finally {
      other.closeAllConnections();
      await new Promise<void>((resolve) => other.close(() => resolve()));
    }
  } finally {
    await Promise.all([allowed.close(), denied.close()]);
    target.closeAllConnections();
    await new Promise<void>((resolve) => target.close(() => resolve()));
  }
});
