import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { serveListenRefusal } from "./serve-listen-refusal.js";

function listenError(host: string, port: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", resolve);
    server.listen(port, host, () => server.close(() => reject(new Error("the port was free"))));
  });
}

describe("serveListenRefusal", () => {
  it("says which port is in use and how to pick another one", async () => {
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const at = { host: "127.0.0.1", port: (holder.address() as AddressInfo).port };
    try {
      const refusal = serveListenRefusal(await listenError(at.host, at.port), at);
      expect(refusal).toMatchObject({ code: "EADDRINUSE" });
      expect(refusal?.message).toBe(
        `Port ${at.port} is in use. Stop what holds it, or start omega serve with another one: --port <n> (0 takes any free port).`,
      );
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
  });

  it("says that an address is not this machine's, without repeating it", async () => {
    const at = { host: "203.0.113.5", port: 8080 };
    const refusal = serveListenRefusal(await listenError(at.host, at.port), at);
    expect(refusal).toMatchObject({ code: "EADDRNOTAVAIL" });
    expect(refusal?.message).toContain(
      "The --host address does not belong to this machine. Use --host 127.0.0.1",
    );
    expect(refusal?.message).not.toContain(at.host);
  });

  it("covers a port the system keeps and a host name without an address", () => {
    const refused = Object.assign(new Error("listen EACCES: permission denied 127.0.0.1:5986"), {
      code: "EACCES",
      syscall: "listen",
      port: 5986,
    });
    expect(serveListenRefusal(refused, { host: "127.0.0.1", port: 5986 })?.message).toMatch(
      /^Port 5986 is kept by the system on this machine\. .*--port <n>/,
    );
    const unknown = Object.assign(new Error("getaddrinfo ENOTFOUND agent.invalid"), {
      code: "ENOTFOUND",
      syscall: "getaddrinfo",
      hostname: "agent.invalid",
    });
    expect(serveListenRefusal(unknown, { host: "agent.invalid", port: 8080 })?.message).toMatch(
      /^No address was found for the --host name\. .*--host 0\.0\.0\.0/,
    );
  });

  it("leaves every other failure as it is", () => {
    const at = { host: "127.0.0.1", port: 8080 };
    for (const error of [
      new Error("boom"),
      undefined,
      "listen EADDRINUSE",
      Object.assign(new Error("open"), { code: "EACCES", syscall: "open", path: "/x" }),
      Object.assign(new Error("another port"), {
        code: "EADDRINUSE",
        syscall: "listen",
        port: 9999,
      }),
      Object.assign(new Error("another host"), {
        code: "ENOTFOUND",
        syscall: "getaddrinfo",
        hostname: "db.invalid",
      }),
    ])
      expect(serveListenRefusal(error, at)).toBeUndefined();
  });
});
