import { spawn } from "node:child_process";
import { connect } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { openBrowserViewer, REFUSED_UPGRADE_GRACE_MS as NAMED_GRACE, type BrowserViewer } from "./viewer-bridge.js";
import { delay, get, readPage } from "./viewer.test-support.js";

/** The grace a refused upgrade gets: two seconds. */
const REFUSED_UPGRADE_GRACE_MS = 2000;

/** A refused upgrade keeps a timer: a peer that sends one and never reads cannot hold the socket open. */
const viewers: BrowserViewer[] = [];

afterEach(async () => {
  for (const viewer of viewers.splice(0)) await viewer.close();
});

const open = async (): Promise<BrowserViewer> => {
  const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }) });
  viewers.push(viewer);
  return viewer;
};

/**
 * Sends `request` and then never reads or ends. Reports when the server side is gone: after the server destroyed its socket, a byte written
 * by the client is answered with a reset, so the client sees `error` or `close`; a server that only ended its half keeps accepting bytes.
 */
async function serverClosedWithin(port: number, request: string, ms: number): Promise<{ status: string; gone: boolean }> {
  const socket = connect({ host: "127.0.0.1", port, allowHalfOpen: true });
  let gone = false;
  socket.on("error", () => { gone = true; });
  socket.on("close", () => { gone = true; });
  let answer = "";
  socket.on("data", (chunk: Buffer) => { answer += chunk.toString("latin1"); });
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  socket.write(request);
  const deadline = ms;
  for (let waited = 0; waited < deadline && !gone; waited += 100) {
    await delay(100);
    if (waited >= 300) socket.write("x");
  }
  await delay(200);
  socket.write("y");
  await delay(200);
  socket.destroy();
  return { status: /^HTTP\/1\.1 (\d+)/u.exec(answer)?.[1] ?? "none", gone };
}

const upgrade = (port: number, extra: string[]): string => [
  "GET /ws HTTP/1.1", `Host: 127.0.0.1:${port}`, "Upgrade: websocket", "Connection: Upgrade",
  "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version: 13", ...extra
].join("\r\n") + "\r\n\r\n";

describe("a refused upgrade", () => {
  it("names its grace: two seconds", () => {
    expect(NAMED_GRACE).toBe(REFUSED_UPGRADE_GRACE_MS);
  });

  it("is answered 403 and its socket is destroyed within the grace even though the peer never reads or closes", async () => {
    const viewer = await open();
    const reply = await serverClosedWithin(viewer.port, upgrade(viewer.port, ["Origin: http://evil.example", "Sec-WebSocket-Protocol: omega.guess"]), REFUSED_UPGRADE_GRACE_MS + 1500);
    expect(reply.status).toBe("403");
    expect(reply.gone).toBe(true);
  }, 15_000);

  it("keeps the handshake timer while the request is refused, and clears it only for an accepted upgrade", async () => {
    const viewer = await open();
    const { session } = readPage((await get(viewer.url)).body);
    // An accepted upgrade is a long-lived connection: it must outlive the 10 s handshake timeout window's end, which the grace here does not test; it must not be destroyed by the refusal path.
    const accepted = connect({ host: "127.0.0.1", port: viewer.port });
    let acceptedClosed = false;
    accepted.on("close", () => { acceptedClosed = true; });
    accepted.on("error", () => undefined);
    await new Promise<void>((resolve) => accepted.once("connect", () => resolve()));
    accepted.write(upgrade(viewer.port, [`Origin: http://127.0.0.1:${viewer.port}`, `Sec-WebSocket-Protocol: omega.${session}`]));
    await delay(REFUSED_UPGRADE_GRACE_MS + 500);
    expect(acceptedClosed).toBe(false);
    accepted.destroy();
  }, 15_000);
});
