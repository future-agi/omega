// The serve front forwards a run start's answer as it comes: a waiting start that asked for an early head
// (`Prefer: respond-early`) gets Studio's head while the run goes on, not only once the body arrives. The Prefer header
// reaches Studio unchanged. Deterministic: a loopback upstream that holds its body until the test releases it.
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { forwardRequest } from "./proxy.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
});

async function listening(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function setup(onResponse?: (status: number, headers: IncomingHttpHeaders) => void) {
  let release = () => undefined as void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const seen: IncomingHttpHeaders[] = [];
  const upstream = createServer((req, res) => {
    seen.push(req.headers);
    req.resume();
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", location: "/studio/v1/runs/r1", "content-location": "/studio/v1/runs/r1", "studio-thread-id": "t1" });
    res.flushHeaders();
    void held.then(() => res.end(JSON.stringify({ id: "r1", status: "succeeded", threadId: "t1" })));
  });
  const upstreamPort = await listening(upstream);
  const front = createServer((req, res) => {
    void forwardRequest(req, res, {
      upstream: { host: "127.0.0.1", port: upstreamPort }, authorization: null,
      ...(onResponse === undefined ? {} : { onResponse }),
      onUnavailable: (response) => { response.writeHead(502); response.end(); }
    });
  });
  const url = `http://127.0.0.1:${await listening(front)}`;
  return { url, release, seen };
}

describe("a run start forwarded by the serve front", () => {
  it("reaches the caller with Studio's early head while the body is held, and the body follows", async () => {
    const { url, release, seen } = await setup();
    const pending = fetch(`${url}/studio/v1/threads/t1/runs`, {
      method: "POST", headers: { "content-type": "application/json", prefer: "respond-early" }, body: JSON.stringify({ input: "hi" })
    });
    const head = await Promise.race([pending, new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 1_500))]);
    expect(head).not.toBe("waiting");
    const response = head as Response;
    expect(response.status).toBe(200);
    expect(response.headers.get("content-location")).toBe("/studio/v1/runs/r1");
    expect(response.headers.get("studio-thread-id")).toBe("t1");
    expect(seen[0]?.prefer).toBe("respond-early");
    release();
    expect(await response.json()).toEqual({ id: "r1", status: "succeeded", threadId: "t1" });
  }, 20_000);

  it("reports the upstream head to the front's start record while the body is held, with the run's Location", async () => {
    const reported: Array<{ status: number; location: string | undefined; replayed: string | undefined }> = [];
    const { url, release } = await setup((status, headers) => {
      reported.push({ status, location: String(headers.location), replayed: headers["idempotent-replayed"] as string | undefined });
    });
    const pending = fetch(`${url}/studio/v1/threads/t1/runs`, {
      method: "POST", headers: { "content-type": "application/json", prefer: "respond-early" }, body: JSON.stringify({ input: "hi" })
    });
    const head = await Promise.race([pending, new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 1_500))]);
    expect(head).not.toBe("waiting");
    // The body is still held, and the front has the run from the head's Location already.
    expect(reported).toEqual([{ status: 200, location: "/studio/v1/runs/r1", replayed: undefined }]);
    release();
    await (head as Response).text();
    expect(reported).toHaveLength(1);
  }, 20_000);
});
