// What a web server can answer, as raw bytes: none of it may end the process the proxy runs in. Loopback only.
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { startBrowserOriginPolicyProxy } from "./origin-policy-proxy.js";

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function rawServer(
  answer: (socket: Socket) => void,
): Promise<{ port: number; asked: () => number }> {
  const sockets = new Set<Socket>();
  let asked = 0;
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.once("data", () => {
      asked += 1;
      answer(socket);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: (server.address() as AddressInfo).port, asked: () => asked };
}

const bytes =
  (text: string, breakOff = false) =>
  (socket: Socket): void => {
    socket.write(Buffer.from(text, "latin1"));
    setTimeout(() => (breakOff ? socket.resetAndDestroy() : socket.end()), 20);
  };

async function startProxy(): Promise<number> {
  const proxy = await startBrowserOriginPolicyProxy({
    allows: () => true,
    onDenied: () => undefined,
  });
  closers.push(async () => await proxy.close());
  return Number(new URL(proxy.server).port);
}

function exchange(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let text = "";
    socket.setTimeout(5_000, () => {
      socket.destroy();
      reject(new Error(`no end after: ${text.slice(0, 300)}`));
    });
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
    });
    socket.on("error", () => undefined);
    socket.on("close", () => resolve(text));
    socket.write(request);
  });
}

const get = (port: number, more = ""): string =>
  `GET http://127.0.0.1:${port}/ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${more}Connection: close\r\n\r\n`;

describe("a web server that answers badly", () => {
  it("costs the browser that one request", async () => {
    const good = await rawServer(
      bytes("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 4\r\n\r\nfine"),
    );
    const proxy = await startProxy();
    const cases: ReadonlyArray<readonly [string, (socket: Socket) => void, RegExp]> = [
      [
        "a status that is none",
        bytes("HTTP/1.1 099 X\r\nContent-Length: 0\r\n\r\n"),
        /^HTTP\/1\.1 502 Bad Gateway\r\n/,
      ],
      [
        "a control character in the reason",
        bytes("HTTP/1.1 200 \x01\x02\r\nContent-Length: 0\r\n\r\n"),
        /^HTTP\/1\.1 502 Bad Gateway\r\n/,
      ],
      [
        "a control character in a header",
        bytes("HTTP/1.1 200 OK\r\nX-A: a\x01b\r\nContent-Length: 0\r\n\r\n"),
        /^HTTP\/1\.1 502 /,
      ],
      [
        "a header that is too large",
        bytes(`HTTP/1.1 200 OK\r\nX-A: ${"a".repeat(400_000)}\r\nContent-Length: 0\r\n\r\n`),
        /^HTTP\/1\.1 502 /,
      ],
      ["no HTTP at all", bytes("hello\r\n\r\n"), /^HTTP\/1\.1 502 /],
      ["nothing", (socket) => socket.destroy(), /^HTTP\/1\.1 502 /],
      [
        "a body cut in the middle",
        bytes("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nhalf", true),
        /^HTTP\/1\.1 200 [\s\S]*half$/,
      ],
      [
        "a chunk that is none",
        bytes("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nhalf\r\nzz\r\n", true),
        /^(?:HTTP\/1\.1 200 |$)/,
      ],
      [
        "an offer of another protocol",
        bytes(
          "HTTP/1.1 200 OK\r\nUpgrade: h2,h2c\r\nConnection: Upgrade, close\r\nContent-Length: 4\r\n\r\nkept",
        ),
        /^HTTP\/1\.1 200 [\s\S]*kept$/,
      ],
      [
        "another protocol",
        bytes("HTTP/1.1 101 S\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\nxx"),
        /^HTTP\/1\.1 502 /,
      ],
    ];
    for (const [name, answer, expected] of cases) {
      const server = await rawServer(answer);
      expect(await exchange(proxy, get(server.port)), name).toMatch(expected);
      expect(await exchange(proxy, get(good.port)), `after ${name}`).toMatch(/fine$/);
    }
  });

  it("does not follow a redirect itself, so one without end is the browser's to stop", async () => {
    const server = await rawServer(
      bytes("HTTP/1.1 302 Found\r\nLocation: /\r\nContent-Length: 0\r\n\r\n"),
    );
    expect(await exchange(await startProxy(), get(server.port))).toMatch(/^HTTP\/1\.1 302 /);
    expect(server.asked()).toBe(1);
  });

  it("closes a tunnel to a name that is no host, and an upgrade that fails", async () => {
    const good = await rawServer(
      bytes("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 4\r\n\r\nfine"),
    );
    const proxy = await startProxy();
    for (const host of ["a%zz:80", "a^b:443", "a:99999", "[::1"]) {
      expect(
        await exchange(proxy, `CONNECT ${host} HTTP/1.1\r\nHost: a\r\n\r\nGET / HTTP/1.1\r\n\r\n`),
        host,
      ).not.toContain("fine");
    }
    expect(
      await exchange(
        proxy,
        "GET http://a%zz/ HTTP/1.1\r\nHost: a\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
      ),
    ).toMatch(/^HTTP\/1\.1 403 /);
    expect(await exchange(proxy, get(good.port))).toMatch(/fine$/);
  });

  it("does not hold an answer without end in memory when nobody reads it, and lets go of the server", async () => {
    let sent = 0;
    let left: () => void = () => undefined;
    const gone = new Promise<void>((resolve) => {
      left = resolve;
    });
    const chunk = Buffer.alloc(64 * 1024, 97);
    const server = await rawServer((socket) => {
      socket.once("close", left);
      socket.write("HTTP/1.1 200 OK\r\n\r\n");
      const more = (): void => {
        while (!socket.destroyed && socket.write(chunk)) sent += chunk.length;
        sent += chunk.length;
      };
      socket.on("drain", more);
      more();
    });
    const client = connect(await startProxy(), "127.0.0.1");
    client.on("error", () => undefined);
    client.pause();
    client.write(get(server.port));
    let before = -1;
    while (sent !== before) {
      before = sent;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    // What the sockets of the system and one stream buffer hold; a proxy that reads on would take all of it.
    expect(sent).toBeLessThan(64 * 1024 * 1024);
    client.destroy();
    await gone;
  });
});
