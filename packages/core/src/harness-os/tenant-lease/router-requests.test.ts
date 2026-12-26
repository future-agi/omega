import { createServer, type RequestListener, type Server } from "node:http";
import {
  connect,
  createServer as createTcpServer,
  type AddressInfo,
  type Server as TcpServer,
} from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { createTenantRouter, type TenantRouter } from "./router.js";

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function listen(
  server: Server | TcpServer,
  end: () => void = () => undefined,
): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => {
    end();
    if ("closeAllConnections" in server) server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return (server.address() as AddressInfo).port;
}

/** A node that answers every request with `bytes` as they stand; `hangUp` breaks the connection after them. */
async function rawNode(
  bytes: string,
  hangUp = false,
  left: () => void = () => undefined,
): Promise<number> {
  const server = createTcpServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("close", left);
    socket.once("data", () => {
      socket.write(Buffer.from(bytes, "latin1"));
      if (hangUp) setTimeout(() => socket.destroy(), 20);
    });
  });
  return await listen(server);
}

const routerPort = async (router: TenantRouter): Promise<number> =>
  await listen(createServer(router.handler as RequestListener));

/** Sends `bytes` and gives everything that came back once the connection is closed. */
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

const get = (address: string, more = ""): string =>
  `GET ${address} HTTP/1.1\r\nHost: router\r\n${more}Connection: close\r\n\r\n`;

const UNREADABLE = [
  "//",
  "/\\",
  "http://[",
  "http://a:b@c:99999/",
  "//:99999/",
  "/tenants/%zz/runs",
  "/tenants/a%ff/runs",
];

