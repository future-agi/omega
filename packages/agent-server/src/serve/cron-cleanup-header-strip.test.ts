// The serve proxy never forwards a client's cron-cleanup header: cleanup semantics belong to the server's own cron deletes.
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { forwardRequest } from "./proxy.js";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

describe.each(["x-omega-cron-cleanup", "x-omega-preset-target"])("client %s", strip => {
  it("never reaches the upstream, in any case or repeated form", async () => {
    let seen: IncomingHttpHeaders | undefined;
    const upstream = createServer((req, res) => { seen = req.headers; req.resume(); res.end("{}"); });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise(resolve => upstream.close(resolve)));
    const front = createServer((req, res) => {
      void forwardRequest(req, res, { upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port }, authorization: "Bearer inner", onUnavailable: () => res.end() });
    });
    await new Promise<void>(resolve => front.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise(resolve => front.close(resolve)));
    const port = (front.address() as AddressInfo).port;
    for (const headers of [{ [strip]: "terminal" }, { [strip.toUpperCase()]: "terminal" }, { [strip]: "terminal, terminal" }]) {
      seen = undefined;
      await (await fetch(`http://127.0.0.1:${port}/x`, { method: "DELETE", headers: { ...headers, "x-other": "1" } })).text();
      expect(seen?.[strip]).toBeUndefined();
      expect(seen?.["x-other"]).toBe("1");
    }
    seen = undefined;
    await new Promise<void>((resolve, reject) => {
      const request = httpRequest({ host: "127.0.0.1", port, path: "/x", method: "DELETE",
        headers: [[strip, "terminal"], [strip, "terminal"]].flat() as never }, response => { response.resume(); response.once("end", resolve); });
      request.once("error", reject); request.end();
    });
    expect(seen?.[strip]).toBeUndefined();
  });
});