describe("one bad request at the tenant router", () => {
  it("answers 400 to an address that cannot be read, and goes on", async () => {
    const node = await listen(
      createServer((_req, res) => {
        res.end("from the node");
      }),
    );
    const port = await routerPort(
      createTenantRouter({ nodes: [{ name: "a", url: `http://127.0.0.1:${node}` }] }),
    );
    for (const address of UNREADABLE) {
      const answer = await exchange(port, get(address));
      expect(answer, address).toMatch(/^HTTP\/1\.1 400 /);
      expect(JSON.parse(answer.split("\r\n\r\n")[1]!), address).toMatchObject({
        error: "bad_request",
        router: true,
      });
    }
    expect(await exchange(port, get("//", "Upgrade: websocket\r\n"))).toMatch(/^HTTP\/1\.1 400 /);
    expect(await exchange(port, get("/tenants/acme/runs"))).toContain("from the node");
    expect(await exchange(port, get("/__router/healthz"))).toMatch(/^HTTP\/1\.1 200 /);
  });

  it("still reads a tenant's name with signs in it", async () => {
    const node = await listen(
      createServer((req, res) => {
        res.end(req.url);
      }),
    );
    const names: string[] = [];
    const port = await routerPort(
      createTenantRouter({
        nodes: [{ name: "a", url: `http://127.0.0.1:${node}` }],
        chooseInitialNode: (tenantId) => {
          names.push(tenantId);
          return "a";
        },
      }),
    );
    expect(await exchange(port, get("/tenants/caf%C3%A9%20one/runs?x=%zz"))).toContain(
      "/tenants/caf%C3%A9%20one/runs?x=%zz",
    );
    expect(names).toEqual(["café one"]);
  });

  it("ends only the request when a node answers with a status that is none, and lets go of the node", async () => {
    let left: () => void = () => undefined;
    const gone = new Promise<void>((resolve) => {
      left = resolve;
    });
    const node = await rawNode("HTTP/1.1 099 X\r\nContent-Length: 9\r\n\r\n", false, left);
    const port = await routerPort(
      createTenantRouter({ nodes: [{ name: "a", url: `http://127.0.0.1:${node}` }] }),
    );
    const warned = new Promise<Error>((resolve) => process.once("warning", resolve));
    expect(await exchange(port, get("/tenants/acme/runs"))).toMatch(
      /^HTTP\/1\.1 500 [\s\S]*router_internal/,
    );
    expect((await warned).message).toBe(
      "The tenant router could not finish a request: Invalid status code: 99",
    );
    await gone;
    expect(await exchange(port, get("/__router/healthz"))).toMatch(/^HTTP\/1\.1 200 /);
  });

  it("does not wait for a node that switches protocols", async () => {
    const node = await rawNode("HTTP/1.1 101 S\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\nxx");
    const port = await routerPort(
      createTenantRouter({ nodes: [{ name: "a", url: `http://127.0.0.1:${node}` }] }),
    );
    expect(await exchange(port, get("/tenants/acme/runs"))).toMatch(
      /^HTTP\/1\.1 502 [\s\S]*switched protocols/,
    );
    const offers = await rawNode(
      "HTTP/1.1 200 OK\r\nUpgrade: h2c\r\nConnection: Upgrade, close\r\nContent-Length: 4\r\n\r\nkept",
    );
    const second = await routerPort(
      createTenantRouter({ nodes: [{ name: "a", url: `http://127.0.0.1:${offers}` }] }),
    );
    expect(await exchange(second, get("/tenants/acme/runs"))).toMatch(
      /^HTTP\/1\.1 200 [\s\S]*kept/,
    );
  });

  it("says why a node did not answer, and not where it stands", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const { port: free } = closed.address() as AddressInfo;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    for (const [url, reason] of [
      [`http://127.0.0.1:${free}`, "the node refused the connection (ECONNREFUSED)"],
      [`http://127.0.0.1:${await rawNode("hello\r\n\r\n")}`, "the answer of the node is no valid HTTP (HPE_"],
      [`http://127.0.0.1:${await rawNode("", true)}`, "the node broke off the connection (ECONNRESET)"],
      [`http://127.0.0.1:${await rawNode("HTTP/1.1 409 C\r\nContent-Length: 9\r\n\r\n{", true)}`, "the node broke off the connection (ECONNRESET)"],
      [`http://127.0.0.1:${await rawNode("HTTP/1.1 200")}`, "the node was silent for 200 ms"],
    ] as const) {
      const port = await routerPort(createTenantRouter({ nodes: [{ name: "a", url }], upstreamTimeoutMs: 200 }));
      const answer = await exchange(port, get("/tenants/acme/runs"));
      expect(answer, reason).toMatch(/^HTTP\/1\.1 502 /);
      expect(answer).toContain(reason);
      expect(answer.split("\r\n\r\n")[1]).not.toContain("127.0.0.1");
    }
  });

  it("closes the connection after a body that is too large, so that no request is sent on it again", async () => {
    const node = await listen(createServer((_req, res) => { res.end("fine"); }));
    const port = await routerPort(createTenantRouter({ nodes: [{ name: "a", url: `http://127.0.0.1:${node}` }], maxBodyBytes: 4 }));
    const answer = await exchange(port, "POST /tenants/acme/runs HTTP/1.1\r\nHost: router\r\nContent-Length: 9\r\n\r\n123456789");
    expect(answer).toMatch(/^HTTP\/1\.1 413 /);
    expect(answer).toMatch(/\r\nconnection: close\r\n/i);
  });

  it("closes the client's connection when the node breaks off in the middle", async () => {
    const node = await rawNode("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nhalf", true);
    const port = await routerPort(
      createTenantRouter({ nodes: [{ name: "a", url: `http://127.0.0.1:${node}` }] }),
    );
    const answer = await exchange(port, get("/tenants/acme/runs"));
    expect(answer).toContain("half");
    expect(answer).not.toMatch(/\r\n0\r\n\r\n$/); // not a complete answer
    expect(await exchange(port, get("/__router/healthz"))).toMatch(/^HTTP\/1\.1 200 /);
  });

  it("lets go of the node when the client hangs up in the middle", async () => {
    let left: () => void = () => undefined;
    const gone = new Promise<void>((resolve) => {
      left = resolve;
    });
    const node = await listen(
      createServer((_req, res) => {
        res.once("close", left);
        res.write("first part");
      }),
    );
    const port = await routerPort(
      createTenantRouter({ nodes: [{ name: "a", url: `http://127.0.0.1:${node}` }] }),
    );
    const client = connect(port, "127.0.0.1");
    client.on("error", () => undefined);
    client.once("data", () => client.resetAndDestroy());
    client.write(get("/tenants/acme/runs"));
    await gone;
    const half = connect(port, "127.0.0.1");
    half.on("error", () => undefined);
    half.write(
      "POST /tenants/acme/runs HTTP/1.1\r\nHost: router\r\nContent-Length: 100\r\n\r\nhalf",
      () => half.resetAndDestroy(),
    );
    await new Promise<void>((resolve) => half.once("close", () => resolve()));
    expect(await exchange(port, get("/__router/healthz"))).toMatch(/^HTTP\/1\.1 200 /);
  });
});
